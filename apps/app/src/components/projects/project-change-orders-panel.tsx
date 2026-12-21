// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Scope Change Orders ("Phát sinh") panel (Wave 33B Slice 2, #10493).
// Displays change order KPI strip, status filter, redacted non-manager view (zero money leakage),
// manager lifecycle actions (create, edit, send to portal, internal/eSign decision, explicit apply, cancel),
// and a clean vyDrafterSlot mount point for Wave 33B Slice 3 (@Vy Scope Creep Detector).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { money } from '@ludy/l10n-vn';
import {
  PROJECT_CHANGE_ORDER_STATUSES,
  PROJECT_CHANGE_ORDERS_MAX,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderEsignStatusItem,
  type ProjectChangeOrderItem,
  type ProjectChangeOrderStatus,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCrossAppModuleEnabled } from '../../lib/cross-app-modules.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import {
  formatSignedAmountWithPlus,
  formatSignedDaysDelta,
  formatSignedHoursDelta,
} from './portal-change-orders-card.tsx';
import {
  ProjectChangeOrderApplyDialog,
  ProjectChangeOrderDecisionDialog,
  ProjectChangeOrderFormDialog,
  ProjectChangeOrderSendDialog,
  type ChangeOrderDialogProject,
} from './project-change-order-dialogs.tsx';
import { ProjectChangeOrderVyCard } from './project-change-order-vy-card.tsx';
import {
  ProjectChangeOrderEsignDialog,
  changeOrderEsignPollMs,
  esignStatusBadgeVariant,
  normalizeEsignStatusKey,
} from './project-esign-handoff-dialogs.tsx';
import { ProjectEsignVyBar } from './project-esign-vy-bar.tsx';

export interface ProjectChangeOrdersPanelProps {
  slug?: string | undefined;
  projectId: string;
  project?: ChangeOrderDialogProject | undefined;
  canManage: boolean;
  canViewMoney: boolean;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  currentBudgetAmount?: string | null | undefined;
  currentBudgetHours?: string | null | undefined;
  signEnabledOverride?: boolean | undefined;
  providerDefaultName?: string | null | undefined;
  /** Slot for Wave 33B Slice 3 (@Vy Scope Creep Detector & Change-Order Drafter). */
  vyDrafterSlot?: ReactNode | undefined;
  /** Slot for Wave 34A Slice 3 (@Vy eSign Addendum legal/clause assist). */
  esignVySlot?: ReactNode | undefined;
}

type StatusFilter = 'all' | ProjectChangeOrderStatus;

function changeOrderStatusVariant(
  status: ProjectChangeOrderStatus,
): 'secondary' | 'warning' | 'success' | 'destructive' | 'outline' {
  if (status === 'draft') return 'secondary';
  if (status === 'sent') return 'warning';
  if (status === 'approved' || status === 'applied') return 'success';
  if (status === 'declined') return 'destructive';
  return 'outline';
}

function isPortalLinkMissingOrInactiveError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const domainCode =
    'data' in err &&
    typeof (err as { data?: unknown }).data === 'object' &&
    (err as { data?: unknown }).data !== null &&
    'domainCode' in (err as { data: { domainCode?: unknown } }).data &&
    typeof (err as { data: { domainCode?: unknown } }).data.domainCode === 'string'
      ? (err as { data: { domainCode: string } }).data.domainCode
      : null;
  const code =
    domainCode ??
    ('code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : null);
  return (
    code === 'CHANGE_ORDER_PORTAL_LINK_REQUIRED' ||
    code === 'CHANGE_ORDER_PORTAL_LINK_INACTIVE' ||
    code === 'PORTAL_LINK_NOT_FOUND' ||
    code === 'PORTAL_LINK_EXPIRED' ||
    code === 'PORTAL_LINK_REVOKED'
  );
}

function invalidateProjectChangeOrderQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

