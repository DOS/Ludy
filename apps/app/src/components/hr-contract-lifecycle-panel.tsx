// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-1, #8478): Contract expiry & Labor Code Art. 20 lifecycle queue
// with 1-click PDPL-safe Zalo OA / Telegram / Slack reminders.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CONTRACT_LIFECYCLE_MILESTONES,
  type HrContractLifecycleMilestone,
  type HrContractLifecycleQueueItem,
  type HrContractLifecycleQueueView,
  type HrContractLifecycleRemindersResult,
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
const CONTRACT_LIFECYCLE_HORIZON_DAYS = 30;

const MILESTONE_BADGE: Record<HrContractLifecycleMilestone, 'destructive' | 'warning' | 'secondary'> = {
  fixed_term_expired: 'destructive',
  fixed_term_expiring: 'warning',
  addendum_pending: 'secondary',
};

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

export function contractLifecycleDaysHint(
  daysDelta: number,
  t: ReturnType<typeof useTranslations<'hrEmployees.contractLifecycle'>>,
  f: ReturnType<typeof useFormat>,
): string {
  if (daysDelta < 0) {
    return t('overdueDays', { days: f.number(Math.abs(daysDelta)) });
  }
  if (daysDelta === 0) {
    return t('dueToday');
  }
  return t('daysRemaining', { days: f.number(daysDelta) });
}

