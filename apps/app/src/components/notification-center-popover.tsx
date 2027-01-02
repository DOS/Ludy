// SPDX-License-Identifier: AGPL-3.0-only
// Global Top Bar Notification Center popover with an inline Preferences & per-app mute view (#13866).
// Wired strictly to existing real backend RPCs (notifications.list/read/mute, notifications.push, today.mail).
// Zero fake switches, zero new AI calls; org/epoch guards prevent cross-org cache or error leaks.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  applyMutedChanges,
  formatRelativeNotificationTime,
  groupNotificationKindsByApp,
  isKnownKind,
  kindKey,
  notificationApp,
  notificationKinds,
  notificationTarget,
  type KnownNotificationKind,
  type NotificationAppFilter,
} from '../lib/notifications.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { unreadLabel } from '../lib/social-notifications.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { SETTINGS_CARD } from '../routes/settings/tabs.ts';
import {
  NotificationTargetLink,
  useNotificationAppLabel,
  useNotificationLine,
  type WorkNotification,
} from './notification-detail.tsx';
import { PushSetting } from './push-setting.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';

export type NotificationPopoverView = 'list' | 'prefs';

interface OrgGuard {
  originOrg: string | null;
  originEpoch: number;
  startedSlug: string;
}

interface NotificationsListData {
  items: WorkNotification[];
  unread: number;
  unreadWork: number;
  muted: string[];
}

function captureOrgGuard(startedSlug: string): OrgGuard {
  return {
    originOrg: captureCurrentOrg(),
    originEpoch: getCacheEpoch(queryClient),
    startedSlug,
  };
}

function isSameOrgGuard(guard: OrgGuard): boolean {
  return captureCurrentOrg() === guard.originOrg && getCacheEpoch(queryClient) === guard.originEpoch;
}

function listQueryKey() {
  return orpc.notifications.list.queryKey({ input: {} });
}

function applyOptimisticRead(
  old: NotificationsListData | undefined,
  input: { ids: string[] } | { all: true },
): NotificationsListData | undefined {
  if (!old) return old;
  if ('all' in input) {
    return {
      ...old,
      unread: 0,
      unreadWork: 0,
      items: old.items.map((item) => (item.read ? item : { ...item, read: true })),
    };
  }
  const idSet = new Set(input.ids);
  let delta = 0;
  const items = old.items.map((item) => {
    if (!item.read && idSet.has(item.id)) {
      delta += 1;
      return { ...item, read: true };
    }
    return item;
  });
  return {
    ...old,
    unread: Math.max(0, old.unread - delta),
    items,
  };
}

export interface NotificationCenterPopoverContentProps {
  slug: string;
  onClose?: (() => void) | undefined;
  initialView?: NotificationPopoverView | undefined;
  view?: NotificationPopoverView | undefined;
  onViewChange?: ((view: NotificationPopoverView) => void) | undefined;
}