export function ProjectChangeOrdersPanel({
  slug,
  projectId,
  project,
  canManage,
  canViewMoney,
  projectCurrency = 'VND',
  currentBudgetAmount = null,
  currentBudgetHours = null,
  signEnabledOverride,
  providerDefaultName,
  vyDrafterSlot,
  esignVySlot,
}: ProjectChangeOrdersPanelProps) {
  const t = useTranslations('projects.changeOrders');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const resolvedSlug = (slug ?? '').trim() || readLiveOrgSlug() || '';
  const effectiveCanManage = canManage && project?.status !== 'archived';
  const dialogProject: ChangeOrderDialogProject = project ?? {
    id: projectId,
    name: '',
    status: 'active',
    visibility: 'org',
    targetOn: null,
  };
  const isPrivateProject = dialogProject.visibility === 'private';
  const detectedSignEnabled = useCrossAppModuleEnabled(
    'sign',
    signEnabledOverride === undefined && effectiveCanManage && !isPrivateProject,
  );
  const signEnabled = signEnabledOverride !== undefined ? signEnabledOverride : detectedSignEnabled;
  const canUseEsign = effectiveCanManage && !isPrivateProject && signEnabled;

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [formOpen, setFormOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<ProjectChangeOrderItem | null>(null);
  const [sendingItem, setSendingItem] = useState<ProjectChangeOrderItem | null>(null);
  const [decidingItem, setDecidingItem] = useState<ProjectChangeOrderItem | null>(null);
  const [applyingItem, setApplyingItem] = useState<ProjectChangeOrderItem | null>(null);
  const [cancellingItem, setCancellingItem] = useState<ProjectChangeOrderItem | null>(null);
  const [esignItem, setEsignItem] = useState<ProjectChangeOrderItem | null>(null);
  const [quickSendingId, setQuickSendingId] = useState<string | null>(null);
  const [syncingEsignId, setSyncingEsignId] = useState<string | null>(null);
  const [appliedBannerCode, setAppliedBannerCode] = useState<string | null>(null);
  const [esignSyncBanner, setEsignSyncBanner] = useState<string | null>(null);
  const quickSendInFlightRef = useRef<Set<string>>(new Set());
  const quickSendKeysRef = useRef<Map<string, string>>(new Map());
  const syncEsignInFlightRef = useRef<Set<string>>(new Set());
  const syncEsignKeysRef = useRef<Map<string, string>>(new Map());

  const quickSendMutation = useMutation(
    orpc.projects.changeOrders.sendToPortal.mutationOptions({}),
  );

  const cancelMutation = useMutation(
    orpc.projects.changeOrders.cancel.mutationOptions({}),
  );

  const syncEsignMutation = useMutation(
    orpc.projects.changeOrders.syncEsign.mutationOptions({}),
  );
  const { reset: resetQuickSend } = quickSendMutation;
  const { reset: resetCancel } = cancelMutation;
  const { reset: resetSyncEsign } = syncEsignMutation;

  useEffect(() => {
    setStatusFilter('all');
    setFormOpen(false);
    setEditingItem(null);
    setSendingItem(null);
    setDecidingItem(null);
    setApplyingItem(null);
    setCancellingItem(null);
    setEsignItem(null);
    setQuickSendingId(null);
    setSyncingEsignId(null);
    setAppliedBannerCode(null);
    setEsignSyncBanner(null);
    quickSendInFlightRef.current.clear();
    quickSendKeysRef.current.clear();
    syncEsignInFlightRef.current.clear();
    syncEsignKeysRef.current.clear();
    resetQuickSend();
    resetCancel();
    resetSyncEsign();
  }, [projectId, resetQuickSend, resetCancel, resetSyncEsign]);

  const listQuery = useQuery({
    ...orpc.projects.changeOrders.list.queryOptions({
      input: { projectId },
    }),
    placeholderData: createOrgScopedKeepPreviousData(
      queryClient,
      resolvedSlug,
      () => readLiveOrgSlug(),
    ),
  });

  const data = listQuery.data;
  const items = data?.items ?? [];
  const totals = data?.totals;
  const currency = data?.currency ?? projectCurrency;
  const moneyVisible = canViewMoney && (data?.moneyVisible ?? false);
  const limitReached = (totals?.totalCount ?? items.length) >= PROJECT_CHANGE_ORDERS_MAX;

  const linkedEsignChangeOrderIds = useMemo(
    () => items.filter((item) => item.esignEnvelopeId !== null).map((item) => item.id),
    [items],
  );

  const esignStatusQuery = useQuery({
    ...orpc.projects.changeOrders.esignStatus.queryOptions({
      input: {
        projectId,
        ...(linkedEsignChangeOrderIds.length > 0 ? { changeOrderIds: linkedEsignChangeOrderIds } : {}),
      },
    }),
    enabled: canUseEsign && linkedEsignChangeOrderIds.length > 0,
    refetchInterval: (query) => changeOrderEsignPollMs(query.state.data?.items),
    retry: false,
  });

  const esignStatusByCoId = useMemo(() => {
    const map = new Map<string, ProjectChangeOrderEsignStatusItem>();
    for (const statusItem of esignStatusQuery.data?.items ?? []) {
      map.set(statusItem.changeOrderId, statusItem);
    }
    return map;
  }, [esignStatusQuery.data?.items]);

  const filteredItems = useMemo(
    () => (statusFilter === 'all' ? items : items.filter((item) => item.status === statusFilter)),
    [items, statusFilter],
  );

  const countByStatus = useMemo(() => {
    const counts: Record<ProjectChangeOrderStatus, number> = {
      draft: 0,
      sent: 0,
      approved: 0,
      declined: 0,
      applied: 0,
      cancelled: 0,
    };
    for (const item of items) {
      counts[item.status] += 1;
    }
    return counts;
  }, [items]);

  const handleSendClick = (item: ProjectChangeOrderItem) => {
    if (!effectiveCanManage || item.status !== 'draft') return;
    if (quickSendInFlightRef.current.has(item.id) || quickSendMutation.isPending) return;
    if (!item.portalLinkId) {
      setSendingItem(item);
      return;
    }
    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    const keyScope = `${item.id}:${item.portalLinkId}`;
    let idempotencyKey = quickSendKeysRef.current.get(keyScope);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      quickSendKeysRef.current.set(keyScope, idempotencyKey);
    }
    quickSendInFlightRef.current.add(item.id);
    setQuickSendingId(item.id);
    quickSendMutation.mutate(
      {
        projectId,
        changeOrderId: item.id,
        portalLinkId: item.portalLinkId,
        idempotencyKey,
      },
      {
        onSuccess: () => {
          quickSendInFlightRef.current.delete(item.id);
          quickSendKeysRef.current.delete(keyScope);
          setQuickSendingId(null);
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          invalidateProjectChangeOrderQueries();
        },
        onError: (err) => {
          quickSendInFlightRef.current.delete(item.id);
          setQuickSendingId(null);
          if (isPortalLinkMissingOrInactiveError(err)) {
            quickSendKeysRef.current.delete(keyScope);
            setSendingItem(item);
          }
        },
      },
    );
  };

  const handleConfirmCancel = () => {
    if (!cancellingItem || !effectiveCanManage || cancelMutation.isPending) return;
    const target = cancellingItem;
    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    cancelMutation.mutate(
      {
        projectId,
        changeOrderId: target.id,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          setCancellingItem(null);
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          invalidateProjectChangeOrderQueries();
        },
      },
    );
  };

  const handleSyncEsign = (item: ProjectChangeOrderItem) => {
    if (!canUseEsign || syncEsignInFlightRef.current.has(item.id) || syncEsignMutation.isPending) return;
    const capturedOrg = captureCurrentOrg();
    const capturedEpoch = getCacheEpoch(queryClient);
    let idempotencyKey = syncEsignKeysRef.current.get(item.id);
    if (!idempotencyKey) {
      idempotencyKey = crypto.randomUUID();
      syncEsignKeysRef.current.set(item.id, idempotencyKey);
    }
    syncEsignInFlightRef.current.add(item.id);
    setSyncingEsignId(item.id);
    setEsignSyncBanner(null);
    syncEsignMutation.mutate(
      {
        projectId,
        changeOrderId: item.id,
        idempotencyKey,
      },
      {
        onSuccess: (res) => {
          syncEsignInFlightRef.current.delete(item.id);
          syncEsignKeysRef.current.delete(item.id);
          setSyncingEsignId(null);
          if (!isSameOrgContext(capturedOrg) || getCacheEpoch(queryClient) !== capturedEpoch) return;
          if (res.synced && res.changeOrder.status === 'approved') {
            setEsignSyncBanner(t('esign.syncSuccessApproved', { code: item.code }));
          } else if (res.synced && res.changeOrder.status === 'declined') {
            setEsignSyncBanner(t('esign.syncSuccessDeclined', { code: item.code }));
          } else {
            setEsignSyncBanner(t('esign.syncNoChange'));
          }
          invalidateProjectChangeOrderQueries();
        },
        onError: () => {
          syncEsignInFlightRef.current.delete(item.id);
          setSyncingEsignId(null);
        },
      },
    );
  };

  const renderMoneySigned = (raw: string | null) => {
    if (raw === null) return null;
    const dec = money(raw);
    if (!dec.isFinite() || dec.isZero()) return `0 ${currency}`;
    return `${formatSignedAmountWithPlus(raw, locale)} ${currency}`;
  };

  return (
    <Card padding="sm" className="space-y-4" data-testid="project-change-orders-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
            {totals && (
              <Badge variant="outline" className="tabular-nums">
                {t('summary.totalCount', { count: totals.totalCount })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
        </div>

        {effectiveCanManage && (
          <Button
            type="button"
            size="sm"
            className="min-h-11 gap-1.5"
            disabled={limitReached}
            onClick={() => {
              setEditingItem(null);
              setFormOpen(true);
            }}
            data-testid="project-change-orders-add-btn"
          >
            <ProjectIcon name="plus" className="size-4" />
            <span>{t('addBtn')}</span>
          </Button>
        )}
      </div>

      {(() => {
        const resolvedVySlot =
          vyDrafterSlot !== undefined
            ? vyDrafterSlot
            : effectiveCanManage
              ? (
                  <ProjectChangeOrderVyCard
                    projectId={projectId}
                    currency={currency}
                    limitReached={limitReached}
                    onDraftSaved={invalidateProjectChangeOrderQueries}
                  />
                )
              : null;
        return resolvedVySlot ? (
          <div data-testid="project-change-orders-vy-slot">{resolvedVySlot}</div>
        ) : null;
      })()}

      {!moneyVisible && data && (
        <p className="text-xs text-muted-foreground" data-testid="project-change-orders-redacted-hint">
          {t('redactedMoneyHint')}
        </p>
      )}

      {limitReached && effectiveCanManage && (
        <Alert className="border-warning/40 bg-warning/10">
          <AlertDescription className="text-xs text-foreground">
            {t('limitReachedHint', { max: PROJECT_CHANGE_ORDERS_MAX })}
          </AlertDescription>
        </Alert>
      )}

      {appliedBannerCode && (
        <Alert className="border-success/40 bg-success/10" data-testid="project-change-orders-applied-banner">
          <AlertDescription className="text-xs font-medium text-foreground">
            {t('applyDialog.successBanner', { code: appliedBannerCode })}
          </AlertDescription>
        </Alert>
      )}

      {esignSyncBanner && (
        <Alert
          className="border-success/40 bg-success/10"
          aria-live="polite"
          data-testid="project-change-orders-esign-sync-banner"
        >
          <AlertDescription className="text-xs font-medium text-foreground">
            {esignSyncBanner}
          </AlertDescription>
        </Alert>
      )}

      {syncEsignMutation.error && <ErrorText>{errorMessage(syncEsignMutation.error)}</ErrorText>}

      {quickSendMutation.error && !isPortalLinkMissingOrInactiveError(quickSendMutation.error) && (
        <ErrorText>{errorMessage(quickSendMutation.error)}</ErrorText>
      )}
      {cancelMutation.error && <ErrorText>{errorMessage(cancelMutation.error)}</ErrorText>}

      {listQuery.error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
          <ErrorText>{t('loadError')}</ErrorText>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            onClick={() => void listQuery.refetch()}
          >
            {t('retryBtn')}
          </Button>
        </div>
      )}

      {listQuery.isPending && !data ? (
        <RowsSkeleton rows={2} />
      ) : data && totals ? (
        <>
          {totals.totalCount > 0 && (
            <dl
              className="grid grid-cols-2 gap-2.5 lg:grid-cols-4"
              data-testid="project-change-orders-kpi-strip"
            >
              {moneyVisible && totals.netApprovedAmountDelta !== null && (
                <div
                  className="rounded-lg border border-border bg-muted/20 p-2.5"
                  data-testid="project-change-orders-kpi-net-approved"
                >
                  <dt className="text-xs text-muted-foreground">{t('summary.netApprovedAmount')}</dt>
                  <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                    {renderMoneySigned(totals.netApprovedAmountDelta)}
                  </dd>
                </div>
              )}
              {moneyVisible && totals.pendingAmountDelta !== null && (
                <div
                  className="rounded-lg border border-border bg-muted/20 p-2.5"
                  data-testid="project-change-orders-kpi-pending"
                >
                  <dt className="text-xs text-muted-foreground">{t('summary.pendingAmount')}</dt>
                  <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                    {renderMoneySigned(totals.pendingAmountDelta)}
                  </dd>
                </div>
              )}
              {moneyVisible && totals.appliedAmountDelta !== null && (
                <div
                  className="rounded-lg border border-border bg-muted/20 p-2.5"
                  data-testid="project-change-orders-kpi-applied"
                >
                  <dt className="text-xs text-muted-foreground">{t('summary.appliedAmount')}</dt>
                  <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                    {renderMoneySigned(totals.appliedAmountDelta)}
                  </dd>
                </div>
              )}
              <div className="rounded-lg border border-border bg-muted/20 p-2.5">
                <dt className="text-xs text-muted-foreground">{t('summary.pendingCount')}</dt>
                <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {totals.sentCount}
                </dd>
              </div>
              {!moneyVisible && (
                <>
                  <div className="rounded-lg border border-border bg-muted/20 p-2.5">
                    <dt className="text-xs text-muted-foreground">{t('summary.approvedCount')}</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                      {totals.approvedCount}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-border bg-muted/20 p-2.5">
                    <dt className="text-xs text-muted-foreground">{t('summary.appliedCount')}</dt>
                    <dd className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                      {totals.appliedCount}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          )}

          {items.length > 0 && (
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('filterStatusLabel')}
              data-testid="project-change-orders-status-filters"
            >
              <Button
                type="button"
                size="sm"
                variant={statusFilter === 'all' ? 'default' : 'outline'}
                className="min-h-11 text-xs"
                aria-pressed={statusFilter === 'all'}
                onClick={() => setStatusFilter('all')}
                data-testid="change-order-filter-all"
              >
                {t('filterAll', { count: items.length })}
              </Button>
              {PROJECT_CHANGE_ORDER_STATUSES.map((st) => {
                const count = countByStatus[st];
                if (count === 0 && statusFilter !== st) return null;
                return (
                  <Button
                    key={st}
                    type="button"
                    size="sm"
                    variant={statusFilter === st ? 'default' : 'outline'}
                    className="min-h-11 text-xs"
                    aria-pressed={statusFilter === st}
                    onClick={() => setStatusFilter(st)}
                    data-testid={`change-order-filter-${st}`}
                  >
                    {t('filterStatusOption', { label: t(`status.${st}`), count })}
                  </Button>
                );
              })}
            </div>
          )}

          {items.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="project-change-orders-empty">
              {t('emptyHint')}
            </p>
          ) : filteredItems.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('emptyFilterHint')}</p>
          ) : (
            <ul className="space-y-2.5" data-testid="project-change-orders-list">
              {filteredItems.map((item) => {
                const showRowMoney = moneyVisible && item.amountDelta !== null;
                const isSendingThis = quickSendingId === item.id && quickSendMutation.isPending;
                const isSyncingThis = syncingEsignId === item.id && syncEsignMutation.isPending;
                const esignStatus = canUseEsign ? esignStatusByCoId.get(item.id) : undefined;
                const activeEnvelopeId = esignStatus?.envelopeId ?? item.esignEnvelopeId;
                const esignStatusKey = esignStatus?.envelopeStatus
                  ? normalizeEsignStatusKey(esignStatus.envelopeStatus)
                  : null;
                const canStartEsign =
                  canUseEsign &&
                  moneyVisible &&
                  item.amountDelta !== null &&
                  (item.status === 'draft' || item.status === 'sent') &&
                  (item.esignEnvelopeId === null || esignStatus?.needsRelink === true);
                const canSyncEsign = canUseEsign && esignStatus?.canSync === true;
                const canOpenEsign = canUseEsign && activeEnvelopeId !== null && resolvedSlug.length > 0;
                const verifyPath =
                  esignStatus?.certificateVerifyPath &&
                  esignStatus.certificateVerifyPath.startsWith('/-/sign/') &&
                  !esignStatus.certificateVerifyPath.includes('..') &&
                  !esignStatus.certificateVerifyPath.includes('//')
                    ? esignStatus.certificateVerifyPath
                    : null;
                const isSealing =
                  esignStatus?.envelopeStatus === 'completed' &&
                  (esignStatus.sealStatus === null || esignStatus.sealStatus === 'pending');
                const canEdit = effectiveCanManage && item.status === 'draft';
                const canSend = effectiveCanManage && item.status === 'draft';
                const canRecordDecision =
                  effectiveCanManage && (item.status === 'draft' || item.status === 'sent');
                const canApply = effectiveCanManage && item.status === 'approved';
                const canCancel =
                  effectiveCanManage && item.status !== 'applied' && item.status !== 'cancelled';

                return (
                  <li
                    key={item.id}
                    className="space-y-2.5 rounded-lg border border-border bg-background p-3"
                    data-testid={`project-change-order-row-${item.id}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="font-mono text-xs">
                            {item.code}
                          </Badge>
                          <span className="text-sm font-medium text-foreground">{item.title}</span>
                        </div>
                        {item.description && (
                          <p className="whitespace-pre-wrap text-xs text-muted-foreground">{item.description}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={changeOrderStatusVariant(item.status)}
                          data-testid={`project-change-order-status-${item.id}`}
                        >
                          {t(`status.${item.status}`)}
                        </Badge>
                        {item.approvedVia && (
                          <Badge variant="outline" className="text-xs">
                            {t(`via.${item.approvedVia}`)}
                          </Badge>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {showRowMoney && (
                        <span
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                          data-testid={`project-change-order-amount-${item.id}`}
                        >
                          <span className="text-muted-foreground">{t('fields.amountDelta')}:</span>
                          <span>{renderMoneySigned(item.amountDelta)}</span>
                        </span>
                      )}
                      {item.hoursDeltaMinutes !== 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                          data-testid={`project-change-order-hours-${item.id}`}
                        >
                          <span className="text-muted-foreground">{t('fields.hoursDelta')}:</span>
                          <span>
                            {t('fields.hoursValue', {
                              value: formatSignedHoursDelta(item.hoursDeltaMinutes, locale),
                            })}
                          </span>
                        </span>
                      )}
                      {item.scheduleDeltaDays !== 0 && (
                        <span
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 font-medium tabular-nums text-foreground"
                          data-testid={`project-change-order-schedule-${item.id}`}
                        >
                          <span className="text-muted-foreground">{t('fields.scheduleDelta')}:</span>
                          <span>
                            {t('fields.daysValue', { value: formatSignedDaysDelta(item.scheduleDeltaDays) })}
                          </span>
                        </span>
                      )}
                      {item.portalLinkId && (
                        <Badge variant="outline" className="text-xs">
                          {t('fields.portalLinked')}
                        </Badge>
                      )}
                      {canUseEsign && esignStatus && esignStatusKey ? (
                        <span
                          className="inline-flex flex-wrap items-center gap-1.5"
                          aria-live="polite"
                          data-testid={`change-order-esign-live-${item.id}`}
                        >
                          <Badge
                            variant={esignStatusBadgeVariant(esignStatusKey)}
                            className="text-xs"
                            data-testid={`change-order-esign-status-${item.id}`}
                          >
                            {t(`esign.status.${esignStatusKey}`)}
                          </Badge>
                          {(esignStatusKey === 'sent' || esignStatusKey === 'in_progress') &&
                            esignStatus.totalSigners > 0 && (
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {t('esign.signedProgress', {
                                  signed: esignStatus.signedCount,
                                  total: esignStatus.totalSigners,
                                })}
                              </span>
                            )}
                          {isSealing && (
                            <span className="text-xs text-muted-foreground">{t('esign.sealingHint')}</span>
                          )}
                          {esignStatus.certificateCode && (
                            <Badge
                              variant="success"
                              className="font-mono text-xs"
                              data-testid={`change-order-esign-cert-${item.id}`}
                            >
                              {t('esign.syncedCertificateLabel', { code: esignStatus.certificateCode })}
                            </Badge>
                          )}
                          {verifyPath && (
                            <a
                              href={verifyPath}
                              target="_blank"
                              rel="noopener noreferrer"
                              referrerPolicy="no-referrer"
                              className="inline-flex min-h-11 items-center text-xs font-medium text-primary underline underline-offset-2"
                              data-testid={`change-order-esign-verify-${item.id}`}
                            >
                              {t('esign.verifyCertificateLink')}
                            </a>
                          )}
                        </span>
                      ) : item.esignEnvelopeId && canUseEsign ? (
                        <Badge variant="outline" className="text-xs">
                          {t('fields.esignLinked')}
                        </Badge>
                      ) : null}
                      {item.appliedMilestoneId && (
                        <Badge variant="success" className="text-xs">
                          {t('fields.milestoneLinked')}
                        </Badge>
                      )}
                    </div>

                    {canUseEsign && esignStatus?.needsRelink && esignStatusKey && (
                      <p className="text-xs text-muted-foreground" data-testid={`change-order-esign-relink-hint-${item.id}`}>
                        {t('esign.needsRelinkHint', { status: t(`esign.status.${esignStatusKey}`) })}
                      </p>
                    )}

                    {(item.decidedByName || item.decidedAt || item.appliedAt || item.decisionNote) && (
                      <div className="space-y-0.5 text-xs text-muted-foreground">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                          {item.decidedByName && (
                            <span>{t('fields.decidedBy', { name: item.decidedByName })}</span>
                          )}
                          {item.decidedAt && (
                            <span>{t('fields.decidedAt', { date: formatDay(item.decidedAt) })}</span>
                          )}
                          {item.appliedAt && (
                            <span>{t('fields.appliedAt', { date: formatDay(item.appliedAt) })}</span>
                          )}
                        </div>
                        {item.decisionNote && (
                          <p className="whitespace-pre-wrap text-foreground">
                            <span className="text-muted-foreground">{t('fields.decisionNoteLabel')}: </span>
                            {item.decisionNote}
                          </p>
                        )}
                      </div>
                    )}

                    {(canEdit ||
                      canSend ||
                      canStartEsign ||
                      canSyncEsign ||
                      canOpenEsign ||
                      canRecordDecision ||
                      canApply ||
                      canCancel) && (
                      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5">
                        {canEdit && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => {
                              setEditingItem(item);
                              setFormOpen(true);
                            }}
                            data-testid={`change-order-edit-${item.id}`}
                          >
                            {t('editBtn')}
                          </Button>
                        )}
                        {canSend && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="min-h-11"
                            loading={isSendingThis}
                            onClick={() => handleSendClick(item)}
                            data-testid={`change-order-send-${item.id}`}
                          >
                            {isSendingThis ? t('sendingBtn') : t('sendToPortalBtn')}
                          </Button>
                        )}
                        {canStartEsign && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => setEsignItem(item)}
                            data-testid={`change-order-esign-send-${item.id}`}
                          >
                            {esignStatus?.needsRelink ? t('esign.resendBtn') : t('esign.sendBtn')}
                          </Button>
                        )}
                        {canSyncEsign && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="min-h-11"
                            loading={isSyncingThis}
                            disabled={isSyncingThis}
                            onClick={() => handleSyncEsign(item)}
                            data-testid={`change-order-esign-sync-${item.id}`}
                          >
                            {isSyncingThis ? t('esign.syncingBtn') : t('esign.syncBtn')}
                          </Button>
                        )}
                        {canOpenEsign && activeEnvelopeId && (
                          <Link
                            to="/$slug/sign/envelopes/$id"
                            params={{ slug: resolvedSlug, id: activeEnvelopeId }}
                            className={buttonVariants({ size: 'sm', variant: 'outline', className: 'min-h-11' })}
                            data-testid={`change-order-esign-open-${item.id}`}
                          >
                            {t('esign.openEnvelopeLink')}
                          </Link>
                        )}
                        {canRecordDecision && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => setDecidingItem(item)}
                            data-testid={`change-order-decide-${item.id}`}
                          >
                            {t('recordDecisionBtn')}
                          </Button>
                        )}
                        {canApply && (
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            className="min-h-11"
                            onClick={() => setApplyingItem(item)}
                            data-testid={`change-order-apply-${item.id}`}
                          >
                            {t('applyBtn')}
                          </Button>
                        )}
                        {canCancel && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 text-destructive hover:text-destructive"
                            onClick={() => setCancellingItem(item)}
                            data-testid={`change-order-cancel-${item.id}`}
                          >
                            {t('cancelBtn')}
                          </Button>
                        )}
                      </div>
                    )}

                    {canUseEsign &&
                      dialogProject.status !== 'archived' &&
                      activeEnvelopeId &&
                      (esignStatusKey === 'sent' || esignStatusKey === 'in_progress') && (
                        <ProjectEsignVyBar
                          mode="unsigned_followup"
                          slug={resolvedSlug}
                          projectId={projectId}
                          changeOrderId={item.id}
                          envelopeId={activeEnvelopeId}
                          testIdPrefix={`co-esign-followup-vy-${item.id}`}
                        />
                      )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      ) : null}

      {effectiveCanManage && (
        <>
          <ProjectChangeOrderFormDialog
            open={formOpen}
            onOpenChange={setFormOpen}
            slug={resolvedSlug}
            projectId={projectId}
            currency={currency}
            editingItem={editingItem}
          />

          <ProjectChangeOrderSendDialog
            open={sendingItem !== null}
            onOpenChange={(open) => {
              if (!open) setSendingItem(null);
            }}
            slug={resolvedSlug}
            projectId={projectId}
            changeOrder={sendingItem}
          />

          <ProjectChangeOrderDecisionDialog
            open={decidingItem !== null}
            onOpenChange={(open) => {
              if (!open) setDecidingItem(null);
            }}
            project={dialogProject}
            changeOrder={decidingItem}
            signEnabledOverride={signEnabledOverride}
          />

          <ProjectChangeOrderApplyDialog
            open={applyingItem !== null}
            onOpenChange={(open) => {
              if (!open) setApplyingItem(null);
            }}
            project={dialogProject}
            currency={currency}
            currentBudgetAmount={currentBudgetAmount}
            currentBudgetHours={currentBudgetHours}
            changeOrder={applyingItem}
            onApplied={(code) => setAppliedBannerCode(code)}
          />

          <ConfirmDialog
            open={cancellingItem !== null}
            onOpenChange={(open) => {
              if (!open) setCancellingItem(null);
            }}
            title={cancellingItem ? t('cancelDialog.title', { code: cancellingItem.code }) : t('cancelBtn')}
            description={t('cancelDialog.desc')}
            confirm={cancelMutation.isPending ? t('cancellingBtn') : t('cancelDialog.confirmBtn')}
            destructive
            onConfirm={handleConfirmCancel}
          />

          {canUseEsign && esignItem && (
            <ProjectChangeOrderEsignDialog
              open={esignItem !== null}
              onOpenChange={(open) => {
                if (!open) setEsignItem(null);
              }}
              slug={resolvedSlug}
              project={dialogProject}
              changeOrder={esignItem}
              projectCurrency={currency}
              currentBudgetAmount={currentBudgetAmount}
              currentBudgetHours={currentBudgetHours}
              providerDefaultName={providerDefaultName}
              vySlot={esignVySlot}
            />
          )}
        </>
      )}
    </Card>
  );
}
