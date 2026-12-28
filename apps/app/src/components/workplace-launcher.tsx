// SPDX-License-Identifier: AGPL-3.0-only
// Categorized Workplace app launcher (#13302, docs/plan/navigation-shell-v2.md §5):
// reads already-loaded org/role-filtered apps and badges with zero extra network calls,
// supports Vietnamese diacritic-insensitive & English search, personal AppRail pin/unpin,
// and an admin-only link to /$slug/settings/apps.
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@ludy/ui/components/sheet';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import type { AppId, InstalledApp, NavItem } from '../lib/apps.ts';
import { APP_ICON } from '../lib/menu-icons.ts';
import { fold } from '../lib/palette.ts';

export type WorkplaceCategoryId = 'collaboration' | 'growth' | 'operations' | 'intelligence';

export interface WorkplaceCategoryDefinition {
  readonly id: WorkplaceCategoryId;
  readonly appIds: readonly AppId[];
}

export const WORKPLACE_CATEGORIES: readonly WorkplaceCategoryDefinition[] = [
  { id: 'collaboration', appIds: ['messenger', 'teamwork'] },
  { id: 'growth', appIds: ['crm', 'marketing'] },
  { id: 'operations', appIds: ['finance', 'hr', 'sign'] },
  { id: 'intelligence', appIds: ['ai', 'analytics'] },
] as const;

export const WORKPLACE_APP_CATEGORY: Record<AppId, WorkplaceCategoryId> = {
  messenger: 'collaboration',
  teamwork: 'collaboration',
  crm: 'growth',
  marketing: 'growth',
  finance: 'operations',
  hr: 'operations',
  sign: 'operations',
  ai: 'intelligence',
  analytics: 'intelligence',
};

export const WORKPLACE_SEARCH_KEYWORDS: Record<AppId, string> = {
  messenger: 'tin nhan chat kenh dm thao luan messenger channels messages',
  teamwork: 'cong tac viec lich du an ghi chu cuoc hop mail thu dien tu hop thu tasks calendar projects notes meetings email',
  crm: 'kinh doanh khach hang hop thu lien he co hoi lich hen bao gia don ban sales inbox contacts deals bookings quotes orders',
  marketing: 'bai dang quang cao email bao cao chien dich social posts ads campaigns reports',
  finance: 'tai chinh ke toan chung tu hoa don ban hang mua hang ngan hang thue vat so sach ton kho accounting invoices bank tax ledger stock',
  hr: 'nhan su nhan vien cham cong bang luong tuyen dung cong nhan vien employees attendance payroll recruiting portal',
  sign: 'ky so hop dong tai lieu mau xac minh esign contracts envelopes templates verify',
  analytics: 'phan tich bieu do bao cao chi so dashboard metrics reports',
  ai: 'ludy dong nghiep ai ngan sach ket noi mcp coworkers budgets connections',
};

export interface WorkplaceAppBadgeSummary {
  badgeCount: number | string | null;
  showDot: boolean;
}

export function resolveWorkplaceAppBadge(
  app: InstalledApp,
  badges: Partial<Record<string, number | string | null>>,
  appDots: Partial<Record<string, boolean>>,
): WorkplaceAppBadgeSummary {
  const showDot = appDots[app.id] === true;
  const badgeValues = app.groups
    .flatMap((g) => g.items)
    .map((item) => badges[item.label as keyof typeof badges])
    .filter((b): b is number | string => b != null && b !== 0 && b !== '');
  const badgeCount: number | string | null =
    badgeValues.length > 0
      ? badgeValues.every((b) => typeof b === 'number')
        ? badgeValues.reduce<number>((sum, b) => sum + (b as number), 0)
        : (badgeValues[0] ?? null)
      : null;
  return { badgeCount, showDot };
}

