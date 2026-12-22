// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 2 (#11107): Project Subcontractor / Freelancer Work Orders Console Card.
// Displays summary KPIs, paginated work-order list, status badges, copy-once magic-link banner,
// and mounts ProjectWorkOrderFormDialog & ProjectWorkOrderReviewDrawer with optional Slice 3 slots.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
  PROJECT_WORK_ORDER_STATUSES,
  PROJECT_WORK_ORDER_TITLE_MAX,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectStatus,
  type ProjectTaskCard,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderListResult,
  type ProjectWorkOrderStatus,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { workOrderShareUrl } from '../../lib/project-work-orders.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import {
  ProjectWorkOrderFormDialog,
  type ProjectWorkOrderScopeActionContext,
} from './project-work-order-form-dialog.tsx';
import {
  ProjectWorkOrderReviewDrawer,
  WORK_ORDER_STATUS_BADGE_VARIANT,
  type ProjectWorkOrderAuditSlotContext,
} from './project-work-order-review-drawer.tsx';
import {
  WorkOrderVyAuditPanel,
  WorkOrderVyBriefButton,
  formatWorkOrderVyBriefMarkdown,
} from './work-order-vy-audit-panel.tsx';

const WORK_ORDER_PAGE_LIMIT = 20;

export interface ProjectWorkOrdersCardProject {
  id: string;
  name: string;
  status: ProjectStatus;
}

export interface ProjectWorkOrdersCardProps {
  slug?: string | undefined;
  projectId: string;
  project?: ProjectWorkOrdersCardProject | undefined;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  tasks?: readonly ProjectTaskCard[] | undefined;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
  scopeActionSlot?: ((ctx: ProjectWorkOrderScopeActionContext) => ReactNode) | undefined;
  auditPanelSlot?: ((ctx: ProjectWorkOrderAuditSlotContext) => ReactNode) | undefined;
  apPendingCount?: number | undefined;
  initialListData?: ProjectWorkOrderListResult | undefined;
}

