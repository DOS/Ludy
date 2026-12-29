// SPDX-License-Identifier: AGPL-3.0-only
// Full-page "Ứng dụng" catalog inside the unified "Ứng dụng & AI" Hub (#13388):
// - All org members: search (VI diacritic-insensitive + EN), filter by category, open apps in 1 click,
//   and pin/unpin workspace apps (plus Calendar and Mail shortcuts) to their personal AppRail.
// - Owners/Admins only (`canChange` on verified active org): inline Add/Remove (Bật/Tắt) org module
//   toggles via kernel.org.set_app (with confirmation dialog when turning off an active module)
//   and direct "Thiết lập" (Setup) links to each app's settings screen.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, isKnownModule, modulesOfApp, type AppId } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { Empty, ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import {
  WORKPLACE_CATEGORIES,
  WORKPLACE_SEARCH_KEYWORDS,
  type WorkplaceCategoryId,
} from '../components/workplace-launcher.tsx';
import { aiConnectionsVisible } from '../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useAppRailHidden, useAppRailOrder } from '../lib/app-rail-prefs.ts';
import { promotedPinPathsForApp } from '../lib/app-rail-pins.ts';
import { useAppRailPinControl } from '../lib/app-rail-pins-context.tsx';
import { APPS, installedApps, visibleApps, type InstalledApp, type NavItem } from '../lib/apps.ts';
import { getConfig } from '../lib/auth.ts';
import { APP_ICON } from '../lib/menu-icons.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { fold } from '../lib/palette.ts';

// Modules that hold connections or public addresses, matching OrgAppsCard confirmation copy.
const KEEPS = ['finance', 'social', 'ads', 'crm', 'meetings'] as const;
type Keeps = (typeof KEEPS)[number];
const isKeepsModule = (id: string): id is Keeps => (KEEPS as readonly string[]).includes(id);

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
      readonly to: '/$slug/settings/security';
      readonly hash: string;
    }
  | {
      readonly to:
        | '/$slug/settings/accounting'
        | '/$slug/settings/sales'
        | '/$slug/social/channels'
        | '/$slug/sign/settings'
        | '/$slug/settings/apps';
    };

export function resolveAppSetupTarget(appId: AppId, activeModules: readonly string[]): AppSetupTarget | null {
  switch (appId) {
    case 'finance':
      return { to: '/$slug/settings/accounting' };
    case 'crm':
      return { to: '/$slug/settings/sales' };
    case 'marketing':
      return activeModules.includes('social')
        ? { to: '/$slug/social/channels' }
        : { to: '/$slug/settings/apps' };
    case 'hr':
      return { to: '/$slug/hr/employees', search: { tab: 'settings' } };
    case 'sign':
      return { to: '/$slug/sign/settings' };
    case 'meetings':
      return activeModules.includes('meetings')
        ? { to: '/$slug/settings/security', hash: 'meeting-platforms' }
        : { to: '/$slug/settings/apps' };
    case 'calendar':
    case 'mail':
    case 'work':
    case 'notes':
    case 'messenger':
    case 'analytics':
      return { to: '/$slug/settings/apps' };
    case 'ai':
      return null;
  }
}

interface CatalogAppCardEntry {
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
  const { slug } = useParams({ strict: false }) as { slug: string };
  const idBase = useId();
  const searchRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [askingModule, setAskingModule] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  // Reset transient search, filter, and confirm dialog state cleanly on org switch.
  useEffect(() => {
    setQuery('');
    setCategory('all');
    setAskingModule(null);
    setAnnouncement('');
  }, [slug]);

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

  const { hiddenSet, toggle: toggleAppHidden, reset: resetAppHidden } = useAppRailHidden(verifiedRailOrgKey);
  const pinnedWorkspaceApps = useMemo(
    () => activeWorkspaceApps.filter((a) => !hiddenSet.has(a.id)),
    [activeWorkspaceApps, hiddenSet],
  );
  const {
    orderedApps: orderedPinnedApps,
    hasCustomOrder,
    reset: resetAppOrder,
  } = useAppRailOrder(verifiedRailOrgKey, pinnedWorkspaceApps, activeWorkspaceApps);
  const hasVisibleHiddenApps = useMemo(
    () => activeWorkspaceApps.some((a) => hiddenSet.has(a.id)),
    [activeWorkspaceApps, hiddenSet],
  );
  const hasCustomPrefs = hasCustomOrder || hasVisibleHiddenApps;