export interface WorkplaceLauncherProps {
  mode: 'popover' | 'sheet';
  slug: string;
  apps: readonly InstalledApp[];
  currentAppId: AppId | null;
  badges: Partial<Record<string, number | string | null>>;
  appDots: Partial<Record<string, boolean>>;
  hiddenSet: ReadonlySet<AppId>;
  hasCustomPrefs: boolean;
  canCustomizeRail: boolean;
  canManageOrgApps?: boolean | undefined;
  pinnedPaths?: ReadonlySet<string> | undefined;
  onToggleSubAppPin?: ((to: NavItem['to']) => void) | undefined;
  onToggleHidden: (appId: AppId) => void;
  onResetDefaults: () => void;
  onLaunchApp: (to: NavItem['to']) => void;
  onOpenManageOrgApps?: (() => void) | undefined;
  triggerClassName: string;
  triggerAriaLabel: string;
  triggerContent: ReactNode;
  triggerRef?: ((el: HTMLButtonElement | null) => void) | undefined;
}

interface FilteredAppEntry {
  app: InstalledApp;
  label: string;
  description: string;
}

interface FilteredCategoryGroup {
  id: WorkplaceCategoryId;
  title: string;
  apps: FilteredAppEntry[];
  showCalendarQuickPin: boolean;
  showMailQuickPin: boolean;
}

