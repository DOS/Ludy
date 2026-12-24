// SPDX-License-Identifier: AGPL-3.0-only
// CRM Deals Renewals tab (?tab=renewals, #12304 Wave E2):
// Lists recurring retainers with KPI strip (active, upcoming 30d, pending Dy proposals, paused),
// status filters, upcoming renewal dates, latest renewal deal / quote / Inbox proposal links,
// and inline Edit / Pause / Resume / Cancel controls. Zero "Hỏi Dy" chat triggers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  RETAINER_LIST_LIMIT_MAX,
  RETAINER_STATUSES,
  subtractRetainerDays,
  vietnamToday,
  type PipelineStage,
  type RetainerStatus,
  type RetainerView,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from './confirm-dialog.tsx';
import {
  RetainerSetupDialog,
  refreshRetainerQueries,
  retainerCycleStatusKey,
  retainerStatusVariant,
} from './retainer-drawer.tsx';
import { DataTable, Empty, ErrorText, LoadError, MoneyText, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export type RetainerDueState = 'due' | 'upcoming' | 'scheduled';

export function retainerDueState(
  nextRenewalDate: string,
  leadDays: number,
  today: string = vietnamToday(),
): RetainerDueState {
  const triggerDate = subtractRetainerDays(nextRenewalDate, leadDays);
  if (triggerDate <= today) return 'due';
  const upcomingCutoff = subtractRetainerDays(nextRenewalDate, Math.max(leadDays, 30));
  if (upcomingCutoff <= today) return 'upcoming';
  return 'scheduled';
}

export function DealRenewalsTab({
  slug,
  canEdit,
  pipelines,
  allStages,
}: {
  slug: string;
  canEdit: boolean;
  pipelines: readonly SalesPipeline[];
  allStages: readonly PipelineStage[];
}) {
  const t = useTranslations('deals.retainers');
  const { sales } = useCoworkerNames();
  const { locale } = useLocaleSetting();
  const [statusFilter, setStatusFilter] = useState<RetainerStatus | ''>('');
  const [editing, setEditing] = useState<RetainerView | null>(null);

  const listQuery = useQuery(
    orpc.crm.retainers.list.queryOptions({
      input: statusFilter ? { status: statusFilter, limit: RETAINER_LIST_LIMIT_MAX } : { limit: RETAINER_LIST_LIMIT_MAX },
    }),
  );

  const pause = useMutation(
    orpc.crm.retainers.pause.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastPaused'));
      },
    }),
  );

  const resume = useMutation(
    orpc.crm.retainers.resume.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastResumed'));
      },
    }),
  );

  const cancel = useMutation(
    orpc.crm.retainers.cancel.mutationOptions({
      onSuccess: () => {
        refreshRetainerQueries();
        toast(t('toastCancelled'));
      },
    }),
  );

  const summary = listQuery.data?.summary ?? {
    activeCount: 0,
    pausedCount: 0,
    upcoming30dCount: 0,
    pendingProposalCount: 0,
  };
  const retainers = listQuery.data?.retainers ?? [];
  const today = vietnamToday();
  const mutationError = pause.error ?? resume.error ?? cancel.error;

  const head = [
    t('columns.retainer'),
    t('columns.customer'),
    t('columns.schedule'),
    t('columns.nextRenewal'),
    t('columns.latestCycle'),
    ...(canEdit ? [t('columns.actions')] : []),
  ];

  return (
    <section className="space-y-4" aria-label={t('tabTitle')} data-testid="deal-renewals-tab">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-foreground">{t('tabTitle')}</h2>
        <p className="text-xs text-muted-foreground">{t('tabHint', { sales })}</p>
      </div>

      <StatStrip className="grid-cols-2 lg:grid-cols-4" data-testid="retainers-kpi-strip">
        <StatCard
          label={t('kpi.active')}
          value={String(summary.activeCount)}
          active={statusFilter === 'active'}
          onClick={() => setStatusFilter((cur) => (cur === 'active' ? '' : 'active'))}
        />
        <StatCard
          label={t('kpi.upcoming30d')}
          value={String(summary.upcoming30dCount)}
          hint={t('kpi.upcomingHint')}
        />
        <StatCard
          label={t('kpi.pendingProposals', { sales })}
          value={String(summary.pendingProposalCount)}
          hint={t('kpi.pendingHint')}
        />
        <StatCard
          label={t('kpi.paused')}
          value={String(summary.pausedCount)}
          active={statusFilter === 'paused'}
          onClick={() => setStatusFilter((cur) => (cur === 'paused' ? '' : 'paused'))}
        />
      </StatStrip>

      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label={t('filterStatusLabel')}
        data-testid="retainers-status-pills"
      >
        <Button
          type="button"
          size="sm"
          variant={statusFilter === '' ? 'default' : 'outline'}
          aria-pressed={statusFilter === ''}
          className={PHONE_TARGET}
          onClick={() => setStatusFilter('')}
          data-testid="retainers-status-all"
        >
          {t('statusAll')}
        </Button>
        {RETAINER_STATUSES.map((status) => {
          const active = statusFilter === status;
          return (
            <Button
              key={status}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className={PHONE_TARGET}
              onClick={() => setStatusFilter(active ? '' : status)}
              data-testid={`retainers-status-${status}`}
            >
              {t(`status.${status}`)}
            </Button>
          );
        })}
      </div>

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {listQuery.isPending && retainers.length === 0 ? (
        <TableSkeleton columns={head.length} />
      ) : listQuery.error && retainers.length === 0 ? (
        <LoadError error={listQuery.error} refetch={listQuery.refetch} isFetching={listQuery.isFetching} />
      ) : retainers.length === 0 ? (
        <Empty
          title={statusFilter ? t('emptyFiltered') : t('emptyTitle')}
          hint={statusFilter ? undefined : t('emptyHint')}
        />
      ) : (
        <DataTable head={head} stacked>
          {retainers.map((retainer) => {
            const due = retainer.status === 'active' ? retainerDueState(retainer.nextRenewalDate, retainer.leadDays, today) : 'scheduled';
            const latest = retainer.latestCycle;
            return (
              <TableRow key={retainer.id} data-testid="retainer-row">
                <TableCell data-label={t('columns.retainer')} className="text-sm">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{retainer.title}</span>
                      <Badge variant={retainerStatusVariant(retainer.status)}>
                        {t(`status.${retainer.status}`)}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      {retainer.sourceDealId ? (
                        <Link
                          to="/$slug/deals/$dealId"
                          params={{ slug, dealId: retainer.sourceDealId }}
                          search={{}}
                          className="inline-flex min-h-11 items-center text-link hover:underline md:min-h-0"
                        >
                          {t('sourceDealLink')}
                        </Link>
                      ) : retainer.sourceOrderNumber ? (
                        <span>{t('sourceOrderLabel', { number: retainer.sourceOrderNumber })}</span>
                      ) : null}
                      {retainer.targetPipelineName && (
                        <span>
                          {retainer.targetPipelineName}
                          {retainer.targetStageName ? ` · ${retainer.targetStageName}` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                </TableCell>

                <TableCell data-label={t('columns.customer')} className="text-sm">
                  <Link
                    to="/$slug/contacts/$contactId"
                    params={{ slug, contactId: retainer.partyId }}
                    className={`inline-flex items-center text-foreground hover:underline ${PHONE_TARGET}`}
                  >
                    {retainer.partyName}
                  </Link>
                </TableCell>

                <TableCell data-label={t('columns.schedule')} className="text-sm">
                  <div className="space-y-0.5">
                    <MoneyText className="font-semibold text-foreground">
                      {formatMoney(retainer.amount, locale, retainer.currency)}
                    </MoneyText>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <Badge variant="outline">{t(`cadence.${retainer.cadence}`)}</Badge>
                      <span>{t('leadDaysShort', { days: String(retainer.leadDays) })}</span>
                    </div>
                  </div>
                </TableCell>

                <TableCell data-label={t('columns.nextRenewal')} className="text-sm tabular-nums">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">
                        {formatDate(retainer.nextRenewalDate, locale)}
                      </span>
                      {due === 'due' && <Badge variant="warning">{t('dueSoonBadge')}</Badge>}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('cycleCountLabel', { count: retainer.cycleCount })}
                    </p>
                  </div>
                </TableCell>

                <TableCell data-label={t('columns.latestCycle')} className="text-sm">
                  {latest ? (
                    <div className="space-y-1 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={latest.proposalStatus === 'pending' ? 'warning' : 'outline'}>
                          {t(`cycle.status.${retainerCycleStatusKey(latest)}`)}
                        </Badge>
                        {latest.quoteNumber && <Badge variant="outline">{latest.quoteNumber}</Badge>}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to="/$slug/deals/$dealId"
                          params={{ slug, dealId: latest.renewalDealId }}
                          search={{}}
                          className="inline-flex min-h-11 items-center text-link hover:underline md:min-h-0"
                          data-testid="retainer-row-renewal-deal"
                        >
                          {latest.renewalDealTitle ?? t('cycle.openDeal')}
                        </Link>
                        {latest.proposalId && (
                          <Link
                            to="/$slug/inbox/$id"
                            params={{ slug, id: latest.proposalId }}
                            className="inline-flex min-h-11 items-center text-link hover:underline md:min-h-0"
                            data-testid="retainer-row-proposal"
                          >
                            {latest.proposalStatus === 'pending'
                              ? t('cycle.reviewProposal', { sales })
                              : t('cycle.openProposal')}
                          </Link>
                        )}
                      </div>
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t('cycle.noneYet')}</span>
                  )}
                </TableCell>

                {canEdit && (
                  <TableCell data-label={t('columns.actions')} className="text-sm">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {retainer.status !== 'cancelled' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => setEditing(retainer)}
                          data-testid="retainer-row-edit"
                        >
                          {t('actions.editShort')}
                        </Button>
                      )}
                      {retainer.status === 'active' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={pause.isPending && pause.variables?.retainerId === retainer.id}
                          onClick={() => pause.mutate({ retainerId: retainer.id, version: retainer.version })}
                          data-testid="retainer-row-pause"
                        >
                          {t('actions.pause')}
                        </Button>
                      )}
                      {retainer.status === 'paused' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={resume.isPending && resume.variables?.retainerId === retainer.id}
                          onClick={() => resume.mutate({ retainerId: retainer.id, version: retainer.version })}
                          data-testid="retainer-row-resume"
                        >
                          {t('actions.resume')}
                        </Button>
                      )}
                      {retainer.status !== 'cancelled' && (
                        <ConfirmDialog
                          title={t('cancelDialog.title')}
                          description={t('cancelDialog.description', { title: retainer.title })}
                          confirm={t('cancelDialog.confirm')}
                          destructive
                          onConfirm={() =>
                            cancel.mutate({ retainerId: retainer.id, version: retainer.version })
                          }
                          render={
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={`text-destructive hover:text-destructive ${PHONE_TARGET}`}
                              data-testid="retainer-row-cancel"
                            />
                          }
                        >
                          {t('actions.cancel')}
                        </ConfirmDialog>
                      )}
                    </div>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </DataTable>
      )}

      {editing && (
        <RetainerSetupDialog
          open={Boolean(editing)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setEditing(null);
          }}
          existing={editing}
          sourceKind={editing.sourceKind}
          sourceDealId={editing.sourceDealId ?? undefined}
          sourceOrderId={editing.sourceOrderId ?? undefined}
          defaultTitle={editing.title}
          defaultAmount={editing.amount}
          defaultCurrency={editing.currency}
          pipelines={pipelines}
          allStages={allStages}
        />
      )}
    </section>
  );
}
