// SPDX-License-Identifier: AGPL-3.0-only
// Compact WeCom-style 4-column "Ứng dụng" launcher (#13777) inside the unified Apps & AI Hub (#13388):
// - Single compact top toolbar: horizontal category tabs, inline search (VI diacritic-insensitive + EN),
//   and a right-aligned "Quản lý" button opening a slide-over Sheet drawer.
// - Uniform ~70px 4-column launcher tiles with colored icon squircles, 1-line title & description,
//   and a top-right pin icon button (always accessible on touch/focus/pinned, hover-revealed on desktop).
// - Slide-over "Quản lý ứng dụng" drawer holds Owner/Admin org module switches (including multi-module
//   sub-switches), Setup links, off/notInPlan badges, ConfirmDialog on disable, and rail reset.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, isKnownModule, modulesOfApp, type AppId } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Switch } from '@ludy/ui/components/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { InfoTip } from '../components/info-tip.tsx';
import { Empty, ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import {
  WORKPLACE_CATEGORIES,
  WORKPLACE_SEARCH_KEYWORDS,
  type WorkplaceCategoryId,
} from '../components/workplace-launcher.tsx';
import { aiConnectionsVisible } from '../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  appTurnedOnByModule,
  computeDefaultHiddenSuites,
  pinAppRailApp,
  resetAppRailToPreset,
  useAppRailHidden,
  useAppRailOrder,
} from '../lib/app-rail-prefs.ts';
import { promotedPinPathsForApp } from '../lib/app-rail-pins.ts';
import { useAppRailPinControl } from '../lib/app-rail-pins-context.tsx';
import { hasAlwaysOnItem, installedApps, visibleApps, type InstalledApp, type NavItem } from '../lib/apps.ts';
import { getConfig } from '../lib/auth.ts';
import { APP_ICON } from '../lib/menu-icons.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { fold } from '../lib/palette.ts';

// Modules that hold connections or public addresses, whose confirmation says what stays and pauses.
const KEEPS = ['finance', 'social', 'ads', 'crm', 'meetings'] as const;
type Keeps = (typeof KEEPS)[number];
const isKeepsModule = (id: string): id is Keeps => (KEEPS as readonly string[]).includes(id);

// Distinct theme-token icon squircle accents per app (safe for both light & dark themes, tools/ui-colors.mjs).
const APP_ICON_TONE: Record<AppId, string> = {
  messenger: 'bg-primary/15 text-primary ring-1 ring-inset ring-primary/25 dark:bg-primary/20 dark:ring-primary/30',
  mail: 'bg-label-blue/15 text-label-blue ring-1 ring-inset ring-label-blue/25 dark:bg-label-blue/20 dark:ring-label-blue/30',
  calendar: 'bg-label-orange/15 text-label-orange ring-1 ring-inset ring-label-orange/25 dark:bg-label-orange/20 dark:ring-label-orange/30',
  meetings: 'bg-label-purple/15 text-label-purple ring-1 ring-inset ring-label-purple/25 dark:bg-label-purple/20 dark:ring-label-purple/30',
  work: 'bg-label-green/15 text-label-green ring-1 ring-inset ring-label-green/25 dark:bg-label-green/20 dark:ring-label-green/30',
  notes: 'bg-label-yellow/15 text-label-yellow ring-1 ring-inset ring-label-yellow/25 dark:bg-label-yellow/20 dark:ring-label-yellow/30',
  crm: 'bg-label-pink/15 text-label-pink ring-1 ring-inset ring-label-pink/25 dark:bg-label-pink/20 dark:ring-label-pink/30',
  marketing: 'bg-label-red/15 text-label-red ring-1 ring-inset ring-label-red/25 dark:bg-label-red/20 dark:ring-label-red/30',
  finance: 'bg-label-teal/15 text-label-teal ring-1 ring-inset ring-label-teal/25 dark:bg-label-teal/20 dark:ring-label-teal/30',
  hr: 'bg-label-orange/15 text-label-orange ring-1 ring-inset ring-label-orange/25 dark:bg-label-orange/20 dark:ring-label-orange/30',
  sign: 'bg-primary/15 text-primary ring-1 ring-inset ring-primary/25 dark:bg-primary/20 dark:ring-primary/30',
  analytics: 'bg-label-blue/15 text-label-blue ring-1 ring-inset ring-label-blue/25 dark:bg-label-blue/20 dark:ring-label-blue/30',
  ai: 'bg-label-purple/15 text-label-purple ring-1 ring-inset ring-label-purple/25 dark:bg-label-purple/20 dark:ring-label-purple/30',
};

