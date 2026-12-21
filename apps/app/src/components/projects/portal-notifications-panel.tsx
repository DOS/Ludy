// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Client Portal Omnichannel Notifications, Approval-Reminder Queue & ZNS Spend Panel
// (Wave 36B Slice 2, #11178).
// Lazy-mounted inside ProjectPortalPanel. Works out of the box with ZNS off and AI off.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  PORTAL_NOTIFICATION_LIST_LIMIT_MAX,
  type PortalMessagingSettingsGetResult,
  type PortalNotificationChannelContract,
  type PortalNotificationItem,
  type PortalNotificationListResult,
  type PortalNotificationRecipientsResult,
  type PortalNotificationTargetKindContract,
  type ProjectPortalLinkItem,
  type ProjectPortalTaskItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ProjectIcon, type ProjectIconName } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { ErrorText, ListSkeleton } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { invalidateProjectPortalQueries } from '../../lib/project-portal-admin.ts';
import {
  capturePortalNotificationContext,
  computeZnsSpendPercent,
  isPortalNotificationContextCurrent,
  portalNotificationErrorHintKey,
  portalNotificationStatusBadgeVariant,
  resolvePortalZnsReadiness,
  templateIdForPortalTargetKind,
} from '../../lib/project-portal-notifications.ts';
import { toast } from '../../lib/toast.ts';
import {
  PortalNotificationComposeDialog,
  type PortalNotificationAiDraftSlotArgs,
  type PortalNotificationTargetOption,
} from './portal-notification-compose-dialog.tsx';
import { PortalZnsSettingsDialog } from './portal-zns-settings-dialog.tsx';

export interface PortalNotificationComposeTrigger {
  nonce: number;
  targetKind: PortalNotificationTargetKindContract;
  targetId: string;
  itemTitle: string;
  initialChannel?: PortalNotificationChannelContract | undefined;
}

export interface PortalNotificationsPanelProps {
  projectId: string;
  projectName?: string | undefined;
  orgName?: string | undefined;
  portalLinkId: string;
  portalLabel: string;
  linkState: ProjectPortalLinkItem['state'];
  portalTasks: readonly ProjectPortalTaskItem[];
  publishedUpdates: ReadonlyArray<{ id: string; title: string }>;
  canManageProject: boolean;
  isOrgAdmin?: boolean | undefined;
  isArchived?: boolean | undefined;
  aiDraftSlot?: ((args: PortalNotificationAiDraftSlotArgs) => ReactNode) | undefined;
  composeRequest?: PortalNotificationComposeTrigger | null | undefined;
  onComposeRequestHandled?: (() => void) | undefined;
  initialListData?: PortalNotificationListResult | undefined;
  initialRecipientsData?: PortalNotificationRecipientsResult | undefined;
  initialSettingsData?: PortalMessagingSettingsGetResult | undefined;
}

function channelIconName(channel: PortalNotificationChannelContract): ProjectIconName {
  if (channel === 'email') return 'file';
  if (channel === 'zns') return 'sparkles';
  return 'externalLink';
}