export function HrContractLifecyclePanel({
  queueOverride,
  errorOverride,
  entities,
  selectedEntityOverride,
  onHandleEmployee,
}: {
  queueOverride?: HrContractLifecycleQueueView | undefined;
  errorOverride?: unknown;
  entities?: readonly Pick<LegalEntity, 'id' | 'name'>[] | undefined;
  selectedEntityOverride?: string | undefined;
  onHandleEmployee?: ((employeeId: string, item: HrContractLifecycleQueueItem) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.contractLifecycle');
  const tt = useTranslations('hrEmployees.toast');
  const f = useFormat();
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [milestoneFilter, setMilestoneFilter] = useState<HrContractLifecycleMilestone | ''>('');
  const [lastDispatch, setLastDispatch] = useState<HrContractLifecycleRemindersResult | null>(null);

  const activeLegalEntityId = selectedEntityOverride ?? legalEntityId;

  const queueQuery = useQuery({
    ...orpc.hr.contract.lifecycleQueue.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        horizonDays: CONTRACT_LIFECYCLE_HORIZON_DAYS,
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
      client.hr.contract.sendLifecycleReminders({
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        ...(milestoneFilter ? { milestone: milestoneFilter } : {}),
        horizonDays: CONTRACT_LIFECYCLE_HORIZON_DAYS,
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
      await queryClient.invalidateQueries({ queryKey: orpc.hr.contract.key() });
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

  const filterButtonCount = (m: HrContractLifecycleMilestone | ''): number => {
    if (!data) return 0;
    if (m === '') return data.totalPending;
    if (m === 'fixed_term_expired') return data.fixedTermExpiredCount;
    if (m === 'fixed_term_expiring') return data.fixedTermExpiringCount;
    return data.addendumPendingCount;
  };

  const visibleItems: readonly HrContractLifecycleQueueItem[] = data
    ? milestoneFilter
      ? data.items.filter((item) => item.milestone === milestoneFilter)
      : data.items
    : [];

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-contract-lifecycle-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {data && (
              <Badge
                variant={data.adminChannelReady ? 'secondary' : 'outline'}
                data-testid="hr-contract-lifecycle-channel-status"
              >
                {data.adminChannelReady ? t('adminChannelReady') : t('adminChannelMissing')}
              </Badge>
            )}
            {data && data.mustConvertCount > 0 && (
              <Badge variant="destructive" data-testid="hr-contract-lifecycle-art20-count">
                {t('mustConvertSummary', { count: f.number(data.mustConvertCount) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {entityOptions.length > 1 && (
            <div className="flex items-center gap-2">
              <Label htmlFor="hr-contract-lifecycle-entity" className="text-xs text-muted-foreground">
                {t('legalEntityLabel')}
              </Label>
              <NativeSelect
                id="hr-contract-lifecycle-entity"
                className={PHONE_SELECT}
                value={activeLegalEntityId}
                onChange={(e) => {
                  const nextEntity = e.target.value;
                  startTransition(() => {
                    setLegalEntityId(nextEntity);
                    setLastDispatch(null);
                  });
                }}
                data-testid="hr-contract-lifecycle-entity"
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
            disabled={!data || visibleItems.length === 0 || sendReminders.isPending}
            onClick={() => sendReminders.mutate()}
            data-testid="hr-contract-lifecycle-send-btn"
          >
            {sendReminders.isPending ? t('sendingBtn') : t('sendBtn')}
          </Button>
        </div>
      </div>

      {sendReminders.error && (
        <div role="alert" data-testid="hr-contract-lifecycle-send-error">
          <ErrorText>{errorMessage(sendReminders.error)}</ErrorText>
        </div>
      )}

      {lastDispatch && (
        <div data-testid="hr-contract-lifecycle-dispatch-notice">
          <Notice>
            {t('dispatchSummary', {
              queued: f.number(lastDispatch.queuedCount),
              deduplicated: f.number(lastDispatch.deduplicatedCount),
              skipped: f.number(lastDispatch.skippedNoChannelCount),
            })}
            {lastDispatch.deferredCount > 0 && (
              <>
                {' '}
                {t('dispatchDeferredNotice', { deferred: f.number(lastDispatch.deferredCount) })}
              </>
            )}
          </Notice>
        </div>
      )}

      {queueOverride === undefined && errorOverride === undefined && queueQuery.isPending ? (
        <HrDataTableSkeleton columns={6} rows={3} showFilterBar testId="hr-contract-lifecycle-skeleton" />
      ) : queryError ? (
        <div role="alert" data-testid="hr-contract-lifecycle-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        </div>
      ) : !data ? null : (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2" data-testid="hr-contract-lifecycle-filters">
            <Button
              type="button"
              size="sm"
              variant={milestoneFilter === '' ? 'default' : 'outline'}
              aria-pressed={milestoneFilter === ''}
              className={PHONE_TARGET}
              onClick={() => startTransition(() => setMilestoneFilter(''))}
              data-testid="hr-contract-lifecycle-filter-all"
            >
              {t('filterAll', { count: f.number(filterButtonCount('')) })}
            </Button>
            {HR_CONTRACT_LIFECYCLE_MILESTONES.map((m) => (
              <Button
                key={m}
                type="button"
                size="sm"
                variant={milestoneFilter === m ? 'default' : 'outline'}
                aria-pressed={milestoneFilter === m}
                className={PHONE_TARGET}
                onClick={() => startTransition(() => setMilestoneFilter(m))}
                data-testid={`hr-contract-lifecycle-filter-${m}`}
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
                t('colContractTerm'),
                t('colChatStatus'),
                '',
              ]}
            >
              {visibleItems.map((item) => (
                <TableRow
                  key={`${item.employeeId}:${item.milestone}`}
                  data-testid="hr-contract-lifecycle-row"
                >
                  <TableCell data-label={t('colEmployee')}>
                    <div className="space-y-0.5">
                      <span className="font-medium text-foreground">{item.displayName}</span>
                      <p className="text-xs text-muted-foreground">{item.employeeCode}</p>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colDepartment')}>{item.departmentName ?? '-'}</TableCell>
                  <TableCell data-label={t('colMilestone')}>
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge
                        variant={MILESTONE_BADGE[item.milestone]}
                        data-testid={`hr-contract-lifecycle-badge-${item.milestone}`}
                      >
                        {t(`milestones.${item.milestone}`)}
                      </Badge>
                      {item.mustConvertToIndefinite && (
                        <Badge
                          variant="destructive"
                          data-testid="hr-contract-lifecycle-art20-badge"
                        >
                          {t('art20ConvertBadge')}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colContractTerm')}>
                    <div className="space-y-0.5 tabular-nums">
                      <span>
                        {item.addendumNumber
                          ? item.addendumNumber
                          : item.contractEndOn
                            ? f.date(item.contractEndOn)
                            : '-'}
                      </span>
                      <p className="text-xs text-muted-foreground">
                        {contractLifecycleDaysHint(item.daysDelta, t, f)}
                        {item.consecutiveFixedTermCount > 0
                          ? ` | ${t('fixedTermSeq', { count: f.number(item.consecutiveFixedTermCount) })}`
                          : ''}
                      </p>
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
                      data-testid="hr-contract-lifecycle-optin-badge"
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
                      onClick={() => onHandleEmployee?.(item.employeeId, item)}
                      data-testid="hr-contract-lifecycle-handle-btn"
                    >
                      {t('handleBtn')}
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