  const { pinnedPaths, togglePin, unpinItem } = useAppRailPinControl();
  const hasCalendarShortcut = false;
  const calendarPinned = Boolean(pinnedPaths.has('/$slug/calendar'));
  const hasMailShortcut = false;
  const mailPinned = Boolean(pinnedPaths.has('/$slug/mail'));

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
    if (!canCustomizeRail) return;
    resetAppOrder();
    resetAppHidden();
    setAnnouncement(tNav('appOrderMenu.resetAllAnnouncement'));
  };

  // Build all catalog entries grouped in Workplace order, excluding `ai` (user is already inside Apps & AI).
  const allEntries = useMemo<readonly CatalogAppCardEntry[]>(() => {
    const out: CatalogAppCardEntry[] = [];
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
        // Owners/admins also see deployment-installed org apps that are currently turned off so they can enable them inline.
        if (!activeApp && !(canManageOrgApps && switchableRows.length > 0)) continue;

        const hasAlwaysOnKernelItem = Boolean(
          APPS.find((app) => app.id === appId)?.groups.some((group) =>
            group.items.some((item) => item.module === 'kernel' && (!item.modules || item.modules.length === 0)),
          ),
        );
        const singleModuleRow =
          !hasAlwaysOnKernelItem && declaredModules.length === 1 && switchableRows.length === 1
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

  const availableCategories = useMemo<readonly WorkplaceCategoryId[]>(() => {
    const present = new Set(allEntries.map((entry) => entry.categoryId));
    return WORKPLACE_CATEGORIES.map((def) => def.id).filter((id) => present.has(id));
  }, [allEntries]);

  const filteredGroups = useMemo(() => {
    const foldedQuery = fold(query.trim());
    const tokens = foldedQuery ? foldedQuery.split(/\s+/).filter(Boolean) : [];
    const grouped = new Map<WorkplaceCategoryId, CatalogAppCardEntry[]>();
    for (const def of WORKPLACE_CATEGORIES) {
      grouped.set(def.id, []);
    }
    for (const entry of allEntries) {
      if (category !== 'all' && entry.categoryId !== category) continue;
      if (tokens.length > 0) {
        const catTitle = tNav(`workplace.categories.${entry.categoryId}`);
        const subModuleNames = entry.multiModuleRows.map((row) => nameOfModule(row.id)).join(' ');
        const haystack = fold(
          `${entry.label} ${entry.description} ${catTitle} ${WORKPLACE_SEARCH_KEYWORDS[entry.appId] ?? ''} ${subModuleNames}`,
        );
        if (!tokens.every((token) => haystack.includes(token))) continue;
      }
      grouped.get(entry.categoryId)?.push(entry);
    }
    return WORKPLACE_CATEGORIES.flatMap((def) => {
      const items = grouped.get(def.id) ?? [];
      return items.length > 0
        ? [{ id: def.id, title: tNav(`workplace.categories.${def.id}`), items }]
        : [];
    });
  }, [allEntries, category, query, tNav, tModules]); // oxlint-disable-line react-hooks/exhaustive-deps

  const askingTarget = askingModule ? deploymentRows.find((row) => row.id === askingModule) : undefined;
  const encodedSlug = encodeURIComponent(slug);

  const openApp = (to: NavItem['to']) => {
    void navigate({ to, params: { slug } });
  };

  return (
    <PageCanvas>
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="apps-hub-announcement">
        {announcement}
      </div>

      <PageHeader
        title={t('title')}
        subtitle={canManageOrgApps ? t('subtitle') : t('subtitleMember')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canCustomizeRail && hasCustomPrefs && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleResetRail}
                data-testid="apps-hub-reset-rail"
                className="min-h-11 md:min-h-9"
              >
                <ProjectIcon name="repeat" className="size-3.5" />
                {t('resetRail')}
              </Button>
            )}
            <Link
              to="/$slug/agents"
              params={{ slug }}
              data-testid="apps-hub-open-agents"
              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 md:min-h-9')}
            >
              <NavIcon name="agents" className="size-4" />
              {t('aiBannerAction')}
            </Link>
          </div>
        }
      />

      {/* Pinned apps strip ("Đã ghim lên thanh trái") */}
      {canCustomizeRail && (
        <section
          aria-labelledby={`${idBase}-pinned-heading`}
          data-testid="apps-hub-pinned-strip"
          className="mb-6 rounded-xl border border-border/70 bg-muted/30 p-3.5 sm:p-4"
        >
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ProjectIcon name="pin" className="size-4 text-primary" />
              <h2 id={`${idBase}-pinned-heading`} className="text-sm font-semibold text-foreground">
                {t('pinnedTitle')}
              </h2>
              <Badge variant="secondary" className="tabular-nums">
                {t('pinnedCount', { count: String(orderedPinnedApps.length) })}
              </Badge>
            </div>
            {(hasMailShortcut || hasCalendarShortcut) && togglePin && (
              <div className="flex flex-wrap items-center gap-1.5">
                {hasMailShortcut && (
                  <button
                    type="button"
                    data-testid="apps-hub-quick-pin-mail"
                    aria-pressed={mailPinned}
                    onClick={() => togglePin('/$slug/mail')}
                    className={cn(
                      'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8',
                      mailPinned
                        ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                        : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    <NavIcon name="mail" className="size-3.5" />
                    <span>{t('mailShortcutLabel')}</span>
                    <ProjectIcon name={mailPinned ? 'pin' : 'pinOff'} className="size-3" />
                  </button>
                )}
                {hasCalendarShortcut && (
                  <button
                    type="button"
                    data-testid="apps-hub-quick-pin-calendar"
                    aria-pressed={calendarPinned}
                    onClick={() => togglePin('/$slug/calendar')}
                    className={cn(
                      'inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8',
                      calendarPinned
                        ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                        : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    <NavIcon name="calendar" className="size-3.5" />
                    <span>{t('calendarShortcutLabel')}</span>
                    <ProjectIcon name={calendarPinned ? 'pin' : 'pinOff'} className="size-3" />
                  </button>
                )}
              </div>
            )}
          </div>

          {orderedPinnedApps.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="apps-hub-pinned-empty">
              {t('pinnedEmpty')}
            </p>
          ) : (
            <ul className="flex flex-wrap gap-2">
              {orderedPinnedApps.map((app) => {
                const label = tNav(`apps.${app.id}`);
                const href = app.home.replace('$slug', encodedSlug);
                return (
                  <li
                    key={app.id}
                    data-testid={`apps-hub-pinned-chip-${app.id}`}
                    className="inline-flex items-center overflow-hidden rounded-lg border border-border bg-card shadow-2xs"
                  >
                    <a
                      href={href}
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
                        openApp(app.home);
                      }}
                      className="inline-flex min-h-11 items-center gap-2 px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:px-2.5 md:text-xs"
                    >
                      <NavIcon name={APP_ICON[app.id]} className="size-4 text-primary md:size-3.5" />
                      <span>{label}</span>
                    </a>
                    <button
                      type="button"
                      data-testid={`apps-hub-pinned-unpin-${app.id}`}
                      aria-label={tNav('workplace.unpinAppAria', { name: label })}
                      onClick={() => handleTogglePin(app.id)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center border-l border-border/70 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none md:min-h-8 md:min-w-8"
                    >
                      <NavIcon name="close" className="size-3.5" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {/* Search & Category filter bar */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-sm">
          <NavIcon
            name="search"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            data-testid="apps-hub-search"
            aria-label={t('searchAria')}
            placeholder={t('searchPlaceholder')}
            className="min-h-11 w-full rounded-lg border border-field-border bg-background pr-3 pl-9 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:h-9 md:min-h-0"
          />
        </div>

        <div
          role="group"
          aria-label={t('categoryTabsLabel')}
          data-testid="apps-hub-categories"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            data-testid="apps-hub-category-all"
            aria-pressed={category === 'all'}
            onClick={() => setCategory('all')}
            className={cn(
              'inline-flex min-h-11 items-center rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8',
              category === 'all'
                ? 'border-primary/40 bg-primary/10 text-primary'
                : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
            )}
          >
            {t('categoryAll')}
          </button>
          {availableCategories.map((catId) => (
            <button
              key={catId}
              type="button"
              data-testid={`apps-hub-category-${catId}`}
              aria-pressed={category === catId}
              onClick={() => setCategory(catId)}
              className={cn(
                'inline-flex min-h-11 items-center rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none md:min-h-8',
                category === catId
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground',
              )}
            >
              {tNav(`workplace.categories.${catId}`)}
            </button>
          ))}
        </div>
      </div>

      {setApp.error && (
        <div className="mb-4">
          <ErrorText>{errorMessage(setApp.error)}</ErrorText>
        </div>
      )}

      {/* Categorized catalog grid */}
      {filteredGroups.length === 0 ? (
        <div data-testid="apps-hub-empty">
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
          {(query.trim() !== '' || category !== 'all') && (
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
        <div className="space-y-7">
          {filteredGroups.map((group) => {
            const headingId = `${idBase}-cat-${group.id}`;
            return (
              <section
                key={group.id}
                aria-labelledby={headingId}
                data-testid={`apps-hub-group-${group.id}`}
                className="space-y-3"
              >
                <h2 id={headingId} className="text-sm font-semibold text-foreground">
                  {group.title}
                </h2>
                <ul className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-3">
                  {group.items.map((entry) => {
                    const isAppActive = entry.activeApp !== null;
                    const isPinned = isAppActive && !hiddenSet.has(entry.appId);
                    const singleRow = entry.singleModuleRow;
                    const singleStatus = singleRow
                      ? !singleRow.entitled
                        ? 'notInPlan'
                        : singleRow.enabled
                          ? 'on'
                          : 'off'
                      : null;
                    const setupTarget =
                      canManageOrgApps && isAppActive
                        ? resolveAppSetupTarget(entry.appId, activeModules)
                        : null;
                    const href = entry.activeApp ? entry.activeApp.home.replace('$slug', encodedSlug) : null;

                    return (
                      <li key={entry.appId}>
                        <Card
                          data-testid={`apps-hub-card-${entry.appId}`}
                          data-active={isAppActive ? 'true' : 'false'}
                          className={cn(
                            'flex h-full flex-col justify-between gap-3 p-4 transition-colors motion-reduce:transition-none',
                            !isAppActive && 'border-dashed bg-muted/20',
                          )}
                        >
                          <div className="space-y-3">
                            <div className="flex items-start justify-between gap-3">
                              <div className="flex min-w-0 items-start gap-3">
                                <span
                                  className={cn(
                                    'flex size-10 shrink-0 items-center justify-center rounded-xl border',
                                    isAppActive
                                      ? 'border-primary/20 bg-primary/10 text-primary'
                                      : 'border-border bg-muted text-muted-foreground',
                                  )}
                                >
                                  <NavIcon name={APP_ICON[entry.appId]} className="size-5" />
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <h3 className="truncate text-sm font-semibold text-foreground">
                                      {entry.label}
                                    </h3>
                                    {singleStatus === 'off' && (
                                      <Badge variant="outline" data-testid={`apps-hub-status-${entry.appId}`}>
                                        {t('statusOff')}
                                      </Badge>
                                    )}
                                    {singleStatus === 'notInPlan' && (
                                      <Badge variant="outline" data-testid={`apps-hub-status-${entry.appId}`}>
                                        {t('statusNotInPlan')}
                                      </Badge>
                                    )}
                                  </div>
                                  <p className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                                    {entry.description}
                                  </p>
                                </div>
                              </div>

                              {/* Owners/Admins ONLY: inline Add/Remove switch for single-module apps */}
                              {canManageOrgApps && singleRow && (
                                <div
                                  className="flex min-h-11 shrink-0 items-center md:min-h-0"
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

                            {/* Owners/Admins ONLY: inline module switches for multi-module apps (Teamwork, Marketing) */}
                            {canManageOrgApps && entry.multiModuleRows.length > 0 && (
                              <div
                                data-testid={`apps-hub-submodules-${entry.appId}`}
                                className="rounded-lg border border-border/70 bg-muted/30"
                              >
                                <p className="sr-only">{t('subModulesLabel', { name: entry.label })}</p>
                                <ul className="divide-y divide-border/60">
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
                                        data-testid={`apps-hub-org-toggle-${row.id}`}
                                        className="flex min-h-11 items-center justify-between gap-2 px-2.5 py-1 text-xs md:min-h-8"
                                      >
                                        <span className="min-w-0 truncate text-foreground">{modLabel}</span>
                                        <div className="flex shrink-0 items-center gap-2">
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
                          </div>

                          {/* Card action footer */}
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {href && entry.activeApp && (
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
                                    openApp(entry.activeApp!.home);
                                  }}
                                  className={cn(
                                    buttonVariants({ variant: 'default', size: 'sm' }),
                                    'min-h-11 md:min-h-8',
                                  )}
                                >
                                  {t('openApp')}
                                </a>
                              )}

                              {canManageOrgApps && setupTarget && (
                                setupTarget.to === '/$slug/hr/employees' ? (
                                  <Link
                                    to="/$slug/hr/employees"
                                    params={{ slug }}
                                    search={setupTarget.search}
                                    data-testid={`apps-hub-setup-${entry.appId}`}
                                    aria-label={t('setupAppAria', { name: entry.label })}
                                    className={cn(
                                      buttonVariants({ variant: 'outline', size: 'sm' }),
                                      'min-h-11 md:min-h-8',
                                    )}
                                  >
                                    <NavIcon name="settings" className="size-3.5" />
                                    {t('setupApp')}
                                  </Link>
                                ) : setupTarget.to === '/$slug/settings/security' ? (
                                  <Link
                                    to="/$slug/settings/security"
                                    params={{ slug }}
                                    hash={setupTarget.hash}
                                    data-testid={`apps-hub-setup-${entry.appId}`}
                                    aria-label={t('setupAppAria', { name: entry.label })}
                                    className={cn(
                                      buttonVariants({ variant: 'outline', size: 'sm' }),
                                      'min-h-11 md:min-h-8',
                                    )}
                                  >
                                    <NavIcon name="settings" className="size-3.5" />
                                    {t('setupApp')}
                                  </Link>
                                ) : (
                                  <Link
                                    to={setupTarget.to}
                                    params={{ slug }}
                                    data-testid={`apps-hub-setup-${entry.appId}`}
                                    aria-label={t('setupAppAria', { name: entry.label })}
                                    className={cn(
                                      buttonVariants({ variant: 'outline', size: 'sm' }),
                                      'min-h-11 md:min-h-8',
                                    )}
                                  >
                                    <NavIcon name="settings" className="size-3.5" />
                                    {t('setupApp')}
                                  </Link>
                                )
                              )}
                            </div>

                            {isAppActive && canCustomizeRail && (
                              <Button
                                type="button"
                                variant={isPinned ? 'secondary' : 'ghost'}
                                size="sm"
                                data-testid={`apps-hub-pin-${entry.appId}`}
                                aria-pressed={isPinned}
                                onClick={() => handleTogglePin(entry.appId)}
                                className={cn(
                                  'min-h-11 md:min-h-8',
                                  isPinned && 'text-primary',
                                )}
                              >
                                <ProjectIcon name={isPinned ? 'pin' : 'pinOff'} className="size-3.5" />
                                <span>{isPinned ? t('unpinApp') : t('pinApp')}</span>
                                <span className="sr-only"> ({entry.label})</span>
                              </Button>
                            )}
                          </div>
                        </Card>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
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