export function PortalNotificationsPanel({
  projectId,
  projectName,
  orgName,
  portalLinkId,
  portalLabel,
  linkState,
  portalTasks,
  publishedUpdates,
  canManageProject,
  isOrgAdmin = false,
  isArchived = false,
  aiDraftSlot,
  composeRequest = null,
  onComposeRequestHandled,
  initialListData,
  initialRecipientsData,
  initialSettingsData,
}: PortalNotificationsPanelProps) {
  const t = useTranslations('projects.portal.notifications');
  const f = useFormat();
  const queryClient = useQueryClient();
  const idPrefix = useId();

  const selectionKey = `${projectId}:${portalLinkId}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const mountedRef = useRef(true);
  const busyIdsRef = useRef<Set<string>>(new Set());
  const actionKeysRef = useRef<Map<string, string>>(new Map());

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lastMutationError, setLastMutationError] = useState<unknown>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [extraHistoryItems, setExtraHistoryItems] = useState<PortalNotificationItem[]>([]);
  const [extraHistoryCursor, setExtraHistoryCursor] = useState<string | null | undefined>(undefined);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false);
  const [extraPendingItems, setExtraPendingItems] = useState<PortalNotificationItem[]>([]);
  const [extraPendingCursor, setExtraPendingCursor] = useState<string | null | undefined>(undefined);
  const [loadingMorePending, setLoadingMorePending] = useState(false);
  const [composeState, setComposeState] = useState<{
    open: boolean;
    mode: 'create' | 'approve';
    initialChannel: PortalNotificationChannelContract;
    fixedTarget: PortalNotificationTargetOption | null;
    pendingNotification: PortalNotificationItem | null;
  }>({
    open: false,
    mode: 'create',
    initialChannel: 'email',
    fixedTarget: null,
    pendingNotification: null,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    busyIdsRef.current.clear();
    actionKeysRef.current.clear();
    setBusyIds(new Set());
    setLastMutationError(null);
    setSettingsOpen(false);
    setExtraHistoryItems([]);
    setExtraHistoryCursor(undefined);
    setLoadingMoreHistory(false);
    setExtraPendingItems([]);
    setExtraPendingCursor(undefined);
    setLoadingMorePending(false);
    setComposeState({
      open: false,
      mode: 'create',
      initialChannel: 'email',
      fixedTarget: null,
      pendingNotification: null,
    });
  }, [selectionKey]);

  const listQuery = useQuery({
    ...orpc.projects.portal.notifications.list.queryOptions({
      input: { projectId, limit: 50 },
    }),
    enabled: initialListData === undefined && Boolean(projectId),
  });

  const pendingListQuery = useQuery({
    ...orpc.projects.portal.notifications.list.queryOptions({
      input: { projectId, status: 'pending_approval', limit: PORTAL_NOTIFICATION_LIST_LIMIT_MAX },
    }),
    enabled: initialListData === undefined && Boolean(projectId),
  });

  const recipientsQuery = useQuery({
    ...orpc.projects.portal.notifications.recipients.queryOptions({
      input: { projectId, portalLinkId },
    }),
    enabled: initialRecipientsData === undefined && Boolean(projectId) && Boolean(portalLinkId),
  });

  const settingsQuery = useQuery({
    ...orpc.projects.portal.messagingSettings.get.queryOptions({
      input: {},
    }),
    enabled: initialSettingsData === undefined && Boolean(projectId),
  });

  const effectiveList = initialListData ?? listQuery.data;
  const effectiveRecipients = initialRecipientsData ?? recipientsQuery.data;
  const effectiveSettings = initialSettingsData?.settings ?? settingsQuery.data?.settings ?? null;

  const items = useMemo(() => {
    const baseItems = Array.isArray(effectiveList?.items) ? effectiveList.items : [];
    const pagedPending =
      initialListData === undefined && Array.isArray(pendingListQuery.data?.items)
        ? [...pendingListQuery.data.items, ...extraPendingItems]
        : [];
    const pagedHistory = initialListData === undefined ? extraHistoryItems : [];
    const seen = new Set<string>();
    const scoped: PortalNotificationItem[] = [];
    for (const item of [...pagedPending, ...baseItems, ...pagedHistory]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.portalLinkId !== portalLinkId) continue;
      scoped.push(item);
    }
    return scoped;
  }, [effectiveList, initialListData, pendingListQuery.data, extraPendingItems, extraHistoryItems, portalLinkId]);

  const effectivePendingCursor =
    initialListData !== undefined
      ? null
      : extraPendingCursor !== undefined
        ? extraPendingCursor
        : (pendingListQuery.data?.nextCursor ?? null);
  const effectiveHistoryCursor =
    initialListData !== undefined
      ? null
      : extraHistoryCursor !== undefined
        ? extraHistoryCursor
        : (listQuery.data?.nextCursor ?? null);

  const getStableActionKey = (actionId: string): string => {
    const existing = actionKeysRef.current.get(actionId);
    if (existing) return existing;
    const created = crypto.randomUUID();
    actionKeysRef.current.set(actionId, created);
    return created;
  };

  const handleLoadMorePending = async () => {
    if (!effectivePendingCursor || loadingMorePending) return;
    const ctx = capturePortalNotificationContext(queryClient, selectionKey);
    setLoadingMorePending(true);
    try {
      const page = await client.projects.portal.notifications.list({
        projectId,
        status: 'pending_approval',
        limit: PORTAL_NOTIFICATION_LIST_LIMIT_MAX,
        cursor: effectivePendingCursor,
      });
      if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
        return;
      }
      setExtraPendingItems((prev) => [...prev, ...(Array.isArray(page.items) ? page.items : [])]);
      setExtraPendingCursor(page.nextCursor ?? null);
    } catch (err) {
      if (isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
        setLastMutationError(err);
      }
    } finally {
      if (mountedRef.current) setLoadingMorePending(false);
    }
  };

  const handleLoadMoreHistory = async () => {
    if (!effectiveHistoryCursor || loadingMoreHistory) return;
    const ctx = capturePortalNotificationContext(queryClient, selectionKey);
    setLoadingMoreHistory(true);
    try {
      const page = await client.projects.portal.notifications.list({
        projectId,
        limit: 50,
        cursor: effectiveHistoryCursor,
      });
      if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
        return;
      }
      setExtraHistoryItems((prev) => [...prev, ...(Array.isArray(page.items) ? page.items : [])]);
      setExtraHistoryCursor(page.nextCursor ?? null);
    } catch (err) {
      if (isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
        setLastMutationError(err);
      }
    } finally {
      if (mountedRef.current) setLoadingMoreHistory(false);
    }
  };
  const recipients = useMemo(
    () => (Array.isArray(effectiveRecipients?.recipients) ? effectiveRecipients.recipients : []),
    [effectiveRecipients],
  );
  const partyRecipients = useMemo(
    () => recipients.filter((r) => r.kind === 'party'),
    [recipients],
  );
  const primaryPartyRecipient = partyRecipients[0] ?? null;

  const znsEnabled = Boolean(effectiveSettings?.znsEnabled ?? effectiveRecipients?.znsEnabled ?? false);
  const monthlyZnsSummary = effectiveList?.monthlyZnsSummary ?? null;
  const isManager =
    Boolean(effectiveList && typeof effectiveList.isManager === 'boolean' ? effectiveList.isManager : canManageProject) &&
    canManageProject;
  const canSend = isManager && !isArchived && linkState === 'live';

  useEffect(() => {
    if (!composeRequest) return;
    if (!canSend) {
      onComposeRequestHandled?.();
      return;
    }
    setComposeState({
      open: true,
      mode: 'create',
      initialChannel: composeRequest.initialChannel ?? 'email',
      fixedTarget: {
        targetKind: composeRequest.targetKind,
        targetId: composeRequest.targetId,
        title: composeRequest.itemTitle,
      },
      pendingNotification: null,
    });
    onComposeRequestHandled?.();
  }, [composeRequest, canSend, onComposeRequestHandled]);

  const pendingReminders = useMemo(
    () => items.filter((item) => item.status === 'pending_approval'),
    [items],
  );
  const deliveryHistory = useMemo(
    () => items.filter((item) => item.status !== 'pending_approval'),
    [items],
  );

  const targetOptions = useMemo<PortalNotificationTargetOption[]>(() => {
    const out: PortalNotificationTargetOption[] = [];
    for (const upd of publishedUpdates) {
      out.push({ targetKind: 'portal_update', targetId: upd.id, title: upd.title });
    }
    for (const pt of portalTasks) {
      const title = pt.clientTitle?.trim() || pt.taskTitle?.trim() || '';
      if (!title) continue;
      out.push({ targetKind: 'deliverable_approval', targetId: pt.id, title });
    }
    return out;
  }, [publishedUpdates, portalTasks]);

  const invalidateAll = (ctx: ReturnType<typeof capturePortalNotificationContext> | undefined) => {
    invalidateProjectPortalQueries(
      queryClient,
      [
        orpc.projects.portal.notifications.list.key(),
        orpc.projects.portal.notifications.recipients.key(),
        orpc.projects.portal.messagingSettings.get.key(),
      ],
      ctx,
    );
  };

  const approveSendMutation = useMutation(
    orpc.projects.portal.notifications.approveSend.mutationOptions({
      onMutate: (vars) => {
        setLastMutationError(null);
        busyIdsRef.current.add(vars.notificationId);
        setBusyIds((prev) => new Set(prev).add(vars.notificationId));
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (res, vars, ctx) => {
        actionKeysRef.current.delete(`approve:${vars.notificationId}:${vars.channel ?? 'default'}`);
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setExtraPendingItems([]);
        setExtraPendingCursor(undefined);
        setExtraHistoryItems([]);
        setExtraHistoryCursor(undefined);
        invalidateAll(ctx);
        if (res.suppressed) {
          toast(t('toastSuppressed'), 'error');
        } else if (vars.channel === 'zns' || res.queuedZns) {
          toast(t('toastZnsQueued'), 'success');
        } else if (vars.channel === 'zalo_manual') {
          toast(t('toastManualLogged'), 'success');
        } else {
          toast(t('toastEmailQueued'), 'success');
        }
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setLastMutationError(err);
      },
      onSettled: (_data, _err, vars) => {
        busyIdsRef.current.delete(vars.notificationId);
        if (!mountedRef.current) return;
        setBusyIds((prev) => {
          if (!prev.has(vars.notificationId)) return prev;
          const next = new Set(prev);
          next.delete(vars.notificationId);
          return next;
        });
      },
    }),
  );

  const dismissMutation = useMutation(
    orpc.projects.portal.notifications.dismiss.mutationOptions({
      onMutate: (vars) => {
        setLastMutationError(null);
        busyIdsRef.current.add(vars.notificationId);
        setBusyIds((prev) => new Set(prev).add(vars.notificationId));
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (_res, vars, ctx) => {
        actionKeysRef.current.delete(`dismiss:${vars.notificationId}`);
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setExtraPendingItems([]);
        setExtraPendingCursor(undefined);
        setExtraHistoryItems([]);
        setExtraHistoryCursor(undefined);
        invalidateAll(ctx);
        toast(t('toastDismissed'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setLastMutationError(err);
      },
      onSettled: (_data, _err, vars) => {
        busyIdsRef.current.delete(vars.notificationId);
        if (!mountedRef.current) return;
        setBusyIds((prev) => {
          if (!prev.has(vars.notificationId)) return prev;
          const next = new Set(prev);
          next.delete(vars.notificationId);
          return next;
        });
      },
    }),
  );

  const formatTimestamp = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return f.dateTime(iso);
  };

  const spendPct = monthlyZnsSummary
    ? computeZnsSpendPercent(monthlyZnsSummary.usedVnd, monthlyZnsSummary.capVnd)
    : 0;
  const resolvedProjectName = projectName?.trim() || portalLabel;

  return (
    <TooltipProvider>
      <Card data-testid="portal-notifications-panel">
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-sm">{t('panelTitle')}</CardTitle>
                {pendingReminders.length > 0 && (
                  <Badge variant="warning" className="tabular-nums" data-testid="portal-pending-reminders-count">
                    {t('pendingCountBadge', { count: pendingReminders.length })}
                  </Badge>
                )}
              </div>
              <CardDescription className="text-xs">{t('panelSubtitle')}</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canSend && (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11"
                  data-testid="portal-notify-compose-open-btn"
                  disabled={targetOptions.length === 0}
                  onClick={() =>
                    setComposeState({
                      open: true,
                      mode: 'create',
                      initialChannel: 'email',
                      fixedTarget: null,
                      pendingNotification: null,
                    })
                  }
                >
                  <ProjectIcon name="plus" className="mr-1.5 size-4" />
                  {t('composeBtn')}
                </Button>
              )}
              {(Boolean(effectiveSettings?.canManage) || isOrgAdmin || canManageProject) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  data-testid="portal-zns-settings-open-btn"
                  onClick={() => setSettingsOpen(true)}
                >
                  <ProjectIcon name="wrench" className="mr-1.5 size-4" />
                  {t('settingsBtn')}
                </Button>
              )}
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4">
          {Boolean(lastMutationError) && <ErrorText>{errorMessage(lastMutationError)}</ErrorText>}

          {monthlyZnsSummary !== null && (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/25 p-3"
              data-testid="portal-zns-spend-strip"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {t('spendStripTitle', { month: monthlyZnsSummary.monthKey })}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {t('spendStripAmounts', {
                    used: f.money(monthlyZnsSummary.usedVnd, 'VND'),
                    cap: f.money(monthlyZnsSummary.capVnd, 'VND'),
                  })}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={t('spendStripAria', { pct: spendPct })}
                aria-valuenow={spendPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                data-testid="portal-zns-spend-bar"
              >
                <div
                  className={`h-full rounded-full transition-all ${
                    spendPct >= 95 ? 'bg-destructive' : spendPct >= 80 ? 'bg-warning' : 'bg-primary'
                  }`}
                  style={{ width: `${spendPct}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
                <span>
                  {t('spendStripRemaining', {
                    remaining: f.money(monthlyZnsSummary.remainingVnd, 'VND'),
                  })}
                </span>
                <span>{t('spendStripSentCount', { count: monthlyZnsSummary.sentCount })}</span>
                <span>{t('spendStripQueuedCount', { count: monthlyZnsSummary.queuedCount })}</span>
              </div>
            </div>
          )}

          {initialListData === undefined && listQuery.isPending ? (
            <ListSkeleton rows={2} />
          ) : initialListData === undefined && listQuery.isError ? (
            <div data-testid="portal-notifications-load-error">
              <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
            </div>
          ) : (
            <>
              <section className="space-y-2.5" aria-labelledby={`${idPrefix}-pending-heading`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 id={`${idPrefix}-pending-heading`} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('pendingSectionTitle')}
                  </h3>
                </div>

                {pendingReminders.length === 0 ? (
                  <p
                    className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground"
                    data-testid="portal-pending-reminders-empty"
                  >
                    {t('pendingEmpty')}
                  </p>
                ) : (
                  <div className="space-y-2.5" data-testid="portal-pending-reminders-list">
                    {pendingReminders.map((item) => {
                      const isRowBusy = busyIds.has(item.id);
                      const partyRecipient = item.partyId
                        ? (partyRecipients.find((r) => r.partyId === item.partyId) ?? null)
                        : primaryPartyRecipient;
                      const templateId = templateIdForPortalTargetKind(effectiveSettings, item.targetKind);
                      const znsReadiness = resolvePortalZnsReadiness({
                        znsEnabled,
                        canManageSettings: Boolean(effectiveSettings?.canManage),
                        templateId,
                        recipient: partyRecipient,
                      });
                      const znsDisabledReasonText =
                        !znsReadiness.ready && znsReadiness.reason
                          ? t(`znsDisabledReasons.${znsReadiness.reason}`)
                          : null;
                      const znsReasonId = `${idPrefix}-zns-reason-${item.id}`;

                      return (
                        <div
                          key={item.id}
                          data-testid={`portal-pending-reminder-card-${item.id}`}
                          className="space-y-2.5 rounded-lg border border-border bg-card p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="warning">{t(`statuses.${item.status}`)}</Badge>
                                <Badge variant="outline">{t(`targetKinds.${item.targetKind}`)}</Badge>
                                <Badge variant="secondary">{t(`sources.${item.source}`)}</Badge>
                              </div>
                              {item.subject && (
                                <p className="break-words text-sm font-medium text-foreground">
                                  {item.subject}
                                </p>
                              )}
                              {item.bodyText && (
                                <p className="line-clamp-3 break-words whitespace-pre-line text-xs text-muted-foreground">
                                  {item.bodyText}
                                </p>
                              )}
                              <p className="text-xs text-muted-foreground">
                                {t('recipientAndTimeMeta', {
                                  recipient: item.recipientMasked,
                                  time: formatTimestamp(item.createdAt),
                                })}
                              </p>
                            </div>
                          </div>

                          {canSend && (
                            <div className="flex flex-wrap items-center gap-2 pt-1">
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11"
                                data-testid={`portal-reminder-approve-email-${item.id}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  if (busyIdsRef.current.has(item.id)) return;
                                  if (item.channel !== 'email') {
                                    setComposeState({
                                      open: true,
                                      mode: 'approve',
                                      initialChannel: 'email',
                                      fixedTarget: null,
                                      pendingNotification: item,
                                    });
                                    return;
                                  }
                                  approveSendMutation.mutate({
                                    projectId,
                                    notificationId: item.id,
                                    channel: 'email',
                                    idempotencyKey: getStableActionKey(`approve:${item.id}:email`),
                                  });
                                }}
                              >
                                {t('actions.approveSendEmail')}
                              </Button>

                              {znsReadiness.ready ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11"
                                  data-testid={`portal-reminder-approve-zns-${item.id}`}
                                  disabled={isRowBusy}
                                  onClick={() => {
                                    if (busyIdsRef.current.has(item.id)) return;
                                    approveSendMutation.mutate({
                                      projectId,
                                      notificationId: item.id,
                                      channel: 'zns',
                                      ...(partyRecipient?.partyId ? { partyId: partyRecipient.partyId } : {}),
                                      idempotencyKey: getStableActionKey(`approve:${item.id}:zns`),
                                    });
                                  }}
                                >
                                  {t('actions.approveSendZns')}
                                </Button>
                              ) : (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <span
                                        tabIndex={0}
                                        className="inline-flex"
                                        aria-describedby={znsDisabledReasonText ? znsReasonId : undefined}
                                        data-testid={`portal-reminder-zns-disabled-wrap-${item.id}`}
                                      >
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="min-h-11"
                                          data-testid={`portal-reminder-approve-zns-${item.id}`}
                                          aria-describedby={znsDisabledReasonText ? znsReasonId : undefined}
                                          disabled
                                        >
                                          {t('actions.approveSendZns')}
                                        </Button>
                                      </span>
                                    }
                                  />
                                  {znsDisabledReasonText && (
                                    <TooltipContent data-testid={`portal-reminder-zns-tooltip-${item.id}`}>
                                      {znsDisabledReasonText}
                                    </TooltipContent>
                                  )}
                                </Tooltip>
                              )}
                              {znsDisabledReasonText && (
                                <span id={znsReasonId} className="sr-only">
                                  {znsDisabledReasonText}
                                </span>
                              )}

                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11"
                                data-testid={`portal-reminder-manual-zalo-${item.id}`}
                                disabled={isRowBusy}
                                onClick={() =>
                                  setComposeState({
                                    open: true,
                                    mode: 'approve',
                                    initialChannel: 'zalo_manual',
                                    fixedTarget: null,
                                    pendingNotification: item,
                                  })
                                }
                              >
                                <ProjectIcon name="externalLink" className="mr-1.5 size-4" />
                                {t('actions.copyAndOpenZalo')}
                              </Button>

                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11"
                                data-testid={`portal-reminder-edit-send-${item.id}`}
                                disabled={isRowBusy}
                                onClick={() =>
                                  setComposeState({
                                    open: true,
                                    mode: 'approve',
                                    initialChannel: item.channel === 'zns' && !znsReadiness.ready ? 'email' : item.channel,
                                    fixedTarget: null,
                                    pendingNotification: item,
                                  })
                                }
                              >
                                {t('actions.reviewBeforeSend')}
                              </Button>

                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11 text-muted-foreground"
                                data-testid={`portal-reminder-dismiss-${item.id}`}
                                disabled={isRowBusy}
                                onClick={() => {
                                  if (busyIdsRef.current.has(item.id)) return;
                                  dismissMutation.mutate({
                                    projectId,
                                    notificationId: item.id,
                                    idempotencyKey: getStableActionKey(`dismiss:${item.id}`),
                                  });
                                }}
                              >
                                {t('actions.dismiss')}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {effectivePendingCursor && (
                  <div className="pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      loading={loadingMorePending}
                      data-testid="portal-pending-load-more-btn"
                      onClick={() => void handleLoadMorePending()}
                    >
                      {t('loadMorePendingBtn')}
                    </Button>
                  </div>
                )}
              </section>

              <section className="space-y-2.5" aria-labelledby={`${idPrefix}-history-heading`}>
                <h3 id={`${idPrefix}-history-heading`} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('historySectionTitle')}
                </h3>

                {deliveryHistory.length === 0 ? (
                  <p
                    className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground"
                    data-testid="portal-delivery-history-empty"
                  >
                    {t('historyEmpty')}
                  </p>
                ) : (
                  <ul className="space-y-2" data-testid="portal-delivery-history-list">
                    {deliveryHistory.map((item) => {
                      const errHintKey = portalNotificationErrorHintKey(item.errorCode);
                      return (
                        <li
                          key={item.id}
                          data-testid={`portal-delivery-row-${item.id}`}
                          className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant={portalNotificationStatusBadgeVariant(item.status)}
                                data-testid={`portal-delivery-status-${item.id}`}
                              >
                                {t(`statuses.${item.status}`)}
                              </Badge>
                              <span className="inline-flex items-center gap-1 font-medium text-foreground">
                                <ProjectIcon name={channelIconName(item.channel)} className="size-3.5 text-muted-foreground" />
                                {t(`channels.${item.channel}`)}
                              </span>
                              <Badge variant="outline">{t(`targetKinds.${item.targetKind}`)}</Badge>
                              {item.tainted && (
                                <Badge variant="proposal">{t('compose.aiDraftBadge')}</Badge>
                              )}
                            </div>
                            <p className="text-muted-foreground break-words">
                              <span className="font-mono text-foreground">{item.recipientMasked}</span>
                              {' · '}
                              <span>{formatTimestamp(item.settledAt ?? item.approvedAt ?? item.createdAt)}</span>
                              {item.channel === 'zns' && item.costVnd !== null && (
                                <span className="tabular-nums">
                                  {' · '}
                                  {f.money(item.costVnd, 'VND')}
                                </span>
                              )}
                            </p>
                            {item.errorCode && (
                              <p className="text-destructive break-words" data-testid={`portal-delivery-error-${item.id}`}>
                                {errHintKey
                                  ? t(`errorHints.${errHintKey}`)
                                  : t('errorHints.fallback', { code: item.errorCode })}
                              </p>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {effectiveHistoryCursor && (
                  <div className="pt-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      loading={loadingMoreHistory}
                      data-testid="portal-history-load-more-btn"
                      onClick={() => void handleLoadMoreHistory()}
                    >
                      {t('loadMoreHistoryBtn')}
                    </Button>
                  </div>
                )}
              </section>
            </>
          )}
        </CardContent>
      </Card>

      {composeState.open && (
        <PortalNotificationComposeDialog
          open={composeState.open}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setComposeState((prev) => ({ ...prev, open: false }));
            }
          }}
          mode={composeState.mode}
          projectId={projectId}
          projectName={resolvedProjectName}
          orgName={orgName}
          portalLinkId={portalLinkId}
          portalLabel={portalLabel}
          isOrgAdmin={isOrgAdmin}
          initialChannel={composeState.initialChannel}
          fixedTarget={composeState.fixedTarget}
          targetOptions={targetOptions}
          pendingNotification={composeState.pendingNotification}
          recipients={recipients}
          znsEnabled={znsEnabled}
          settings={effectiveSettings}
          aiDraftSlot={aiDraftSlot}
          onSent={() => {
            setExtraPendingItems([]);
            setExtraPendingCursor(undefined);
            setExtraHistoryItems([]);
            setExtraHistoryCursor(undefined);
          }}
        />
      )}

      {settingsOpen && (
        <PortalZnsSettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          projectId={projectId}
          portalLinkId={portalLinkId}
          settings={effectiveSettings}
          partyRecipients={partyRecipients}
        />
      )}
    </TooltipProvider>
  );
}