interface OrgAppRow {
  readonly id: string;
  readonly deployment: boolean;
  readonly entitled: boolean;
  readonly enabled: boolean;
  readonly effective: boolean;
}

type CategoryFilter = 'all' | WorkplaceCategoryId;

export type AppSetupTarget =
  | {
      readonly to: '/$slug/hr/employees';
      readonly search: { readonly tab: 'settings' };
    }
  | {
      readonly to: '/$slug/meetings';
      readonly search: { readonly settings: 1 };
    }
  | {
      readonly to:
        | '/$slug/settings/accounting'
        | '/$slug/settings/sales'
        | '/$slug/social/channels'
        | '/$slug/sign/settings';
    };

export function resolveAppSetupTarget(appId: AppId, activeModules: readonly string[]): AppSetupTarget | null {
  switch (appId) {
    case 'finance':
      return { to: '/$slug/settings/accounting' };
    case 'crm':
      return { to: '/$slug/settings/sales' };
    case 'marketing':
      return activeModules.includes('social') ? { to: '/$slug/social/channels' } : null;
    case 'hr':
      return { to: '/$slug/hr/employees', search: { tab: 'settings' } };
    case 'sign':
      return { to: '/$slug/sign/settings' };
    case 'meetings':
      return activeModules.includes('meetings')
        ? { to: '/$slug/meetings', search: { settings: 1 } }
        : null;
    case 'mail':
    case 'work':
    case 'notes':
    case 'messenger':
    case 'analytics':
    case 'calendar':
    case 'ai':
      return null;
  }
}

function hasManageQueryParam(searchStr?: string): boolean {
  const raw = searchStr ?? (typeof window !== 'undefined' && window.location ? window.location.search : '');
  if (!raw) return false;
  try {
    return new URLSearchParams(raw).get('manage') === '1';
  } catch {
    return false;
  }
}

interface CatalogAppEntry {
  readonly appId: AppId;
  readonly categoryId: WorkplaceCategoryId;
  readonly label: string;
  readonly description: string;
  readonly activeApp: InstalledApp | null;
  readonly singleModuleRow: OrgAppRow | null;
  readonly multiModuleRows: readonly OrgAppRow[];
}

function readMcpEnabled(): boolean {
  try {
    return aiConnectionsVisible(getConfig().mcpEnabled);
  } catch {
    return false;
  }
}