export function WorkplaceLauncher({
  mode,
  slug,
  apps,
  currentAppId,
  badges,
  appDots,
  hiddenSet,
  hasCustomPrefs,
  canCustomizeRail,
  canManageOrgApps = false,
  pinnedPaths,
  onToggleSubAppPin,
  onToggleHidden,
  onResetDefaults,
  onLaunchApp,
  onOpenManageOrgApps,
  triggerClassName,
  triggerAriaLabel,
  triggerContent,
  triggerRef,
}: WorkplaceLauncherProps) {
  const t = useTranslations('nav');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const idBase = useId();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const encodedSlug = encodeURIComponent(slug);
  const isSheet = mode === 'sheet';

  useEffect(() => {
    setOpen(false);
    setQuery('');
  }, [slug]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      setQuery('');
    }
  };

  const hasCalendarItem = useMemo(
    () =>
      apps.some(
        (app) =>
          app.id === 'teamwork' &&
          app.groups.some((group) => group.items.some((item) => item.to === '/$slug/calendar')),
      ),
    [apps],
  );
  const calendarPinned = Boolean(pinnedPaths?.has('/$slug/calendar'));
  const hasMailItem = useMemo(
    () =>
      apps.some(
        (app) =>
          app.id === 'teamwork' &&
          app.groups.some((group) => group.items.some((item) => item.to === '/$slug/mail')),
      ),
    [apps],
  );
  const mailPinned = Boolean(pinnedPaths?.has('/$slug/mail'));

  const filteredGroups = useMemo<FilteredCategoryGroup[]>(() => {
    if (!open) return [];
    const appsById = new Map<AppId, InstalledApp>();
    for (const app of apps) {
      appsById.set(app.id, app);
    }
    const foldedQuery = fold(query.trim());
    const tokens = foldedQuery ? foldedQuery.split(/\s+/).filter(Boolean) : [];

    const grouped = new Map<WorkplaceCategoryId, FilteredAppEntry[]>();
    for (const def of WORKPLACE_CATEGORIES) {
      grouped.set(def.id, []);
    }

    for (const def of WORKPLACE_CATEGORIES) {
      const catTitle = t(`workplace.categories.${def.id}`);
      for (const appId of def.appIds) {
        const app = appsById.get(appId);
        if (!app) continue;
        const label = t(`apps.${app.id}`);
        const description =
          app.id === 'hr' && app.home === '/$slug/hr/my'
            ? t('workplace.descriptions.hrMember')
            : t(`workplace.descriptions.${app.id}`);
        if (tokens.length > 0) {
          const haystack = fold(
            `${label} ${description} ${catTitle} ${WORKPLACE_SEARCH_KEYWORDS[app.id] ?? ''}`,
          );
          if (!tokens.every((token) => haystack.includes(token))) continue;
        }
        grouped.get(WORKPLACE_APP_CATEGORY[app.id])?.push({ app, label, description });
      }
    }

    const calendarLabel = t('workplace.calendarQuickPin');
    const calendarMatches =
      hasCalendarItem &&
      Boolean(onToggleSubAppPin) &&
      tokens.every((token) => fold(`${calendarLabel} calendar lich`).includes(token));
    const mailLabel = t('workplace.mailQuickPin');
    const mailMatches =
      hasMailItem &&
      Boolean(onToggleSubAppPin) &&
      tokens.every((token) => fold(`${mailLabel} mail email hop thu webmail`).includes(token));

    const out: FilteredCategoryGroup[] = [];
    for (const def of WORKPLACE_CATEGORIES) {
      const catApps = grouped.get(def.id) ?? [];
      const showCalendarQuickPin = def.id === 'collaboration' && calendarMatches;
      const showMailQuickPin = def.id === 'collaboration' && mailMatches;
      if (catApps.length === 0 && !showCalendarQuickPin && !showMailQuickPin) continue;
      out.push({
        id: def.id,
        title: t(`workplace.categories.${def.id}`),
        apps: catApps,
        showCalendarQuickPin,
        showMailQuickPin,
      });
    }
    return out;
  }, [apps, hasCalendarItem, hasMailItem, onToggleSubAppPin, open, query, t]);

  const handleLaunch = (to: NavItem['to']) => {
    setOpen(false);
    setQuery('');
    onLaunchApp(to);
  };

  const handleManageOrgAppsClick = () => {
    setOpen(false);
    setQuery('');
    if (onOpenManageOrgApps) {
      onOpenManageOrgApps();
    } else {
      onLaunchApp('/$slug/settings/apps' as NavItem['to']);
    }
  };

  const renderSearchBar = (
    <div className="flex items-center gap-2">
      <div className="relative flex-1">
        <NavIcon
          name="search"
          className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <input
          ref={searchInputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          data-testid="workplace-search-input"
          aria-label={t('workplace.searchAria')}
          placeholder={t('workplace.searchPlaceholder')}
          className={cn(
            'w-full rounded-lg border border-field-border bg-background pr-3 pl-8 text-sm text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
            isSheet ? 'min-h-11 py-2' : 'h-9 py-1.5',
          )}
        />
      </div>
      {canCustomizeRail && hasCustomPrefs && (
        <button
          type="button"
          data-testid="workplace-reset-default"
          onClick={() => {
            onResetDefaults();
            searchInputRef.current?.focus();
          }}
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
            isSheet ? 'min-h-11 px-3' : 'h-9',
          )}
        >
          <ProjectIcon name="repeat" className="size-3.5" />
          <span>{t('workplace.resetDefault')}</span>
        </button>
      )}
    </div>
  );

  const renderCatalogBody = (
    <div className="space-y-4">
      {filteredGroups.length === 0 ? (
        <div
          data-testid="workplace-empty-state"
          className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/80 px-4 py-8 text-center"
        >
          <p className="text-sm text-muted-foreground">{t('workplace.emptySearch')}</p>
          {query.trim().length > 0 && (
            <button
              type="button"
              data-testid="workplace-clear-search"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              className={cn(
                'inline-flex items-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                isSheet ? 'min-h-11' : 'h-8',
              )}
            >
              {t('workplace.clearSearch')}
            </button>
          )}
        </div>
      ) : (
        filteredGroups.map((group) => {
          const headingId = `${idBase}-cat-${group.id}`;
          return (
            <section
              key={group.id}
              aria-labelledby={headingId}
              data-testid={`workplace-category-${group.id}`}
              className="space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <p id={headingId} className="text-xs font-semibold tracking-wide text-muted-foreground">
                  {group.title}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {group.showMailQuickPin && onToggleSubAppPin && (
                    <button
                      type="button"
                      data-testid="workplace-quick-pin-mail"
                      aria-pressed={mailPinned}
                      aria-label={mailPinned ? t('workplace.mailUnpinAria') : t('workplace.mailPinAria')}
                      onClick={() => onToggleSubAppPin('/$slug/mail')}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                        isSheet ? 'min-h-11 px-3' : 'h-7',
                        mailPinned
                          ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                          : 'border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                    >
                      <NavIcon name="mail" className="size-3.5" />
                      <span>{t('workplace.mailQuickPin')}</span>
                      <ProjectIcon name={mailPinned ? 'pin' : 'pinOff'} className="size-3" />
                    </button>
                  )}
                  {group.showCalendarQuickPin && onToggleSubAppPin && (
                    <button
                      type="button"
                      data-testid="workplace-quick-pin-calendar"
                      aria-pressed={calendarPinned}
                      aria-label={calendarPinned ? t('workplace.calendarUnpinAria') : t('workplace.calendarPinAria')}
                      onClick={() => onToggleSubAppPin('/$slug/calendar')}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                        isSheet ? 'min-h-11 px-3' : 'h-7',
                        calendarPinned
                          ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                          : 'border-border bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                    >
                      <NavIcon name="calendar" className="size-3.5" />
                      <span>{t('workplace.calendarQuickPin')}</span>
                      <ProjectIcon name={calendarPinned ? 'pin' : 'pinOff'} className="size-3" />
                    </button>
                  )}
                </div>
              </div>
              {group.apps.length > 0 && (
                <ul className={cn('grid gap-2', isSheet ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2')}>
                  {group.apps.map(({ app, label, description }) => {
                    const href = app.home.replace('$slug', encodedSlug);
                    const isPinned = !hiddenSet.has(app.id);
                    const isActive = currentAppId === app.id;
                    const { badgeCount, showDot } = resolveWorkplaceAppBadge(app, badges, appDots);

                    const pinButton = (
                      <button
                        type="button"
                        data-testid={`workplace-pin-toggle-${app.id}`}
                        aria-pressed={isPinned}
                        aria-label={
                          isPinned
                            ? t('workplace.unpinAppAria', { name: label })
                            : t('workplace.pinAppAria', { name: label })
                        }
                        onClick={() => onToggleHidden(app.id)}
                        className={cn(
                          'absolute top-1.5 right-1.5 flex items-center justify-center rounded-lg transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
                          isSheet ? 'min-h-11 min-w-11' : 'size-7',
                          isPinned
                            ? 'text-primary hover:bg-primary/10'
                            : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                        )}
                      >
                        <ProjectIcon name={isPinned ? 'pin' : 'pinOff'} className="size-3.5" />
                      </button>
                    );

                    return (
                      <li
                        key={app.id}
                        data-testid={`workplace-app-card-${app.id}`}
                        data-pinned={isPinned ? 'true' : 'false'}
                        className={cn(
                          'group/card relative flex items-stretch rounded-xl border transition-colors motion-reduce:transition-none',
                          isActive
                            ? 'border-primary/40 bg-primary/5 dark:border-primary/50 dark:bg-primary/10'
                            : 'border-border/70 bg-card hover:border-border hover:bg-accent/40',
                        )}
                      >
                        <a
                          href={href}
                          data-testid={`workplace-app-launch-${app.id}`}
                          data-active={isActive ? 'true' : undefined}
                          aria-current={isActive ? 'true' : undefined}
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
                            handleLaunch(app.home);
                          }}
                          className={cn(
                            'flex min-w-0 flex-1 items-start gap-2.5 rounded-xl p-2.5 text-left focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                            isSheet ? 'min-h-14 pr-14' : 'pr-10',
                          )}
                        >
                          <span
                            className={cn(
                              'relative flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/50',
                              isActive ? 'text-primary' : 'text-foreground',
                            )}
                          >
                            <NavIcon name={APP_ICON[app.id]} className="size-4" />
                            {(showDot || badgeCount) && (
                              <span
                                aria-hidden="true"
                                data-testid={`workplace-app-badge-${app.id}`}
                                className={
                                  badgeCount
                                    ? 'absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-xs leading-none font-semibold text-primary-foreground tabular-nums ring-2 ring-popover'
                                    : 'absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-primary ring-2 ring-popover'
                                }
                              >
                                {badgeCount || ''}
                              </span>
                            )}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-sm font-medium text-foreground">{label}</span>
                              {badgeCount && <span className="sr-only"> ({badgeCount})</span>}
                              {!badgeCount && showDot && <span className="sr-only"> ({t('unreadBadge')})</span>}
                            </span>
                            <span className="mt-0.5 line-clamp-2 block text-xs leading-4 text-muted-foreground">
                              {description}
                            </span>
                          </span>
                        </a>
                        {canCustomizeRail &&
                          (isSheet ? (
                            pinButton
                          ) : (
                            <Tooltip>
                              <TooltipTrigger render={pinButton} />
                              <TooltipContent side="top">
                                {isPinned ? t('workplace.unpinTooltip') : t('workplace.pinTooltip')}
                              </TooltipContent>
                            </Tooltip>
                          ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })
      )}
    </div>
  );

  const renderAdminFooterLink = canManageOrgApps ? (
    <a
      href={`/${encodedSlug}/settings/apps`}
      data-testid="workplace-manage-apps-link"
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
        handleManageOrgAppsClick();
      }}
      className={cn(
        'inline-flex w-full items-center justify-between gap-2 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
        isSheet ? 'min-h-11 text-sm' : 'min-h-8',
      )}
    >
      <span className="truncate">{t('workplace.manageOrgApps')}</span>
      <ProjectIcon name="chevronRight" className="size-3.5 shrink-0" />
    </a>
  ) : null;

  if (isSheet) {
    return (
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetTrigger
          ref={triggerRef}
          data-testid="rail-workplace-trigger"
          aria-label={triggerAriaLabel}
          className={triggerClassName}
        >
          {triggerContent}
        </SheetTrigger>
        <SheetContent
          side="right"
          showCloseButton={false}
          closeLabel={t('workplace.close')}
          data-testid="workplace-launcher-sheet"
          aria-label={t('workplace.title')}
          className="h-dvh w-full max-w-none p-0 sm:max-w-md"
        >
          {open && (
            <>
              <SheetHeader className="gap-3 px-4 pt-[max(1rem,env(safe-area-inset-top))] pr-4 pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <SheetTitle>{t('workplace.title')}</SheetTitle>
                    <p className="mt-0.5 text-xs text-muted-foreground">{t('workplace.subtitle')}</p>
                  </div>
                  <SheetClose
                    aria-label={t('workplace.close')}
                    data-testid="workplace-sheet-close"
                    className="grid size-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    <NavIcon name="close" className="size-5" />
                  </SheetClose>
                </div>
                {renderSearchBar}
              </SheetHeader>
              <SheetBody className="px-4 py-3">{renderCatalogBody}</SheetBody>
              {renderAdminFooterLink && (
                <SheetFooter className="px-4 py-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                  {renderAdminFooterLink}
                </SheetFooter>
              )}
            </>
          )}
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        ref={triggerRef}
        data-testid="rail-workplace-trigger"
        aria-label={triggerAriaLabel}
        className={triggerClassName}
      >
        {triggerContent}
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={8}
        data-testid="workplace-launcher-popover"
        aria-label={t('workplace.title')}
        className="w-[520px] max-w-[calc(100vw-6rem)] max-h-[min(640px,80dvh)] overflow-y-auto p-4"
      >
        {open && (
          <div className="space-y-3">
            <div className="space-y-1">
              <PopoverTitle>{t('workplace.title')}</PopoverTitle>
              <p className="text-xs text-muted-foreground">{t('workplace.subtitle')}</p>
            </div>
            {renderSearchBar}
            {renderCatalogBody}
            {renderAdminFooterLink && (
              <div className="border-t border-border pt-2">{renderAdminFooterLink}</div>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