export function ProjectWorkOrdersCard({
  slug,
  projectId,
  project,
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  tasks = [],
  budgetLines,
  scopeActionSlot,
  auditPanelSlot,
  apPendingCount,
  initialListData,
}: ProjectWorkOrdersCardProps) {
  const t = useTranslations('projects.workOrders');
  const tAudit = useTranslations('projects.workOrderAudit');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';

  const isArchived = project?.status === 'archived';
  const effectiveCanManage = canManage && !isArchived;

  const [statusFilter, setStatusFilter] = useState<'' | ProjectWorkOrderStatus>('');
  const [formOpen, setFormOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState<ProjectWorkOrderItem | null>(null);
  const [reviewOrderId, setReviewOrderId] = useState<string | null>(null);
  const [rotatingOrder, setRotatingOrder] = useState<ProjectWorkOrderItem | null>(null);
  const [bannerLink, setBannerLink] = useState<{
    title: string;
    magicUrl: string;
    expiresAt: string | null;
  } | null>(null);
  const [extraItems, setExtraItems] = useState<ProjectWorkOrderItem[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);
  const paginationEpochRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    paginationEpochRef.current += 1;
    setFormOpen(false);
    setEditingOrder(null);
    setReviewOrderId(null);
    setRotatingOrder(null);
    setBannerLink(null);
    setExtraItems([]);
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [projectId]);

  const listInput = {
    projectId,
    ...(statusFilter !== '' ? { status: statusFilter } : {}),
    limit: WORK_ORDER_PAGE_LIMIT,
    offset: 0,
  };

  const listQueryOptions = orpc.projects.workOrders.list.queryOptions({ input: listInput });
  const listQuery = useQuery<ProjectWorkOrderListResult>({
    queryKey: listQueryOptions.queryKey,
    queryFn: listQueryOptions.queryFn,
    enabled: initialListData === undefined && canView && projectId !== '',
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () => readLiveOrgSlug()),
  });

  const budgetLinesQuery = useQuery({
    ...orpc.projects.budgetLines.list.queryOptions({
      input: { projectId, includeArchived: true },
    }),
    enabled: canView && projectId !== '' && budgetLines === undefined,
    staleTime: 60_000,
    retry: false,
  });

  const resolvedBudgetLines = useMemo<readonly ProjectBudgetLine[]>(
    () =>
      budgetLines ??
      (Array.isArray(budgetLinesQuery.data?.lines) ? budgetLinesQuery.data.lines : []),
    [budgetLines, budgetLinesQuery.data?.lines],
  );

  const budgetLineById = useMemo(() => {
    const map = new Map<string, ProjectBudgetLine>();
    for (const line of resolvedBudgetLines) map.set(line.id, line);
    return map;
  }, [resolvedBudgetLines]);

  const rotateMutation = useMutation(orpc.projects.workOrders.rotateLink.mutationOptions());

  const data = initialListData ?? listQuery.data;
  const financeEnabled = data?.financeEnabled ?? false;

  const combinedItems = useMemo(() => {
    const firstPage = data?.items ?? [];
    const seen = new Set(firstPage.map((item) => item.id));
    return [...firstPage, ...extraItems.filter((item) => !seen.has(item.id))];
  }, [data?.items, extraItems]);

  const total = data?.total ?? 0;
  const hasMore = combinedItems.length < total;
  const summary = data?.summary;
  const acceptedTotalInProjectCurrency =
    summary?.acceptedTotalByCurrency[projectCurrency] ?? '0';
  const proposalPendingCount = useMemo(
    () =>
      apPendingCount ??
      combinedItems.filter((item) => item.payableStatus === 'proposal_pending').length,
    [apPendingCount, combinedItems],
  );

  if (!canView) {
    return null;
  }

  const resetPagination = () => {
    paginationEpochRef.current += 1;
    setExtraItems([]);
    setLoadingMore(false);
    setLoadMoreError(null);
  };

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    const epoch = paginationEpochRef.current;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const nextPage = await queryClient.fetchQuery(
        orpc.projects.workOrders.list.queryOptions({
          input: {
            projectId,
            ...(statusFilter !== '' ? { status: statusFilter } : {}),
            limit: WORK_ORDER_PAGE_LIMIT,
            offset: combinedItems.length,
          },
        }),
      );
      if (
        !mountedRef.current ||
        paginationEpochRef.current !== epoch ||
        getCacheEpoch(queryClient) !== originEpoch ||
        !isSameOrgContext(originLiveOrg)
      ) {
        return;
      }
      setExtraItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        return [...prev, ...nextPage.items.filter((i) => !seen.has(i.id))];
      });
    } catch (err) {
      if (mountedRef.current && paginationEpochRef.current === epoch) {
        setLoadMoreError(err);
      }
    } finally {
      if (mountedRef.current && paginationEpochRef.current === epoch) {
        setLoadingMore(false);
      }
    }
  };

  const handleQuickRotate = () => {
    if (!rotatingOrder || !effectiveCanManage || rotateMutation.isPending) return;
    const target = rotatingOrder;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    rotateMutation.mutate(
      {
        projectId,
        workOrderId: target.id,
        linkTtlDays: PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
          if (mountedRef.current) {
            setRotatingOrder(null);
            setBannerLink({
              title: res.workOrder.title,
              magicUrl: res.magicUrl,
              expiresAt: res.workOrder.linkExpiresAt,
            });
            resetPagination();
          }
        },
      },
    );
  };

  const fullBannerUrl = bannerLink
    ? workOrderShareUrl(
        typeof window !== 'undefined' ? window.location.origin : '',
        bannerLink.magicUrl,
      )
    : '';

  const effectiveScopeActionSlot:
    | ((ctx: ProjectWorkOrderScopeActionContext) => ReactNode)
    | undefined =
    scopeActionSlot ??
    (effectiveCanManage
      ? (ctx) => (
          <WorkOrderVyBriefButton
            key={editingOrder?.id ?? 'new'}
            projectId={projectId}
            taskId={ctx.taskId || null}
            milestoneId={ctx.milestoneId || null}
            vendorName={ctx.vendorName || null}
            vendorKind={ctx.vendorKind}
            agreedAmount={ctx.agreedAmount || null}
            currency={ctx.currency}
            dueOn={ctx.dueOn || null}
            defaultPrompt={ctx.title}
            disabled={!effectiveCanManage}
            onApplyDraft={(draft) => {
              const mergedMarkdown = formatWorkOrderVyBriefMarkdown(draft, {
                checklist: tAudit('briefChecklistLabel'),
                deliverables: tAudit('briefDeliverablesLabel'),
              });
              ctx.applyBrief(mergedMarkdown, draft.title.slice(0, PROJECT_WORK_ORDER_TITLE_MAX));
            }}
          />
        )
      : undefined);

  const effectiveAuditPanelSlot:
    | ((ctx: ProjectWorkOrderAuditSlotContext) => ReactNode)
    | undefined =
    auditPanelSlot ??
    (effectiveCanManage
      ? (ctx) =>
          ctx.latestSubmission && ctx.workOrder.status !== 'cancelled' ? (
            <WorkOrderVyAuditPanel
              projectId={projectId}
              workOrderId={ctx.workOrder.id}
              submissionId={ctx.latestSubmission.id}
              disabled={!effectiveCanManage}
            />
          ) : null
      : undefined);

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-work-orders-card">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            id={`${idPrefix}-status-filter`}
            aria-label={t('filterStatusLabel')}
            value={statusFilter}
            onChange={(e) => {
              resetPagination();
              setStatusFilter(e.target.value as '' | ProjectWorkOrderStatus);
            }}
            className="w-40 text-xs [&>select]:min-h-11 md:[&>select]:min-h-9"
            data-testid="project-work-orders-status-filter"
          >
            <NativeSelectOption value="">{t('filterAllStatuses')}</NativeSelectOption>
            {PROJECT_WORK_ORDER_STATUSES.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {t(`status.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {effectiveCanManage && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 px-3 text-xs md:min-h-9"
              onClick={() => {
                setEditingOrder(null);
                setFormOpen(true);
              }}
              data-testid="project-work-order-add-btn"
            >
              {t('createBtn')}
            </Button>
          )}
        </div>
      </div>

      {/* Summary KPIs */}
      {summary && (
        <dl className="grid grid-cols-2 gap-2.5 lg:grid-cols-4" data-testid="project-work-orders-kpis">
          <div className="rounded-lg border border-border bg-muted/15 p-2.5">
            <dt className="text-xs text-muted-foreground">{t('kpiActiveLabel')}</dt>
            <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums" data-testid="work-orders-kpi-active">
              {summary.openCount}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/15 p-2.5">
            <dt className="text-xs text-muted-foreground">{t('kpiAwaitingReviewLabel')}</dt>
            <dd
              className={`mt-0.5 text-lg font-semibold tabular-nums ${summary.submittedCount > 0 ? 'text-warning' : 'text-foreground'}`}
              data-testid="work-orders-kpi-submitted"
            >
              {summary.submittedCount}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/15 p-2.5">
            <dt className="text-xs text-muted-foreground">{t('kpiAcceptedTotalLabel')}</dt>
            <dd className="mt-0.5 text-base font-semibold text-foreground tabular-nums" data-testid="work-orders-kpi-accepted-total">
              {formatDecimalMoney(acceptedTotalInProjectCurrency, locale)} {projectCurrency}
            </dd>
            <dd className="text-xs text-muted-foreground">
              {t('kpiAcceptedCountSub', { count: String(summary.acceptedCount) })}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-muted/15 p-2.5">
            <dt className="text-xs text-muted-foreground">{t('kpiApPendingLabel')}</dt>
            <dd className="mt-0.5 text-lg font-semibold text-foreground tabular-nums" data-testid="work-orders-kpi-ap-pending">
              {proposalPendingCount}
            </dd>
            {!financeEnabled && (
              <dd className="text-xs text-muted-foreground">{t('financeOffShort')}</dd>
            )}
          </div>
        </dl>
      )}

      {/* Quick copy-once magic link banner */}
      {bannerLink && (
        <div
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
          data-testid="project-work-orders-magic-link-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-warning">
              {t('magicLinkBannerTitle', { title: bannerLink.title })}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => setBannerLink(null)}
            >
              {t('dismissBtn')}
            </Button>
          </div>
          <p className="text-xs text-foreground">{t('magicLinkOnceWarning')}</p>
          <CopyField
            value={fullBannerUrl}
            copyLabel={t('copyLinkBtn')}
            copiedLabel={t('copiedLinkBtn')}
            inputAriaLabel={t('magicLinkFieldLabel')}
            inputTestId="project-work-orders-banner-link-input"
            inputClassName="min-h-11 text-xs"
            buttonClassName="min-h-11"
          />
        </div>
      )}

      {rotateMutation.error && <ErrorText>{errorMessage(rotateMutation.error)}</ErrorText>}

      {listQuery.error && !data ? (
        <ErrorText>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs" data-testid="project-work-orders-error">
            <span>
              {t('loadError')} {errorMessage(listQuery.error)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => void listQuery.refetch()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      ) : listQuery.isPending && !data ? (
        <RowsSkeleton rows={2} />
      ) : combinedItems.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="project-work-orders-empty">
          {statusFilter === '' ? t('emptyHint') : t('emptyFilterHint')}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="project-work-orders-list">
          {combinedItems.map((order) => {
            const canEdit =
              effectiveCanManage &&
              (order.status === 'draft' ||
                order.status === 'sent' ||
                order.status === 'revision_requested');
            const canRotate =
              effectiveCanManage &&
              order.status !== 'accepted' &&
              order.status !== 'cancelled';

            return (
              <li
                key={order.id}
                className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-muted/15 p-3 sm:flex-row sm:items-start sm:justify-between"
                data-testid={`project-work-order-row-${order.id}`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge
                      variant={WORK_ORDER_STATUS_BADGE_VARIANT[order.status]}
                      data-testid={`work-order-status-badge-${order.id}`}
                    >
                      {t(`status.${order.status}`)}
                    </Badge>
                    <Badge variant="outline">{t(`vendorKinds.${order.vendorKind}`)}</Badge>
                    {order.budgetLineId !== null && (
                      <Badge
                        variant="secondary"
                        className="font-mono"
                        aria-label={
                          budgetLineById.has(order.budgetLineId)
                            ? `${budgetLineById.get(order.budgetLineId)!.code} - ${budgetLineById.get(order.budgetLineId)!.name}`
                            : undefined
                        }
                        data-testid={`work-order-budget-line-badge-${order.id}`}
                      >
                        {budgetLineById.get(order.budgetLineId)?.code ?? t('budgetLineLinkedFallback')}
                      </Badge>
                    )}

                    {order.pitReminderRequired && (
                      <Badge variant="warning" data-testid={`work-order-pit-badge-${order.id}`}>
                        {t('pitBadge')}
                      </Badge>
                    )}

                    {order.payableStatus === 'proposal_pending' && (
                      <Badge variant="proposal" data-testid={`work-order-ap-badge-${order.id}`}>
                        {t('payableStatuses.proposal_pending')}
                      </Badge>
                    )}
                    {order.payableStatus === 'manual_recorded' && (
                      <Badge variant="outline" data-testid={`work-order-ap-badge-${order.id}`}>
                        {t('payableStatuses.manual_recorded')}
                      </Badge>
                    )}

                    {order.status !== 'accepted' && order.status !== 'cancelled' && (
                      <Badge variant={order.hasActiveLink ? 'secondary' : 'outline'}>
                        {order.hasActiveLink ? t('linkActiveBadge') : t('linkInactiveBadge')}
                      </Badge>
                    )}
                  </div>

                  <p className="text-xs font-semibold text-foreground">{order.title}</p>

                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{order.vendorName}</span>
                    <span>·</span>
                    <span className="tabular-nums">
                      {t('agreedInline', {
                        amount: formatDecimalMoney(order.agreedAmount, locale),
                        currency: order.currency,
                      })}
                    </span>
                    {order.latestClaimedAmount !== null && order.status !== 'accepted' && (
                      <>
                        <span>·</span>
                        <span className="font-medium text-warning tabular-nums">
                          {t('claimedInline', {
                            amount: formatDecimalMoney(order.latestClaimedAmount, locale),
                            currency: order.currency,
                          })}
                        </span>
                      </>
                    )}
                    {order.acceptedAmount !== null && (
                      <>
                        <span>·</span>
                        <span className="font-medium text-success tabular-nums">
                          {t('acceptedInline', {
                            amount: formatDecimalMoney(order.acceptedAmount, locale),
                            currency: order.currency,
                          })}
                        </span>
                      </>
                    )}
                    {order.dueOn && (
                      <>
                        <span>·</span>
                        <span className="tabular-nums">
                          {t('dueOnBadge', { date: f.date(`${order.dueOn}T00:00:00Z`) })}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant={order.status === 'submitted' ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 px-3 text-xs md:min-h-8"
                    onClick={() => setReviewOrderId(order.id)}
                    data-testid={`review-work-order-${order.id}`}
                  >
                    {order.status === 'submitted' ? t('reviewActionBtn') : t('viewDetailsBtn')}
                  </Button>

                  {canEdit && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 px-3 text-xs md:min-h-8"
                      onClick={() => {
                        setEditingOrder(order);
                        setFormOpen(true);
                      }}
                      data-testid={`edit-work-order-${order.id}`}
                    >
                      {t('editBtn')}
                    </Button>
                  )}

                  {canRotate && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 px-3 text-xs md:min-h-8"
                      onClick={() => setRotatingOrder(order)}
                      data-testid={`rotate-link-work-order-${order.id}`}
                    >
                      {t('rotateLinkBtn')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {loadMoreError !== null && (
        <ErrorText>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span>{errorMessage(loadMoreError)}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => void handleLoadMore()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      )}

      {hasMore && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 w-full text-xs"
          loading={loadingMore}
          onClick={() => void handleLoadMore()}
          data-testid="project-work-orders-load-more"
        >
          {loadingMore ? t('loadingMore') : t('loadMoreBtn')}
        </Button>
      )}

      <ProjectWorkOrderFormDialog
        open={formOpen}
        onOpenChange={(next) => {
          setFormOpen(next);
          if (!next) setEditingOrder(null);
        }}
        projectId={projectId}
        projectCurrency={projectCurrency}
        financeEnabled={financeEnabled}
        tasks={tasks}
        budgetLines={resolvedBudgetLines}
        editingWorkOrder={editingOrder}
        onSaved={() => resetPagination()}
        scopeActionSlot={effectiveScopeActionSlot}
      />

      <ProjectWorkOrderReviewDrawer
        open={reviewOrderId !== null}
        onOpenChange={(next) => {
          if (!next) setReviewOrderId(null);
        }}
        slug={resolvedSlug !== '' ? resolvedSlug : undefined}
        projectId={projectId}
        workOrderId={reviewOrderId}
        canManage={effectiveCanManage}
        isArchived={isArchived}
        onMutated={resetPagination}
        auditPanelSlot={effectiveAuditPanelSlot}
      />

      {effectiveCanManage && rotatingOrder !== null && (
        <ConfirmDialog
          open={rotatingOrder !== null}
          onOpenChange={(next) => {
            if (!next) setRotatingOrder(null);
          }}
          title={t('rotateLinkConfirmTitle')}
          description={t('rotateLinkConfirmDesc')}
          confirm={t('rotateLinkBtn')}
          disabled={rotateMutation.isPending}
          onConfirm={handleQuickRotate}
        />
      )}
    </Card>
  );
}