export function AppsPage() {
  const t = useTranslations('appsHubPage');
  const tNav = useTranslations('nav');
  const tOrgApps = useTranslations('orgApps');
  const tModules = useTranslations('modules');
  const navigate = useNavigate();
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const { slug } = useParams({ strict: false }) as { slug: string };
  const searchRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [manageOpen, setManageOpen] = useState(() => hasManageQueryParam(router?.state.location.searchStr));
  const [askingModule, setAskingModule] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  // Reset transient search, filter, drawer, and confirm dialog state cleanly on org switch,
  // while still honoring ?manage=1 redirects from legacy /$slug/settings/apps links.
  useEffect(() => {
    setQuery('');
    setCategory('all');
    setManageOpen(hasManageQueryParam(router?.state.location.searchStr));
    setAskingModule(null);
    setAnnouncement('');
  }, [slug]); // oxlint-disable-line react-hooks/exhaustive-deps

  // Subscribe reactively to same-route navigation (e.g. Ctrl K -> "Ứng dụng" while already on /$slug/apps) and browser Back/Forward.
  useEffect(() => {
    const syncManageFromSearch = (search?: string) => {
      if (hasManageQueryParam(search)) setManageOpen(true);
    };
    const unsubRouter =
      typeof router?.subscribe === 'function'
        ? router.subscribe('onResolved', ({ toLocation }) => {
            if (/^\/[^/]+\/apps\/?$/u.test(toLocation.pathname)) {
              syncManageFromSearch(toLocation.searchStr);
            }
          })
        : undefined;
    const hasWindowPop = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const onPopState = () => setManageOpen(hasManageQueryParam(window.location ? window.location.search : ''));
    if (hasWindowPop) window.addEventListener('popstate', onPopState);
    return () => {
      unsubRouter?.();
      if (hasWindowPop) window.removeEventListener('popstate', onPopState);
    };
  }, [router]);

  const handleManageOpenChange = (nextOpen: boolean) => {
    setManageOpen(nextOpen);
    if (!nextOpen) {
      const currentSearch = router?.state.location.searchStr ?? (typeof window !== 'undefined' && window.location ? window.location.search : '');
      if (hasManageQueryParam(currentSearch)) {
        try {
          void navigate({ to: '/$slug/apps', params: { slug }, search: {}, replace: true });
        } catch {
          // Ignore navigation errors in isolated test harnesses.
        }
      }
    }
  };

  useModulesVersion();
  const activeModules = installedModules();

  const me = useQuery(orpc.me.get.queryOptions());
  const org = useQuery(orpc.org.get.queryOptions());
  const orgAppsQuery = useQuery(orpc.org.apps.queryOptions());

  const orgMatchesSlug = Boolean(org.data && org.data.slug === slug);
  const memberInSlug = Boolean(me.data?.orgs.some((o) => o.slug === slug));
  const verifiedRailOrgKey = orgMatchesSlug || (memberInSlug && org.isPending) ? slug : null;
  const canCustomizeRail = Boolean(verifiedRailOrgKey);

  const roleHere = orgMatchesSlug ? org.data?.role : undefined;
  const managerHere = roleHere === 'owner' || roleHere === 'admin';
  const hrMemberHere = roleHere === 'owner' || roleHere === 'admin' || roleHere === 'member';
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  // Fail-closed authorization: require verified org slug, owner/admin role, AND server canChange (closes org-switch cache races).
  const canManageOrgApps = Boolean(orgMatchesSlug && managerHere && orgAppsQuery.data?.canChange);
  const showManageButton = canManageOrgApps || canCustomizeRail;
  const showAiConnections = readMcpEnabled();

  const activeWorkspaceApps = useMemo(() => {
    const installed = installedApps(activeModules);
    const roleFiltered = visibleApps(installed, {
      manager: managerHere,
      hrMember: hrMemberHere,
      showAiConnections,
      isGlobalPack: isGlobalOrg,
    });
    return roleFiltered.filter((a) => a.id !== 'ai');
  }, [activeModules, managerHere, hrMemberHere, showAiConnections, isGlobalOrg]);

  const activeAppsById = useMemo(
    () => new Map<AppId, InstalledApp>(activeWorkspaceApps.map((app) => [app.id, app])),
    [activeWorkspaceApps],
  );

  const { hiddenSet, toggle: toggleAppHidden } = useAppRailHidden(verifiedRailOrgKey);
  const pinnedWorkspaceApps = useMemo(
    () => activeWorkspaceApps.filter((a) => !hiddenSet.has(a.id)),
    [activeWorkspaceApps, hiddenSet],
  );
  const {
    hasCustomOrder,
    reset: resetAppOrder,
  } = useAppRailOrder(verifiedRailOrgKey, pinnedWorkspaceApps, activeWorkspaceApps);
  const presetReady = orgMatchesSlug && roleHere !== undefined;
  const defaultHiddenIds = useMemo(
    () =>
      presetReady
        ? computeDefaultHiddenSuites({ role: roleHere, installedModules: activeModules })
        : [],
    [presetReady, roleHere, activeModules],
  );
  const hasCustomHidden = useMemo(() => {
    if (!presetReady) return false;
    const defaultSet = new Set(defaultHiddenIds);
    return activeWorkspaceApps.some((a) => hiddenSet.has(a.id) !== defaultSet.has(a.id));
  }, [presetReady, defaultHiddenIds, activeWorkspaceApps, hiddenSet]);
  const hasCustomPrefs = presetReady && (hasCustomOrder || hasCustomHidden);

  const { unpinItem } = useAppRailPinControl();

  const deploymentRows = useMemo<readonly OrgAppRow[]>(
    () => (orgAppsQuery.data?.apps ?? []).filter((row) => row.deployment),
    [orgAppsQuery.data],
  );
  const deploymentById = useMemo(
    () => new Map<string, OrgAppRow>(deploymentRows.map((row) => [row.id, row])),
    [deploymentRows],
  );

  const setApp = useMutation(
    orpc.org.setApp.mutationOptions({
      // Read when the switch is flipped: by the time the answer is in, the list may be refetched or another org open.
      onMutate: ({ module, enabled }) => ({
        orgKey: verifiedRailOrgKey,
        turnedOnApp: enabled ? appTurnedOnByModule(module, deploymentRows) : null,
      }),
      // An app switched from off to on goes onto the rail at once (#13914); it can still be unpinned afterwards.
      onSuccess: (_data, _variables, { orgKey, turnedOnApp }) => {
        if (turnedOnApp === null || !pinAppRailApp(orgKey, turnedOnApp) || orgKey !== slug) return;
        setAnnouncement(tNav('appOrderMenu.pinnedAnnouncement', { name: tNav(`apps.${turnedOnApp}`) }));
      },
      onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.org.apps.key() }),
    }),
  );
  const resetSetApp = setApp.reset;
  useEffect(() => {
    resetSetApp();
  }, [slug, resetSetApp]);

  const nameOfModule = (id: string) => (isKnownModule(id) ? tModules(id) : id);

  const commitModuleToggle = (moduleId: string, enabled: boolean) => {
    if (!canManageOrgApps || setApp.isPending) return;
    setApp.reset();
    setApp.mutate({ module: moduleId, enabled });
  };

  const handleTogglePin = (appId: AppId) => {
    if (!canCustomizeRail) return;
    const wasHidden = hiddenSet.has(appId);
    toggleAppHidden(appId);
    if (!wasHidden && unpinItem) {
      for (const legacyPath of promotedPinPathsForApp(appId)) {
        unpinItem(legacyPath);
      }
    }
    setAnnouncement(
      tNav(wasHidden ? 'appOrderMenu.pinnedAnnouncement' : 'appOrderMenu.unpinnedAnnouncement', {
        name: tNav(`apps.${appId}`),
      }),
    );
  };

  const handleResetRail = () => {
    if (!canCustomizeRail || !presetReady) return;
    resetAppOrder();
    resetAppRailToPreset(verifiedRailOrgKey, { role: roleHere, installedModules: activeModules });
    setAnnouncement(tNav('appOrderMenu.resetAllAnnouncement'));
  };

  // Build all catalog entries in Workplace order, excluding `ai` (user is already inside Apps & AI).
  const allEntries = useMemo<readonly CatalogAppEntry[]>(() => {
    const out: CatalogAppEntry[] = [];
    for (const def of WORKPLACE_CATEGORIES) {
      for (const appId of def.appIds) {
        if (appId === 'ai') continue;
        const activeApp = activeAppsById.get(appId) ?? null;
        const declaredModules = modulesOfApp(appId);
        const switchableRows = declaredModules.flatMap((modId) => {
          const row = deploymentById.get(modId);
          return row ? [row] : [];
        });
        // Non-admins only see active, role-permitted apps.
        // Owners/admins also see deployment-installed org apps that are currently turned off inside the Manage drawer.
        if (!activeApp && !(canManageOrgApps && switchableRows.length > 0)) continue;

        const singleModuleRow =
          !hasAlwaysOnItem(appId) && declaredModules.length === 1 && switchableRows.length === 1
            ? (switchableRows[0] ?? null)
            : null;
        const multiModuleRows = singleModuleRow === null ? switchableRows : [];
        const label = tNav(`apps.${appId}`);
        const description =
          appId === 'hr' && activeApp?.home === '/$slug/hr/my'
            ? tNav('workplace.descriptions.hrMember')
            : tNav(`workplace.descriptions.${appId}`);

        out.push({
          appId,
          categoryId: def.id,
          label,
          description,
          activeApp,
          singleModuleRow,
          multiModuleRows,
        });
      }
    }
    return out;
  }, [activeAppsById, canManageOrgApps, deploymentById, tNav]);

  // Main WeCom launcher shows only enabled/active workspace apps in a uniform 4-column grid.
  const activeEntries = useMemo(
    () => allEntries.filter((entry) => entry.activeApp !== null),
    [allEntries],
  );

  const availableCategories = useMemo<readonly WorkplaceCategoryId[]>(() => {
    const present = new Set(activeEntries.map((entry) => entry.categoryId));
    return WORKPLACE_CATEGORIES.map((def) => def.id).filter((id) => present.has(id));
  }, [activeEntries]);

  const effectiveCategory: CategoryFilter =
    category !== 'all' && !availableCategories.includes(category) ? 'all' : category;

  const filteredApps = useMemo(() => {
    const foldedQuery = fold(query.trim());
    const tokens = foldedQuery ? foldedQuery.split(/\s+/).filter(Boolean) : [];
    return activeEntries.filter((entry) => {
      if (effectiveCategory !== 'all' && entry.categoryId !== effectiveCategory) return false;
      if (tokens.length > 0) {
        const catTitle = tNav(`workplace.categories.${entry.categoryId}`);
        const subModuleNames = entry.multiModuleRows.map((row) => nameOfModule(row.id)).join(' ');
        const haystack = fold(
          `${entry.label} ${entry.description} ${catTitle} ${WORKPLACE_SEARCH_KEYWORDS[entry.appId] ?? ''} ${subModuleNames}`,
        );
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });
  }, [activeEntries, effectiveCategory, query, tNav, tModules]); // oxlint-disable-line react-hooks/exhaustive-deps

  const askingTarget = askingModule ? deploymentRows.find((row) => row.id === askingModule) : undefined;
  const encodedSlug = encodeURIComponent(slug);

  const openApp = (to: NavItem['to']) => {
    void navigate({ to, params: { slug } });
  };

  return (
    <PageCanvas className="space-y-4 pb-24 md:pb-28">
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="apps-hub-announcement">
        {announcement}
      </div>

      <PageHeader title={t('title')} />

      {/* Single compact top toolbar: category tabs + inline search + right-aligned Manage button */}
      <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
        <div
          role="group"
          aria-label={t('categoryTabsLabel')}
          data-testid="apps-hub-categories"
          className="flex min-w-0 items-center gap-1 overflow-x-auto pb-0.5 whitespace-nowrap lg:pb-0"
        >
          <button
            type="button"
            data-testid="apps-hub-category-all"
            aria-pressed={effectiveCategory === 'all'}
            onClick={() => setCategory('all')}
            className={cn(
              'inline-flex min-h-11 shrink-0 items-center rounded-lg px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:px-2.5',
              effectiveCategory === 'all'
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
            )}
          >
            {t('categoryAll')}
          </button>
          {availableCategories.map((catId) => (
            <button
              key={catId}
              type="button"
              data-testid={`apps-hub-category-${catId}`}
              aria-pressed={effectiveCategory === catId}
              onClick={() => setCategory(catId)}
              className={cn(
                'inline-flex min-h-11 shrink-0 items-center rounded-lg px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:px-2.5',
                effectiveCategory === catId
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
              )}
            >
              {tNav(`workplace.categories.${catId}`)}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-2 lg:ml-auto">
          <div className="relative min-w-0 flex-1 lg:w-52 lg:flex-none">
            <NavIcon
              name="search"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              data-testid="apps-hub-search"
              aria-label={t('searchAria')}
              placeholder={t('searchPlaceholder')}
              className="min-h-11 w-full rounded-lg border border-field-border bg-card pr-2.5 pl-8 text-xs text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:h-8 md:min-h-0"
            />
          </div>

          {showManageButton && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="apps-hub-manage-trigger"
              onClick={() => setManageOpen(true)}
              className="min-h-11 shrink-0 gap-1.5 px-3 text-xs md:h-8 md:min-h-0 md:px-2.5"
            >
              <NavIcon name="settings" className="size-3.5 text-muted-foreground" />
              <span>{t('manageButton')}</span>
            </Button>
          )}
        </div>
      </div>

      {setApp.error && !manageOpen && (
        <ErrorText>{errorMessage(setApp.error)}</ErrorText>
      )}

      {/* Uniform WeCom 4-column compact app launcher grid */}
      {filteredApps.length === 0 ? (
        <div data-testid="apps-hub-empty">
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          {(query.trim() !== '' || effectiveCategory !== 'all') && (
            <div className="mt-3 flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="apps-hub-clear-filters"
                className="min-h-11 md:min-h-9"
                onClick={() => {
                  setQuery('');
                  setCategory('all');
                  searchRef.current?.focus();
                }}
              >
                {t('clearSearch')}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <ul
          data-testid="apps-hub-grid"
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
        >
          {filteredApps.map((entry) => {
            const activeApp = entry.activeApp!;
            const isPinned = !hiddenSet.has(entry.appId);
            const href = activeApp.home.replace('$slug', encodedSlug);
            const pinLabel = isPinned
              ? tNav('workplace.unpinAppAria', { name: entry.label })
              : tNav('workplace.pinAppAria', { name: entry.label });

            return (
              <li
                key={entry.appId}
                data-testid={`apps-hub-card-${entry.appId}`}
                data-active="true"
                className="group relative"
              >
                <a
                  href={href}
                  data-testid={`apps-hub-open-${entry.appId}`}
                  onClick={(event) => {
                    if (
                      event.defaultPrevented ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    openApp(activeApp.home);
                  }}
                  className={cn(
                    'flex min-h-[72px] w-full items-center gap-3 rounded-xl border border-border bg-card px-3.5 transition-colors hover:border-border/80 hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:h-[70px] md:min-h-0',
                    canCustomizeRail ? 'pr-14 md:pr-10 [@media(hover:none)]:pr-14' : 'pr-3.5',
                  )}
                >
                  <span
                    className={cn(
                      'flex size-9 shrink-0 items-center justify-center rounded-xl',
                      APP_ICON_TONE[entry.appId],
                    )}
                  >
                    <NavIcon name={APP_ICON[entry.appId]} className="size-[18px]" strokeWidth={1.9} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] leading-snug font-semibold text-foreground">
                      {entry.label}
                    </div>
                    <div className="mt-0.5 truncate text-xs leading-snug text-muted-foreground">
                      {entry.description}
                    </div>
                  </div>
                </a>

                {canCustomizeRail && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          data-testid={`apps-hub-pin-${entry.appId}`}
                          aria-pressed={isPinned}
                          aria-label={pinLabel}
                          onClick={() => handleTogglePin(entry.appId)}
                          className={cn(
                            'absolute top-1/2 right-1.5 flex min-h-11 min-w-11 -translate-y-1/2 items-center justify-center rounded-lg transition-opacity focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:top-2 md:right-2 md:size-7 md:min-h-0 md:min-w-0 md:translate-y-0 md:rounded-md [@media(hover:none)]:top-1/2 [@media(hover:none)]:right-1.5 [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:-translate-y-1/2',
                            isPinned
                              ? 'bg-primary/12 text-primary opacity-100 hover:bg-primary/20'
                              : 'text-muted-foreground opacity-100 hover:bg-accent hover:text-foreground [@media(hover:hover)]:md:opacity-0 [@media(hover:hover)]:md:group-hover:opacity-100 [@media(hover:hover)]:md:group-focus-within:opacity-100 [@media(hover:hover)]:md:focus-visible:opacity-100',
                          )}
                        >
                          <ProjectIcon name={isPinned ? 'pin' : 'pinOff'} className="size-3.5" />
                        </button>
                      }
                    />
                    <TooltipContent side="top">
                      {isPinned ? tNav('workplace.unpinTooltip') : tNav('workplace.pinTooltip')}
                    </TooltipContent>
                  </Tooltip>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Slide-over "Quản lý ứng dụng" drawer */}
      {showManageButton && (
        <Sheet open={manageOpen} onOpenChange={handleManageOpenChange}>
          <SheetContent
            side="right"
            closeLabel={t('manageClose')}
            data-testid="apps-hub-manage-drawer"
            className="sm:max-w-[400px]"
          >
            <SheetHeader>
              <div className="flex items-center gap-1.5 pr-8">
                <SheetTitle>{t('manageTitle')}</SheetTitle>
                {canManageOrgApps && (
                  <InfoTip label={tOrgApps('title')}>
                    <p>{tOrgApps('hint')}</p>
                  </InfoTip>
                )}
              </div>
              <SheetDescription>
                {canManageOrgApps ? t('manageSubtitle') : t('manageSubtitleMember')}
              </SheetDescription>
            </SheetHeader>

            <SheetBody className="p-0">
              {setApp.error && (
                <div className="border-b border-border p-4">
                  <ErrorText>{errorMessage(setApp.error)}</ErrorText>
                </div>
              )}

              {canManageOrgApps ? (
                <ul className="divide-y divide-border" data-testid="apps-hub-manage-list">
                  {allEntries.map((entry) => {
                    const isAppActive = entry.activeApp !== null;
                    const singleRow = entry.singleModuleRow;
                    const singleStatus = singleRow
                      ? !singleRow.entitled
                        ? 'notInPlan'
                        : singleRow.enabled
                          ? 'on'
                          : 'off'
                      : null;
                    const setupTarget = isAppActive
                      ? resolveAppSetupTarget(entry.appId, activeModules)
                      : null;
                    const allSubNotInPlan =
                      singleRow === null &&
                      entry.multiModuleRows.length > 0 &&
                      entry.multiModuleRows.every((row) => !row.entitled);
                    const handleSetupClick = (event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => {
                      if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                        handleManageOpenChange(false);
                      }
                    };
                    const showSubtitleOn = singleStatus === 'on' || (singleRow === null && isAppActive);

                    return (
                      <li
                        key={entry.appId}
                        data-testid={`apps-hub-manage-row-${entry.appId}`}
                        className="space-y-2.5 px-4 py-3"
                      >
                        <div
                          className="flex items-center justify-between gap-3"
                          {...(singleRow ? { 'data-testid': `org-app-${singleRow.id}` } : {})}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={cn(
                                'flex size-8 shrink-0 items-center justify-center rounded-lg',
                                APP_ICON_TONE[entry.appId],
                                !isAppActive && 'opacity-45',
                              )}
                            >
                              <NavIcon name={APP_ICON[entry.appId]} className="size-4" strokeWidth={1.9} />
                            </span>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-semibold text-foreground">
                                  {entry.label}
                                </span>
                                {(singleStatus === 'off' || (singleRow === null && !isAppActive && !allSubNotInPlan)) && (
                                  <Badge variant="outline" data-testid={`apps-hub-status-${entry.appId}`}>
                                    {tOrgApps('status.off')}
                                  </Badge>
                                )}
                                {(singleStatus === 'notInPlan' || allSubNotInPlan) && (
                                  <Badge variant="outline" data-testid={`apps-hub-status-${entry.appId}`}>
                                    {tOrgApps('status.notInPlan')}
                                  </Badge>
                                )}
                              </div>
                              {showSubtitleOn && (
                                <div className="truncate text-xs text-muted-foreground">{t('statusOn')}</div>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {setupTarget && (
                              setupTarget.to === '/$slug/hr/employees' ? (
                                <Link
                                  to="/$slug/hr/employees"
                                  params={{ slug }}
                                  search={setupTarget.search}
                                  data-testid={`apps-hub-setup-${entry.appId}`}
                                  aria-label={t('setupAppAria', { name: entry.label })}
                                  onClick={handleSetupClick}
                                  className={cn(
                                    buttonVariants({ variant: 'outline', size: 'sm' }),
                                    'min-h-11 px-2.5 text-xs md:h-7 md:min-h-0 md:px-2',
                                  )}
                                >
                                  {t('setupApp')}
                                </Link>
                              ) : setupTarget.to === '/$slug/meetings' ? (
                                <Link
                                  to="/$slug/meetings"
                                  params={{ slug }}
                                  search={setupTarget.search}
                                  data-testid={`apps-hub-setup-${entry.appId}`}
                                  aria-label={t('setupAppAria', { name: entry.label })}
                                  onClick={handleSetupClick}
                                  className={cn(
                                    buttonVariants({ variant: 'outline', size: 'sm' }),
                                    'min-h-11 px-2.5 text-xs md:h-7 md:min-h-0 md:px-2',
                                  )}
                                >
                                  {t('setupApp')}
                                </Link>
                              ) : (
                                <Link
                                  to={setupTarget.to}
                                  params={{ slug }}
                                  data-testid={`apps-hub-setup-${entry.appId}`}
                                  aria-label={t('setupAppAria', { name: entry.label })}
                                  onClick={handleSetupClick}
                                  className={cn(
                                    buttonVariants({ variant: 'outline', size: 'sm' }),
                                    'min-h-11 px-2.5 text-xs md:h-7 md:min-h-0 md:px-2',
                                  )}
                                >
                                  {t('setupApp')}
                                </Link>
                              )
                            )}

                            {singleRow && (
                              <div
                                className="flex min-h-11 items-center md:min-h-0"
                                data-testid={`apps-hub-org-toggle-${singleRow.id}`}
                              >
                                <Switch
                                  checked={singleRow.enabled && singleRow.entitled}
                                  disabled={
                                    !singleRow.entitled ||
                                    (setApp.isPending && setApp.variables?.module !== singleRow.id)
                                  }
                                  aria-label={tOrgApps('switchLabel', { app: entry.label })}
                                  aria-busy={
                                    setApp.isPending && setApp.variables?.module === singleRow.id
                                      ? true
                                      : undefined
                                  }
                                  onCheckedChange={(checked) => {
                                    if (setApp.isPending) return;
                                    if (checked) commitModuleToggle(singleRow.id, true);
                                    else setAskingModule(singleRow.id);
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        </div>

                        {entry.multiModuleRows.length > 0 && (
                          <div
                            data-testid={`apps-hub-submodules-${entry.appId}`}
                            className="ml-10 border-t border-border/60 pt-1"
                          >
                            <p className="sr-only">{t('subModulesLabel', { name: entry.label })}</p>
                            <ul className="divide-y divide-border/50">
                              {entry.multiModuleRows.map((row) => {
                                const modLabel = nameOfModule(row.id);
                                const modStatus = !row.entitled
                                  ? 'notInPlan'
                                  : row.enabled
                                    ? 'on'
                                    : 'off';
                                return (
                                  <li
                                    key={row.id}
                                    data-testid={`org-app-${row.id}`}
                                    className="flex min-h-11 items-center justify-between gap-2 py-1.5 text-xs md:min-h-8"
                                  >
                                    <span className="min-w-0 truncate text-muted-foreground">{modLabel}</span>
                                    <div
                                      data-testid={`apps-hub-org-toggle-${row.id}`}
                                      className="flex shrink-0 items-center gap-2"
                                    >
                                      {modStatus !== 'on' && (
                                        <Badge variant="outline" className="text-xs">
                                          {tOrgApps(`status.${modStatus}`)}
                                        </Badge>
                                      )}
                                      <Switch
                                        checked={row.enabled && row.entitled}
                                        disabled={
                                          !row.entitled ||
                                          (setApp.isPending && setApp.variables?.module !== row.id)
                                        }
                                        aria-label={tOrgApps('switchLabel', { app: modLabel })}
                                        aria-busy={
                                          setApp.isPending && setApp.variables?.module === row.id
                                            ? true
                                            : undefined
                                        }
                                        onCheckedChange={(checked) => {
                                          if (setApp.isPending) return;
                                          if (checked) commitModuleToggle(row.id, true);
                                          else setAskingModule(row.id);
                                        }}
                                      />
                                    </div>
                                  </li>
                                );
                              })}
                            </ul>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="p-4">
                  <h3 className="mb-2 text-xs font-medium text-muted-foreground">{t('managePinSection')}</h3>
                  <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {activeEntries.map((entry) => {
                      const isPinned = !hiddenSet.has(entry.appId);
                      return (
                        <li
                          key={entry.appId}
                          data-testid={`apps-hub-manage-pin-row-${entry.appId}`}
                          className="flex min-h-11 items-center justify-between gap-3 px-3 py-2"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={cn(
                                'flex size-7 shrink-0 items-center justify-center rounded-lg',
                                APP_ICON_TONE[entry.appId],
                              )}
                            >
                              <NavIcon name={APP_ICON[entry.appId]} className="size-3.5" strokeWidth={1.9} />
                            </span>
                            <span className="truncate text-xs font-medium text-foreground">{entry.label}</span>
                          </div>
                          <Switch
                            checked={isPinned}
                            aria-label={
                              isPinned
                                ? tNav('workplace.unpinAppAria', { name: entry.label })
                                : tNav('workplace.pinAppAria', { name: entry.label })
                            }
                            onCheckedChange={() => handleTogglePin(entry.appId)}
                          />
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </SheetBody>

            <SheetFooter className="flex-row items-center justify-between gap-2 sm:justify-between">
              {canCustomizeRail && presetReady ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!hasCustomPrefs}
                  onClick={handleResetRail}
                  data-testid="apps-hub-reset-rail"
                  className="min-h-11 text-xs md:h-8 md:min-h-0"
                >
                  <ProjectIcon name="repeat" className="size-3.5" />
                  <span>{t('resetRail')}</span>
                </Button>
              ) : (
                <span />
              )}
              <Button
                type="button"
                size="sm"
                data-testid="apps-hub-manage-done"
                onClick={() => handleManageOpenChange(false)}
                className="min-h-11 shrink-0 px-4 text-xs md:h-8 md:min-h-0"
              >
                {t('manageDone')}
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      )}

      {/* Confirmation dialog when turning off an active org module (owners/admins only) */}
      {canManageOrgApps && askingTarget && (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setAskingModule(null)}
          title={tOrgApps('offTitle', { app: nameOfModule(askingTarget.id) })}
          description={`${tOrgApps('offBody', { app: nameOfModule(askingTarget.id) })} ${
            isKeepsModule(askingTarget.id)
              ? tOrgApps(`keeps.${askingTarget.id}`)
              : tOrgApps('keeps.other')
          }`}
          confirm={tOrgApps('offConfirm')}
          cancel={tOrgApps('keep')}
          destructive
          onConfirm={() => {
            setAskingModule(null);
            commitModuleToggle(askingTarget.id, false);
          }}
        />
      )}
    </PageCanvas>
  );
}
