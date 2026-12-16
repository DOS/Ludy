// SPDX-License-Identifier: AGPL-3.0-only
// Stage 22 (S22-1, #8389): Recruiting interview/scorecard/offer follow-up queue & 1-click PDPL reminders.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_RECRUITING_FOLLOWUP_MILESTONES,
  type HrRecruitingFollowUpMilestone,
  type HrRecruitingFollowUpQueueItem,
  type HrRecruitingFollowUpQueueView,
  type HrRecruitingRemindersResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { HrDataTableSkeleton } from './hr/hr-skeletons.tsx';
import { DataTable, Empty, ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'min-h-11';
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const FOLLOWUP_HORIZON_DAYS = 3;

const MILESTONE_BADGE: Record<HrRecruitingFollowUpMilestone, 'secondary' | 'destructive' | 'success'> = {
  interview_upcoming: 'secondary',
  scorecard_overdue: 'destructive',
  offer_ready_to_hire: 'success',
};

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

export function HrRecruitingFollowUpPanel({
  queueOverride,
  errorOverride,
  entities,
  selectedEntityOverride,
  onReviewCandidate,
}: {
  queueOverride?: HrRecruitingFollowUpQueueView | undefined;
  errorOverride?: unknown;
  entities?: readonly Pick<LegalEntity, 'id' | 'name'>[] | undefined;
  selectedEntityOverride?: string | undefined;
  onReviewCandidate?: ((candidateId: string) => void) | undefined;
}) {
  const t = useTranslations('hrRecruiting.followUpQueue');
  const tRecruit = useTranslations('hrRecruiting');
  const f = useFormat();
  const [legalEntityId, setLegalEntityId] = useState(selectedEntityOverride ?? '');
  const [milestoneFilter, setMilestoneFilter] = useState<HrRecruitingFollowUpMilestone | ''>('');
  const [lastDispatch, setLastDispatch] = useState<HrRecruitingRemindersResult | null>(null);

  const activeLegalEntityId = selectedEntityOverride ?? legalEntityId;

  const queueQuery = useQuery({
    ...orpc.hr.recruiting.followUpQueue.queryOptions({
      input: {
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        ...(milestoneFilter ? { milestone: milestoneFilter } : {}),
        horizonDays: FOLLOWUP_HORIZON_DAYS,
      },
    }),
    enabled: queueOverride === undefined && errorOverride === undefined,
    placeholderData: keepPreviousData,
    ...ONCE,
  });

  const data = queueOverride ?? queueQuery.data;
  const queryError = errorOverride ?? queueQuery.error;
  const entityOptions = entities ?? [];

  const sendReminders = useMutation({
    onMutate: () => {
      setLastDispatch(null);
      return { startedOrg: getCurrentOrg() };
    },
    mutationFn: () =>
      client.hr.recruiting.sendFollowUpReminders({
        ...(activeLegalEntityId ? { legalEntityId: activeLegalEntityId } : {}),
        ...(milestoneFilter ? { milestone: milestoneFilter } : {}),
        horizonDays: FOLLOWUP_HORIZON_DAYS,
        dryRun: false,
      }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setLastDispatch(res);
      toast(
        t('dispatchSummary', {
          queued: f.number(res.queuedCount),
          deduplicated: f.number(res.deduplicatedCount),
          skipped: f.number(res.skippedNoChannelCount),
        }),
        'success',
      );
      await queryClient.invalidateQueries({ queryKey: orpc.hr.recruiting.key() });
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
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

  const filterButtonCount = (m: HrRecruitingFollowUpMilestone | ''): number => {
    if (!data) return 0;
    if (m === '') return data.totalPending;
    if (m === 'interview_upcoming') return data.interviewUpcomingCount;
    if (m === 'scorecard_overdue') return data.scorecardOverdueCount;
    return data.offerReadyToHireCount;
  };

  const visibleItems: readonly HrRecruitingFollowUpQueueItem[] = data
    ? milestoneFilter
      ? data.items.filter((item) => item.milestone === milestoneFilter)
      : data.items
    : [];

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-recruiting-followup-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {data && (
              <Badge
                variant={data.adminChannelReady ? 'secondary' : 'outline'}
                data-testid="hr-recruiting-followup-channel-status"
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
              <Label htmlFor="hr-recruiting-followup-entity" className="text-xs text-muted-foreground">
                {t('legalEntityLabel')}
              </Label>
              <NativeSelect
                id="hr-recruiting-followup-entity"
                className={PHONE_SELECT}
                value={activeLegalEntityId}
                onChange={(e) => {
                  const nextEntity = e.target.value;
                  startTransition(() => {
                    setLegalEntityId(nextEntity);
                    setLastDispatch(null);
                  });
                }}
                data-testid="hr-recruiting-followup-entity"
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
            data-testid="hr-recruiting-followup-send-btn"
          >
            {sendReminders.isPending ? t('sendingBtn') : t('sendBtn')}
          </Button>
        </div>
      </div>

      {sendReminders.error && (
        <div role="alert" data-testid="hr-recruiting-followup-send-error">
          <ErrorText>{errorMessage(sendReminders.error)}</ErrorText>
        </div>
      )}

      {lastDispatch && (
        <div data-testid="hr-recruiting-followup-dispatch-notice">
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
        <HrDataTableSkeleton
          columns={6}
          rows={2}
          showFilterBar
          testId="hr-recruiting-followup-skeleton"
        />
      ) : queryError ? (
        <div role="alert" data-testid="hr-recruiting-followup-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        </div>
      ) : !data ? null : (
        <div className="space-y-3">
          <SegmentedControl
            value={milestoneFilter || 'all'}
            onValueChange={(next) =>
              startTransition(() =>
                setMilestoneFilter(next === 'all' ? '' : (next as HrRecruitingFollowUpMilestone)),
              )
            }
            aria-label={t('title')}
            className="flex h-auto max-w-full flex-wrap"
            data-testid="hr-recruiting-followup-filters"
          >
            <SegmentedControlItem
              value="all"
              className="h-auto min-h-7 max-md:min-h-11 whitespace-normal py-1 text-left sm:text-center"
              data-testid="hr-recruiting-followup-filter-all"
            >
              {t('filterAll', { count: f.number(filterButtonCount('')) })}
            </SegmentedControlItem>
            {HR_RECRUITING_FOLLOWUP_MILESTONES.map((m) => (
              <SegmentedControlItem
                key={m}
                value={m}
                className="h-auto min-h-7 max-md:min-h-11 whitespace-normal py-1 text-left sm:text-center"
                data-testid={`hr-recruiting-followup-filter-${m}`}
              >
                {t(`filterMilestone.${m}`, { count: f.number(filterButtonCount(m)) })}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>

          {visibleItems.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <DataTable
              stacked
              head={[
                t('colCandidate'),
                t('colOpeningDept'),
                t('colMilestone'),
                t('colScheduleTiming'),
                t('colChatStatus'),
                '',
              ]}
            >
              {visibleItems.map((item) => (
                <TableRow
                  key={`${item.candidateId}:${item.milestone}`}
                  data-testid="hr-recruiting-followup-row"
                >
                  <TableCell data-label={t('colCandidate')}>
                    <div className="space-y-0.5">
                      <span className="font-medium text-foreground">{item.displayName}</span>
                      <p className="text-xs text-muted-foreground">{item.candidateCode}</p>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colOpeningDept')}>
                    <div className="space-y-0.5">
                      <span>{item.openingTitle ?? '-'}</span>
                      {item.departmentName && (
                        <p className="text-xs text-muted-foreground">{item.departmentName}</p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colMilestone')}>
                    <Badge
                      variant={MILESTONE_BADGE[item.milestone]}
                      data-testid={`hr-recruiting-followup-badge-${item.milestone}`}
                    >
                      {t(`milestones.${item.milestone}`)}
                    </Badge>
                  </TableCell>
                  <TableCell data-label={t('colScheduleTiming')}>
                    <div className="space-y-0.5 tabular-nums">
                      {item.milestone === 'offer_ready_to_hire' ? (
                        <>
                          <span>
                            {item.hasSubmittedPreboarding
                              ? t('readyViaPreboarding')
                              : t('readyViaOffer')}
                          </span>
                          {item.milestoneAt && (
                            <p className="text-xs text-muted-foreground">
                              {f.dateTime(item.milestoneAt)}
                            </p>
                          )}
                        </>
                      ) : (
                        <>
                          <span>
                            {item.interviewStartsAt ? f.dateTime(item.interviewStartsAt) : '-'}
                          </span>
                          <p className="text-xs text-muted-foreground">
                            {item.milestone === 'scorecard_overdue'
                              ? t('hoursOverdue', { hours: f.number(item.hoursDelta) })
                              : t('hoursRemaining', { hours: f.number(item.hoursDelta) })}
                          </p>
                        </>
                      )}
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
                      data-testid="hr-recruiting-followup-optin-badge"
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
                      onClick={() => onReviewCandidate?.(item.candidateId)}
                      data-testid="hr-recruiting-followup-review-btn"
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
