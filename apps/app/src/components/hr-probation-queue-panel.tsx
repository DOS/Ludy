// SPDX-License-Identifier: AGPL-3.0-only
// Stage 21 (S21-1, #8267): Probation 30/60-day milestone due queue & 1-click Zalo OA / Telegram PDPL reminders.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_PROBATION_MILESTONES,
  type HrProbationDueQueueItem,
  type HrProbationDueQueueView,
  type HrProbationMilestone,
  type HrProbationRemindersResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { HrDataTableSkeleton } from './hr/hr-skeletons.tsx';
import { DataTable, Empty, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'min-h-11';
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';

const MILESTONE_BADGE: Record<HrProbationMilestone, 'destructive' | 'warning' | 'secondary'> = {
  due_or_overdue: 'destructive',
  end_7d_warning: 'warning',
  day_30_checkin: 'secondary',
};

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

export function probationDaysHint(
  daysRemaining: number,
  t: ReturnType<typeof useTranslations<'hrEmployees.probationQueue'>>,
  f: ReturnType<typeof useFormat>,
): string {
  if (daysRemaining < 0) {
    return t('overdueDays', { days: f.number(Math.abs(daysRemaining)) });
  }
  if (daysRemaining === 0) {
    return t('dueToday');
  }
  return t('daysRemaining', { days: f.number(daysRemaining) });
}

export function HrProbationQueuePanel({
  queueOverride,
  errorOverride,
  entities,
  selectedEntityOverride,
  onReviewEmployee,
}: {
  queueOverride?: HrProbationDueQueueView | undefined;
  errorOverride?: unknown;
  entities?: readonly Pick<LegalEntity, 'id' | 'name'>[] | undefined;
  selectedEntityOverride?: string | undefined;
  onReviewEmployee?: ((employeeId: string) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.probationQueue');
  const tt = useTranslations('hrEmployees.toast');
  const f = useFormat();
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [milestoneFilter, setMilestoneFilter] = useState<HrProbationMilestone | ''>('');
  const [lastDispatch, setLastDispatch] = useState<HrProbationRemindersResult | null>(null);

  const activeLegalEntityId = selectedEntityOverride ?? legalEntityId;

  const queueQuery = useQuery({
    ...orpc.hr.probation.dueQueue.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        ...(milestoneFilter ? { milestone: milestoneFilter } : {}),
        horizonDays: 14,
      },
    }),
    enabled: queueOverride === undefined && errorOverride === undefined,
    ...ONCE,
  });

  const data = queueOverride ?? queueQuery.data;
  const queryError = errorOverride ?? queueQuery.error;
  const entityOptions = entities ?? [];

  const sendReminders = useMutation({
    onMutate: () => setLastDispatch(null),
    mutationFn: () =>
      client.hr.probation.sendReminders({
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        horizonDays: 14,
        dryRun: false,
      }),
    onSuccess: async (res) => {
      setLastDispatch(res);
      toast(
        t('dispatchSummary', {
          queued: f.number(res.queuedCount),
          deduplicated: f.number(res.deduplicatedCount),
          skipped: f.number(res.skippedNoChannelCount),
        }),
        'success',
      );
      await queryClient.invalidateQueries({ queryKey: orpc.hr.probation.key() });
    },
    onError: (err) => {
      toast(tt('actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  if (
    queueOverride === undefined &&
    queryError &&
    isForbiddenError(queryError) &&
    !activeLegalEntityId &&
    entityOptions.length <= 1
  ) {
    return null;
  }

  const filterButtonCount = (m: HrProbationMilestone | ''): number => {
    if (!data) return 0;
    if (m === '') return data.totalPending;
    if (m === 'due_or_overdue') return data.overdueCount;
    if (m === 'end_7d_warning') return data.endWarningCount;
    return data.day30Count;
  };

  const visibleItems: readonly HrProbationDueQueueItem[] = data
    ? milestoneFilter && queueOverride !== undefined
      ? data.items.filter((item) => item.milestone === milestoneFilter)
      : data.items
    : [];

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-probation-queue-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {data && (
              <Badge
                variant={data.adminChannelReady ? 'secondary' : 'outline'}
                data-testid="hr-probation-queue-channel-status"
              >
                {data.adminChannelReady ? t('adminChannelReady') : t('adminChannelMissing')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {entityOptions.length > 1 && (
            <div className="flex items-center gap-2">
              <Label htmlFor="hr-prob-queue-entity" className="text-xs text-muted-foreground">
                {t('legalEntityLabel')}
              </Label>
              <NativeSelect
                id="hr-prob-queue-entity"
                className={PHONE_SELECT}
                value={activeLegalEntityId}
                onChange={(e) => {
                  const nextEntity = e.target.value;
                  startTransition(() => {
                    setLegalEntityId(nextEntity);
                    setLastDispatch(null);
                  });
                }}
                data-testid="hr-probation-queue-entity"
              >
                <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
                {entityOptions.map((ent) => (
                  <NativeSelectOption key={ent.id} value={ent.id}>
                    {ent.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            size="sm"
            variant="default"
            className={`${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal max-sm:py-2 max-sm:text-left`}
            loading={sendReminders.isPending}
            disabled={!data || data.totalPending === 0 || sendReminders.isPending}
            onClick={() => sendReminders.mutate()}
            data-testid="hr-probation-queue-send-btn"
          >
            {sendReminders.isPending ? t('sendingBtn') : t('sendBtn')}
          </Button>
        </div>
      </div>

      {sendReminders.error && (
        <div role="alert" data-testid="hr-probation-queue-send-error">
          <ErrorText>{errorMessage(sendReminders.error)}</ErrorText>
        </div>
      )}

      {lastDispatch && (
        <div data-testid="hr-probation-queue-dispatch-notice">
          <Notice>
            {t('dispatchSummary', {
              queued: f.number(lastDispatch.queuedCount),
              deduplicated: f.number(lastDispatch.deduplicatedCount),
              skipped: f.number(lastDispatch.skippedNoChannelCount),
            })}
          </Notice>
        </div>
      )}

      {queueOverride === undefined && errorOverride === undefined && queueQuery.isPending ? (
        <HrDataTableSkeleton columns={6} rows={3} showFilterBar testId="hr-probation-queue-skeleton" />
      ) : queryError ? (
        <div role="alert" data-testid="hr-probation-queue-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        </div>
      ) : !data ? null : (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2" data-testid="hr-probation-queue-filters">
            <Button
              type="button"
              size="sm"
              variant={milestoneFilter === '' ? 'default' : 'outline'}
              aria-pressed={milestoneFilter === ''}
              className={PHONE_TARGET}
              onClick={() => startTransition(() => setMilestoneFilter(''))}
              data-testid="hr-probation-filter-all"
            >
              {t('filterAll', { count: f.number(filterButtonCount('')) })}
            </Button>
            {HR_PROBATION_MILESTONES.map((m) => (
              <Button
                key={m}
                type="button"
                size="sm"
                variant={milestoneFilter === m ? 'default' : 'outline'}
                aria-pressed={milestoneFilter === m}
                className={PHONE_TARGET}
                onClick={() => startTransition(() => setMilestoneFilter(m))}
                data-testid={`hr-probation-filter-${m}`}
              >
                {t(`filterMilestone.${m}`, { count: f.number(filterButtonCount(m)) })}
              </Button>
            ))}
          </div>

          {visibleItems.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <DataTable
              stacked
              head={[
                t('colEmployee'),
                t('colDepartment'),
                t('colMilestone'),
                t('colDueDate'),
                t('colChatStatus'),
                '',
              ]}
            >
              {visibleItems.map((item) => (
                <TableRow key={`${item.employeeId}:${item.milestone}`} data-testid="hr-probation-queue-row">
                  <TableCell data-label={t('colEmployee')}>
                    <div className="space-y-0.5">
                      <span className="font-medium text-foreground">{item.displayName}</span>
                      <p className="text-xs text-muted-foreground">{item.employeeCode}</p>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colDepartment')}>{item.departmentName ?? '-'}</TableCell>
                  <TableCell data-label={t('colMilestone')}>
                    <Badge variant={MILESTONE_BADGE[item.milestone]} data-testid={`hr-probation-badge-${item.milestone}`}>
                      {t(`milestones.${item.milestone}`)}
                    </Badge>
                  </TableCell>
                  <TableCell data-label={t('colDueDate')}>
                    <div className="space-y-0.5 tabular-nums">
                      <span>{f.date(item.milestoneDate)}</span>
                      <p className="text-xs text-muted-foreground">{probationDaysHint(item.daysRemaining, t, f)}</p>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colChatStatus')}>
                    <Badge
                      variant={
                        item.hasManagerChatOptIn
                          ? 'success'
                          : data.adminChannelReady
                            ? 'outline'
                            : 'secondary'
                      }
                      data-testid="hr-probation-queue-optin-badge"
                    >
                      {item.hasManagerChatOptIn
                        ? t('chatOptInManager')
                        : data.adminChannelReady
                          ? t('chatFallbackAdmin')
                          : t('chatNoChannel')}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      onClick={() => onReviewEmployee?.(item.employeeId)}
                      data-testid="hr-probation-queue-review-btn"
                    >
                      {t('reviewBtn')}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      )}
    </Card>
  );
}