export function NotificationCenterPopoverContent({
  slug,
  onClose,
  initialView = 'list',
  view: controlledView,
  onViewChange,
}: NotificationCenterPopoverContentProps) {
  const t = useTranslations('notifications');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const appLabel = useNotificationAppLabel();
  const modulesVersion = useModulesVersion();
  const idPrefix = useId();

  const [internalView, setInternalView] = useState<NotificationPopoverView>(initialView);
  const view = controlledView ?? internalView;
  const setView = useCallback(
    (next: NotificationPopoverView) => {
      if (controlledView === undefined) setInternalView(next);
      onViewChange?.(next);
    },
    [controlledView, onViewChange],
  );

  const [expandedApps, setExpandedApps] = useState<ReadonlySet<NotificationAppFilter>>(() => new Set());
  const [pendingKinds, setPendingKinds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingApps, setPendingApps] = useState<ReadonlySet<NotificationAppFilter>>(() => new Set());
  const [prefError, setPrefError] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);

  const gearButtonRef = useRef<HTMLButtonElement>(null);
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const lastSlugRef = useRef(slug);
  const prevViewRef = useRef<NotificationPopoverView>(view);
  const inFlightMutesRef = useRef<{ epoch: number; slug: string; count: number }>({
    epoch: -1,
    slug,
    count: 0,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset transient view/error/pending state if the active org slug changes while open.
  useEffect(() => {
    if (lastSlugRef.current === slug) return;
    lastSlugRef.current = slug;
    if (controlledView === undefined) setInternalView(initialView);
    onViewChange?.(initialView);
    setExpandedApps(new Set());
    setPendingKinds(new Set());
    setPendingApps(new Set());
    setPrefError(null);
    setReadError(null);
    inFlightMutesRef.current = { epoch: -1, slug, count: 0 };
  }, [slug, initialView, controlledView, onViewChange]);

  // Restore keyboard focus cleanly whenever view transitions between list and prefs (button click or Escape).
  useEffect(() => {
    const prev = prevViewRef.current;
    prevViewRef.current = view;
    if (prev === view) return;
    if (view === 'prefs') {
      backButtonRef.current?.focus();
    } else {
      gearButtonRef.current?.focus();
    }
  }, [view]);

  const list = useQuery(orpc.notifications.list.queryOptions({ input: {} }));
  const rawItems = list.data?.items ?? [];
  const items = useMemo(() => rawItems.filter((item) => isKnownKind(item.kind)), [rawItems]);
  const muted = list.data?.muted ?? [];
  const mutedSet = useMemo(() => new Set(muted), [muted]);
  const unreadCount = list.data?.unread ?? 0;
  const unreadBadge = unreadLabel(unreadCount);

  const wantsTrackerWords = items.some((n) => n.kind === 'meetings.tracker_alert');
  const wantsMembers = items.some((n) => n.kind === 'finance.bank_number_changed');
  const line = useNotificationLine(wantsTrackerWords, wantsMembers);

  const appGroups = useMemo(() => {
    void modulesVersion;
    const kinds = notificationKinds(installedModules());
    return groupNotificationKindsByApp(kinds);
  }, [modulesVersion]);

  const todayMail = useQuery({
    ...orpc.today.mail.get.queryOptions(),
    enabled: view === 'prefs',
  });
  const mailEnabled = getConfig().mailEnabled;

  const setTodayMail = useMutation({
    mutationFn: (input: { enabled: boolean; language: 'en' | 'vi' }) => client.today.mail.set(input),
    onMutate: async (input) => {
      const guard = captureOrgGuard(slug);
      const key = orpc.today.mail.get.queryOptions().queryKey;
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<{ enabled: boolean }>(key);
      if (isSameOrgGuard(guard)) {
        setPrefError(null);
        queryClient.setQueryData(key, { enabled: input.enabled });
      }
      return { guard, key, previous };
    },
    onError: (err, _input, context) => {
      if (!context || !isSameOrgGuard(context.guard)) return;
      queryClient.setQueryData(context.key, context.previous);
      if (mountedRef.current) {
        setPrefError(t('popover.saveError', { reason: errorMessage(err) }));
      }
    },
    onSettled: (_data, _err, _input, context) => {
      if (!context || !isSameOrgGuard(context.guard)) return;
      void queryClient.invalidateQueries({ queryKey: context.key });
    },
  });

  const read = useMutation({
    mutationFn: (input: { ids: string[] } | { all: true }) => client.notifications.read(input),
    onMutate: async (input) => {
      const guard = captureOrgGuard(slug);
      const key = listQueryKey();
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<NotificationsListData>(key);
      if (isSameOrgGuard(guard)) {
        setReadError(null);
        queryClient.setQueryData<NotificationsListData>(key, (old) => applyOptimisticRead(old, input));
      }
      return { guard, key, previous };
    },
    onError: (err, _input, context) => {
      if (!context || !isSameOrgGuard(context.guard)) return;
      if (context.previous) {
        const prev = context.previous;
        // Preserve any concurrent mute toggles made while the read request was in flight.
        queryClient.setQueryData<NotificationsListData>(context.key, (old) =>
          old
            ? {
                ...old,
                items: prev.items,
                unread: prev.unread,
                unreadWork: prev.unreadWork,
              }
            : prev,
        );
      }
      if (mountedRef.current) {
        setReadError(errorMessage(err));
      }
    },
    onSettled: (_data, _err, _input, context) => {
      if (!context || !isSameOrgGuard(context.guard)) return;
      void queryClient.invalidateQueries({ queryKey: context.key });
    },
  });

  const switchToPrefs = useCallback(() => {
    setPrefError(null);
    setView('prefs');
  }, [setView]);

  const switchToList = useCallback(() => {
    setView('list');
  }, [setView]);

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && view === 'prefs' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      switchToList();
    }
  };

  const toggleExpandApp = (app: NotificationAppFilter) => {
    setExpandedApps((prev) => {
      const next = new Set(prev);
      if (next.has(app)) next.delete(app);
      else next.add(app);
      return next;
    });
  };

  const toggleKind = async (kind: KnownNotificationKind, nextMuted: boolean) => {
    if (!list.data || pendingKinds.has(kind)) return;
    const app = notificationApp(kind);
    if (pendingApps.has(app)) return;

    const guard = captureOrgGuard(slug);
    const key = listQueryKey();
    const priorMuted = mutedSet.has(kind);
    if (
      inFlightMutesRef.current.epoch !== guard.originEpoch ||
      inFlightMutesRef.current.slug !== guard.startedSlug
    ) {
      inFlightMutesRef.current = { epoch: guard.originEpoch, slug: guard.startedSlug, count: 0 };
    }
    inFlightMutesRef.current.count += 1;

    setPrefError(null);
    setPendingKinds((prev) => {
      const next = new Set(prev);
      next.add(kind);
      return next;
    });

    try {
      await queryClient.cancelQueries({ queryKey: key });
      if (!isSameOrgGuard(guard)) return;

      queryClient.setQueryData<NotificationsListData>(key, (old) => {
        if (!old) return old;
        const changes = new Map<string, boolean>([[kind, nextMuted]]);
        return { ...old, muted: applyMutedChanges(old.muted, changes) };
      });

      await client.notifications.mute({ kind, muted: nextMuted });
    } catch (err) {
      if (isSameOrgGuard(guard)) {
        queryClient.setQueryData<NotificationsListData>(key, (old) => {
          if (!old) return old;
          const revert = new Map<string, boolean>([[kind, priorMuted]]);
          return { ...old, muted: applyMutedChanges(old.muted, revert) };
        });
        if (mountedRef.current) {
          setPrefError(t('popover.saveError', { reason: errorMessage(err) }));
        }
      }
    } finally {
      if (
        inFlightMutesRef.current.epoch === guard.originEpoch &&
        inFlightMutesRef.current.slug === guard.startedSlug
      ) {
        inFlightMutesRef.current.count = Math.max(0, inFlightMutesRef.current.count - 1);
        if (inFlightMutesRef.current.count === 0 && isSameOrgGuard(guard)) {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      }
      // Clear pending even after a same-org cacheEpoch bump so switches never stick disabled.
      if (mountedRef.current && lastSlugRef.current === guard.startedSlug) {
        setPendingKinds((prev) => {
          const next = new Set(prev);
          next.delete(kind);
          return next;
        });
      }
    }
  };

  const toggleApp = async (app: NotificationAppFilter, groupKinds: readonly KnownNotificationKind[]) => {
    if (!list.data || pendingApps.has(app)) return;
    if (groupKinds.some((k) => pendingKinds.has(k))) return;

    const allOn = groupKinds.every((k) => !mutedSet.has(k));
    const targetMuted = allOn;
    const toChange = groupKinds.filter((k) => mutedSet.has(k) !== targetMuted);
    if (toChange.length === 0) return;

    const guard = captureOrgGuard(slug);
    const key = listQueryKey();
    const priorMap = new Map<string, boolean>(toChange.map((k) => [k, mutedSet.has(k)]));
    const optimisticMap = new Map<string, boolean>(toChange.map((k) => [k, targetMuted]));
    if (
      inFlightMutesRef.current.epoch !== guard.originEpoch ||
      inFlightMutesRef.current.slug !== guard.startedSlug
    ) {
      inFlightMutesRef.current = { epoch: guard.originEpoch, slug: guard.startedSlug, count: 0 };
    }
    inFlightMutesRef.current.count += 1;

    setPrefError(null);
    setPendingApps((prev) => {
      const next = new Set(prev);
      next.add(app);
      return next;
    });

    try {
      await queryClient.cancelQueries({ queryKey: key });
      if (!isSameOrgGuard(guard)) return;

      queryClient.setQueryData<NotificationsListData>(key, (old) => {
        if (!old) return old;
        return { ...old, muted: applyMutedChanges(old.muted, optimisticMap) };
      });

      const results = await Promise.allSettled(
        toChange.map((kind) => client.notifications.mute({ kind, muted: targetMuted })),
      );
      if (!isSameOrgGuard(guard)) return;

      const revert = new Map<string, boolean>();
      let firstError: unknown = null;
      let succeeded = 0;

      results.forEach((res, idx) => {
        const kind = toChange[idx]!;
        if (res.status === 'fulfilled') {
          succeeded += 1;
        } else {
          if (firstError === null) firstError = res.reason;
          revert.set(kind, priorMap.get(kind) ?? !targetMuted);
        }
      });

      if (revert.size > 0) {
        queryClient.setQueryData<NotificationsListData>(key, (old) => {
          if (!old) return old;
          return { ...old, muted: applyMutedChanges(old.muted, revert) };
        });
        if (mountedRef.current) {
          const reason = errorMessage(firstError);
          setPrefError(
            succeeded > 0
              ? t('popover.partialError', {
                  succeeded: String(succeeded),
                  total: String(toChange.length),
                  failed: String(revert.size),
                  reason,
                })
              : t('popover.saveError', { reason }),
          );
        }
      }
    } finally {
      if (
        inFlightMutesRef.current.epoch === guard.originEpoch &&
        inFlightMutesRef.current.slug === guard.startedSlug
      ) {
        inFlightMutesRef.current.count = Math.max(0, inFlightMutesRef.current.count - 1);
        if (inFlightMutesRef.current.count === 0 && isSameOrgGuard(guard)) {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      }
      if (mountedRef.current && lastSlugRef.current === guard.startedSlug) {
        setPendingApps((prev) => {
          const next = new Set(prev);
          next.delete(app);
          return next;
        });
      }
    }
  };

  const todayMailEnabled = setTodayMail.isPending
    ? setTodayMail.variables?.enabled === true
    : (todayMail.data?.enabled ?? false);

  const handleMarkItemRead = (item: WorkNotification) => {
    if (!item.read) {
      read.mutate({ ids: [item.id] });
    }
  };

  if (view === 'prefs') {
    return (
      <div
        data-testid="notification-popover-prefs-view"
        className="flex max-h-[min(32rem,calc(100dvh-6rem))] flex-col"
        onKeyDown={handlePanelKeyDown}
      >
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <Button
            ref={backButtonRef}
            type="button"
            variant="ghost"
            size="icon"
            onClick={switchToList}
            aria-label={t('popover.backToList')}
            data-testid="notification-popover-back-btn"
            className="size-8 shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
          >
            <ProjectIcon name="back" className="size-4" />
          </Button>
          <PopoverTitle className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
            {t('popover.prefsTitle')}
          </PopoverTitle>
        </div>

        {/* Keep mutation errors pinned above the scroll area so failures at the bottom remain visible. */}
        {(list.error || prefError) && (
          <div className="border-b border-border px-3 py-2" data-testid="notification-popover-pref-error">
            <ErrorText>{prefError ?? errorMessage(list.error)}</ErrorText>
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
          <p className="text-xs text-subtle-foreground">{t('settingsHint')}</p>

          {list.isLoading ? (
            <ListSkeleton />
          ) : (
            <div className="divide-y divide-border rounded-lg border border-border bg-card">
              {appGroups.map(({ app, kinds }) => {
                const enabledCount = kinds.filter((k) => !mutedSet.has(k)).length;
                const allOn = enabledCount === kinds.length;
                const noneOn = enabledCount === 0;
                const isExpanded = expandedApps.has(app);
                const appBusy = pendingApps.has(app) || kinds.some((k) => pendingKinds.has(k));
                const name = appLabel(app);
                const statusLabel = allOn
                  ? t('popover.allOn')
                  : noneOn
                    ? t('popover.allMuted')
                    : t('popover.partialCount', { on: String(enabledCount), total: String(kinds.length) });

                return (
                  <div key={app} data-testid={`notification-pref-group-${app}`}>
                    <div className="flex items-center justify-between gap-2 px-2.5 py-2">
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        data-testid={`notification-pref-app-expand-${app}`}
                        onClick={() => toggleExpandApp(app)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
                      >
                        <NavIcon
                          name="chevronRight"
                          className={cn(
                            'size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none',
                            isExpanded && 'rotate-90',
                          )}
                        />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{name}</span>
                        <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">{statusLabel}</span>
                      </button>
                      <Switch
                        checked={allOn}
                        disabled={!list.data || appBusy}
                        aria-label={t('popover.toggleApp', { app: name })}
                        data-testid={`notification-pref-app-toggle-${app}`}
                        onCheckedChange={() => void toggleApp(app, kinds)}
                      />
                    </div>

                    {isExpanded && (
                      <ul className="space-y-1 border-t border-border/60 bg-muted/20 px-3 py-2">
                        {kinds.map((kind) => {
                          const on = !mutedSet.has(kind);
                          const kindBusy = pendingKinds.has(kind) || pendingApps.has(app);
                          const switchId = `${idPrefix}-${kindKey(kind)}`;
                          return (
                            <li key={kind} className="flex items-center justify-between gap-3 py-1">
                              <label
                                htmlFor={switchId}
                                className="min-w-0 flex-1 cursor-pointer text-xs leading-snug text-muted-foreground max-md:flex max-md:min-h-11 max-md:items-center"
                              >
                                {t(`kinds.${kindKey(kind)}`)}
                              </label>
                              <Switch
                                id={switchId}
                                checked={on}
                                disabled={!list.data || kindBusy}
                                aria-label={t(`kinds.${kindKey(kind)}`)}
                                data-testid={`notification-pref-kind-${kind}`}
                                onCheckedChange={(checked) => void toggleKind(kind, checked !== true)}
                              />
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Real existing daily brief email opt-in (#2406). */}
          <div className="space-y-2 rounded-lg border border-border bg-card px-3 py-2.5" data-testid="notification-popover-today-mail">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <label htmlFor={`${idPrefix}-today-mail`} className="block cursor-pointer text-xs font-medium text-foreground">
                  {t('todayMail.title')}
                </label>
                {!mailEnabled && <p className="text-xs text-subtle-foreground">{t('popover.emailDigestNoMail')}</p>}
              </div>
              <Switch
                id={`${idPrefix}-today-mail`}
                checked={todayMailEnabled}
                disabled={!todayMail.data || todayMail.isPending || setTodayMail.isPending}
                aria-label={t('todayMail.label')}
                data-testid="notification-popover-today-mail-toggle"
                onCheckedChange={(checked) => setTodayMail.mutate({ enabled: checked === true, language: locale })}
              />
            </div>
            {todayMail.error && <ErrorText>{errorMessage(todayMail.error)}</ErrorText>}
          </div>

          {/* Browser push on this device (#3736): automatically hidden when VAPID keys are not configured. */}
          <PushSetting />
        </div>

        <div className="border-t border-border px-3 py-2">
          <Link
            to="/$slug/settings/notifications"
            params={{ slug }}
            hash={SETTINGS_CARD.notifications}
            onClick={onClose}
            data-testid="notification-popover-advanced-link"
            className={cn(
              buttonVariants({ variant: 'ghost', size: 'sm' }),
              'w-full justify-between text-xs text-muted-foreground hover:text-foreground',
              PHONE_TARGET,
            )}
          >
            <span className="truncate">{t('popover.advancedSettings')}</span>
            <NavIcon name="chevronRight" className="size-3.5 shrink-0" />
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="notification-popover-list-view"
      className="flex max-h-[min(32rem,calc(100dvh-6rem))] flex-col"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <PopoverTitle className="truncate text-sm font-semibold text-foreground">
            {t('title')}
          </PopoverTitle>
          {unreadBadge && (
            <Badge variant="brand" data-testid="notification-popover-unread-badge">
              {unreadBadge}
            </Badge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!unreadCount || read.isPending}
            loading={read.isPending && read.variables !== undefined && 'all' in read.variables}
            data-testid="notification-popover-read-all"
            className="text-xs max-md:min-h-11"
            onClick={() => read.mutate({ all: true })}
          >
            {t('readAll')}
          </Button>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  ref={gearButtonRef}
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={t('popover.openPrefs')}
                  data-testid="notification-popover-prefs-btn"
                  className="size-8 shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                  onClick={switchToPrefs}
                />
              }
            >
              <NavIcon name="settings" className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end">
              {t('popover.openPrefs')}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="notification-popover-scroll">
        {(list.error || readError) && (
          <div className="space-y-2 p-3">
            <ErrorText>{readError ?? errorMessage(list.error)}</ErrorText>
            {list.error && (
              <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>
                {t('popover.retry')}
              </Button>
            )}
          </div>
        )}

        {list.isLoading ? (
          <div className="p-3">
            <ListSkeleton />
          </div>
        ) : items.length === 0 && !list.error ? (
          <div className="p-4">
            <Empty compact title={t('empty')} hint={t('emptyHint')} />
          </div>
        ) : (
          <ul className="divide-y divide-border" data-testid="notification-popover-list">
            {items.map((item) => {
              const relative = formatRelativeNotificationTime(item.createdAt, locale);
              const app = appLabel(notificationApp(item.kind));
              const target = notificationTarget(item);
              const inner = (
                <>
                  <span
                    className={cn(
                      'mt-1.5 size-2 shrink-0 rounded-full',
                      item.read ? 'bg-transparent' : 'bg-primary',
                    )}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span
                      className={cn(
                        'block text-xs leading-snug',
                        item.read ? 'text-muted-foreground' : 'font-medium text-foreground',
                      )}
                    >
                      {line(item)}
                      {!item.read && <span className="sr-only"> ({t('unread')})</span>}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-1.5 text-xs text-subtle-foreground">
                      <span className="font-medium text-muted-foreground">{app}</span>
                      <span aria-hidden="true">·</span>
                      <time dateTime={item.createdAt}>{relative || f.dateTime(item.createdAt)}</time>
                    </span>
                  </span>
                </>
              );
              const rowClass = cn(
                'flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors max-md:min-h-11 hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset',
                !item.read && 'bg-primary/5',
              );

              return (
                <li key={item.id}>
                  {target ? (
                    <NotificationTargetLink
                      slug={slug}
                      target={target}
                      detail={item.detail}
                      className={rowClass}
                      onClick={() => {
                        handleMarkItemRead(item);
                        onClose?.();
                      }}
                    >
                      {inner}
                    </NotificationTargetLink>
                  ) : (
                    <button
                      type="button"
                      className={rowClass}
                      onClick={() => handleMarkItemRead(item)}
                    >
                      {inner}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-t border-border px-3 py-2">
        <Link
          to="/$slug/notifications"
          params={{ slug }}
          onClick={onClose}
          data-testid="notification-popover-view-all"
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'sm' }),
            'w-full justify-between text-xs text-muted-foreground hover:text-foreground',
            PHONE_TARGET,
          )}
        >
          <span className="truncate">{t('popover.viewAll')}</span>
          <NavIcon name="chevronRight" className="size-3.5 shrink-0" />
        </Link>
      </div>
    </div>
  );
}

export interface NotificationCenterPopoverProps {
  slug: string;
  bellLabel: string;
  unreadNotices?: string | null | undefined;
  active?: boolean | undefined;
  triggerClassName?: string | undefined;
}

export function NotificationCenterPopover({
  slug,
  bellLabel,
  unreadNotices = null,
  active = false,
  triggerClassName,
}: NotificationCenterPopoverProps) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<NotificationPopoverView>('list');

  // Close popover and reset view on org change so stale state never persists across tenants.
  useEffect(() => {
    setOpen(false);
    setView('list');
  }, [slug]);

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && view === 'prefs' && details.reason === 'escape-key') {
          setView('list');
          return;
        }
        if (!nextOpen) setView('list');
        setOpen(nextOpen);
      }}
    >
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  data-testid="topbar-notifications-link"
                  className={cn(
                    triggerClassName,
                    unreadNotices ? 'h-7 w-auto min-w-7 gap-1 px-1.5' : 'size-7',
                    'data-popup-open:bg-sidebar-accent data-popup-open:text-foreground',
                  )}
                />
              }
            />
          }
        >
          <span className="sr-only">{bellLabel}</span>
          <NavIcon name="alerts" className="size-4 shrink-0" />
          {unreadNotices && (
            <span
              aria-hidden="true"
              data-testid="topbar-notifications-badge"
              className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 font-mono text-xs leading-none font-semibold text-primary-foreground tabular-nums"
            >
              {unreadNotices}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end">
          {bellLabel}
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-96 max-w-[calc(100vw-2rem)] overflow-hidden p-0"
        data-testid="notification-center-popover"
      >
        {open && (
          <NotificationCenterPopoverContent
            key={slug}
            slug={slug}
            view={view}
            onViewChange={setView}
            onClose={() => {
              setView('list');
              setOpen(false);
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
