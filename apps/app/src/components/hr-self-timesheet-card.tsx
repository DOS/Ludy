// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 19 S19-2 (#8006): Employee self-service monthly timesheet sign-off & dispute card on /hr/my.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_TIMESHEET_NOTE_MAX,
  type HrAttendanceCorrectionView,
  type HrSelfTimesheetItem,
  type HrTimesheetConfirmationStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
export const SELF_TIMESHEET_REFRESH_OPTIONS = {
  staleTime: 15_000,
  refetchOnWindowFocus: true,
  refetchOnReconnect: true,
  refetchInterval: 30_000,
} as const;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readDeepLinkedTimesheetPeriodId(): string | null {
  if (typeof window === 'undefined') return null;
  const val = new URLSearchParams(window.location.search).get('timesheetPeriodId')?.trim();
  return val && UUID_RE.test(val) ? val : null;
}

export function reconcileSelfTimesheetSelection(args: {
  items: readonly HrSelfTimesheetItem[];
  deepLinkedPeriodId: string | null;
  deepLinkedApplied: string | null;
  currentSelectedPeriodId: string;
}): { nextSelectedPeriodId: string; nextDeepLinkedApplied: string | null } {
  const { items, deepLinkedPeriodId, deepLinkedApplied, currentSelectedPeriodId } = args;
  if (items.length === 0) {
    return { nextSelectedPeriodId: currentSelectedPeriodId, nextDeepLinkedApplied: deepLinkedApplied };
  }
  if (
    deepLinkedPeriodId &&
    deepLinkedApplied !== deepLinkedPeriodId &&
    items.some((i) => i.period.id === deepLinkedPeriodId)
  ) {
    return { nextSelectedPeriodId: deepLinkedPeriodId, nextDeepLinkedApplied: deepLinkedPeriodId };
  }
  if (!currentSelectedPeriodId || !items.some((i) => i.period.id === currentSelectedPeriodId)) {
    return { nextSelectedPeriodId: items[0]!.period.id, nextDeepLinkedApplied: deepLinkedApplied };
  }
  return { nextSelectedPeriodId: currentSelectedPeriodId, nextDeepLinkedApplied: deepLinkedApplied };
}

export function selfTimesheetStatusVariant(
  status: HrTimesheetConfirmationStatus,
): 'success' | 'destructive' | 'brand' | 'warning' {
  if (status === 'confirmed') return 'success';
  if (status === 'disputed') return 'destructive';
  if (status === 'resolved') return 'brand';
  return 'warning';
}

export function HrSelfTimesheetCard({
  enabled = true,
  initialPeriodId,
  onCreateCorrection,
}: {
  enabled?: boolean | undefined;
  initialPeriodId?: string | null | undefined;
  onCreateCorrection?: ((month: string) => void) | undefined;
}) {
  const t = useTranslations('hrMy.timesheet');
  const tc = useTranslations('hrMy.attendance.corrections');
  const f = useFormat();

  const rawInitialPeriodId =
    initialPeriodId !== undefined ? initialPeriodId : readDeepLinkedTimesheetPeriodId();
  const deepLinkedPeriodId =
    rawInitialPeriodId && UUID_RE.test(rawInitialPeriodId.trim()) ? rawInitialPeriodId.trim() : null;

  const deepLinkedAppliedRef = useRef<string | null>(null);
  const [selectedPeriodId, setSelectedPeriodId] = useState<string>(deepLinkedPeriodId ?? '');
  const [disputing, setDisputing] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [selectedCorrectionId, setSelectedCorrectionId] = useState('');

  const listQ = useQuery({
    ...orpc.hr.self.timesheet.list.queryOptions({ input: { limit: 12 } }),
    ...SELF_TIMESHEET_REFRESH_OPTIONS,
    gcTime: 0,
    enabled,
  });

  const listedItems: readonly HrSelfTimesheetItem[] = listQ.data?.items ?? [];
  const missingDeepLinkedPeriod =
    Boolean(deepLinkedPeriodId) && !listedItems.some((item) => item.period.id === deepLinkedPeriodId);

  const deepLinkGetQ = useQuery({
    ...orpc.hr.self.timesheet.get.queryOptions({
      input: deepLinkedPeriodId ? { periodId: deepLinkedPeriodId } : { month: '2000-01' },
    }),
    ...SELF_TIMESHEET_REFRESH_OPTIONS,
    gcTime: 0,
    retry: false,
    enabled: enabled && Boolean(deepLinkedPeriodId) && missingDeepLinkedPeriod && !listQ.isPending,
  });

  const correctionsQ = useQuery({
    ...orpc.hr.self.attendance.corrections.list.queryOptions({ input: { scope: 'mine', limit: 20 } }),
    ...ONCE,
    enabled: enabled && disputing,
  });

  const items: readonly HrSelfTimesheetItem[] =
    deepLinkGetQ.data && !listedItems.some((i) => i.period.id === deepLinkGetQ.data.period.id)
      ? [deepLinkGetQ.data, ...listedItems]
      : listedItems;

  useEffect(() => {
    const { nextSelectedPeriodId, nextDeepLinkedApplied } = reconcileSelfTimesheetSelection({
      items,
      deepLinkedPeriodId,
      deepLinkedApplied: deepLinkedAppliedRef.current,
      currentSelectedPeriodId: selectedPeriodId,
    });
    deepLinkedAppliedRef.current = nextDeepLinkedApplied;
    if (nextSelectedPeriodId !== selectedPeriodId) {
      setSelectedPeriodId(nextSelectedPeriodId);
    }
  }, [deepLinkedPeriodId, items, selectedPeriodId]);

  const selected =
    items.find((i) => i.period.id === selectedPeriodId) ??
    items[0] ??
    null;

  const invalidateTimesheet = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.timesheet.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.timesheetPeriod.key() }),
    ]);

  const confirmMut = useMutation({
    mutationFn: (vars: { confirmationId: string; expectedSnapshotAt?: string | undefined }) =>
      client.hr.self.timesheet.confirm({
        confirmationId: vars.confirmationId,
        ...(vars.expectedSnapshotAt !== undefined ? { expectedSnapshotAt: vars.expectedSnapshotAt } : {}),
      }),
    onSuccess: async () => {
      setDisputing(false);
      setDisputeReason('');
      setSelectedCorrectionId('');
      await invalidateTimesheet();
    },
  });

  const disputeMut = useMutation({
    mutationFn: (vars: { confirmationId: string; reason: string; correctionId?: string | null }) =>
      client.hr.self.timesheet.dispute(vars),
    onSuccess: async () => {
      setDisputing(false);
      setDisputeReason('');
      setSelectedCorrectionId('');
      await invalidateTimesheet();
    },
  });

  const handleDisputeSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selected || !disputeReason.trim() || disputeMut.isPending) return;
    confirmMut.reset();
    disputeMut.mutate({
      confirmationId: selected.confirmation.id,
      reason: disputeReason.trim(),
      correctionId: selectedCorrectionId || null,
    });
  };

  const myCorrections: readonly HrAttendanceCorrectionView[] = correctionsQ.data?.requests ?? [];
  const canAct =
    selected !== null &&
    selected.period.status === 'published' &&
    (selected.confirmation.status === 'pending' || selected.confirmation.status === 'resolved');

  const isHighlighted = selected !== null && deepLinkedPeriodId === selected.period.id;

  const deadlineDiffHours =
    selected?.period.status === 'published' && selected.period.deadlineAt
      ? Math.ceil((Date.parse(selected.period.deadlineAt) - Date.now()) / 3_600_000)
      : null;

  return (
    <Card
      id="hr-my-timesheet-card"
      className={cn('block space-y-4 p-4', isHighlighted && 'border-primary/60 ring-1 ring-primary/20')}
      data-testid="hr-my-timesheet-card"
      data-deeplink-matched={isHighlighted ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        </div>

        {items.length > 1 && selected && (
          <div className="flex items-center gap-2">
            <Label htmlFor="hr-my-timesheet-period-select" className="text-xs text-muted-foreground">
              {t('periodSelectLabel')}
            </Label>
            <NativeSelect
              id="hr-my-timesheet-period-select"
              value={selected.period.id}
              onChange={(e) => {
                confirmMut.reset();
                disputeMut.reset();
                setSelectedPeriodId(e.target.value);
                setDisputing(false);
                setDisputeReason('');
                setSelectedCorrectionId('');
              }}
              className={PHONE_SELECT_TARGET}
              data-testid="hr-my-timesheet-period-select"
            >
              {items.map((item) => (
                <NativeSelectOption key={item.period.id} value={item.period.id}>
                  {t('periodOption', {
                    month: item.period.month,
                    status: t(`periodStatuses.${item.period.status}`),
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {listQ.isPending ? (
        <TableSkeleton columns={3} rows={2} />
      ) : listQ.error ? (
        <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />
      ) : !selected ? (
        <Empty title={t('empty')} />
      ) : (
        <div className="space-y-4" data-testid="hr-my-timesheet-detail">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold tabular-nums" data-testid="hr-my-timesheet-month">
                {selected.period.month}
              </span>
              <Badge
                variant={selected.period.status === 'locked' ? 'brand' : 'secondary'}
                data-testid="hr-my-timesheet-period-status"
              >
                {t(`periodStatuses.${selected.period.status}`)}
              </Badge>
              <Badge
                variant={selfTimesheetStatusVariant(selected.confirmation.status)}
                data-testid="hr-my-timesheet-status"
              >
                {t(`confirmationStatuses.${selected.confirmation.status}`)}
              </Badge>
              {deadlineDiffHours !== null && (
                <Badge
                  variant={deadlineDiffHours <= 0 ? 'destructive' : 'warning'}
                  className="tabular-nums"
                  data-testid="hr-my-timesheet-deadline-badge"
                >
                  {deadlineDiffHours <= 0
                    ? t('deadlinePassed')
                    : t('deadlineRemaining', { hours: String(deadlineDiffHours) })}
                </Badge>
              )}
            </div>

            {selected.period.deadlineAt && (
              <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-my-timesheet-deadline">
                {t('deadlineValue', { time: f.dateTime(selected.period.deadlineAt) })}
              </p>
            )}
          </div>

          {selected.period.status === 'locked' && (
            <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              {t('lockedHint')}
            </p>
          )}

          <dl
            className="grid grid-cols-2 gap-3 rounded-md border border-border p-3 text-sm sm:grid-cols-3 lg:grid-cols-4"
            data-testid="hr-my-timesheet-metrics"
          >
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.standardDays')}</dt>
              <dd className="font-medium tabular-nums">{t('daysUnit', { value: selected.confirmation.standardDays })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.workedDays')}</dt>
              <dd className="font-semibold tabular-nums" data-testid="hr-my-timesheet-worked-days">
                {t('daysUnit', { value: selected.confirmation.workedDays })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.workedHours')}</dt>
              <dd className="font-medium tabular-nums" data-testid="hr-my-timesheet-worked-hours">
                {t('hoursUnit', { value: selected.confirmation.workedHours })}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.paidLeaveDays')}</dt>
              <dd className="tabular-nums">{t('daysUnit', { value: selected.confirmation.paidLeaveDays })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.unpaidDays')}</dt>
              <dd className="tabular-nums">{t('daysUnit', { value: selected.confirmation.unpaidDays })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.otWeekdayHours')}</dt>
              <dd className="tabular-nums">{t('hoursUnit', { value: selected.confirmation.otWeekdayHours })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.otWeekendHours')}</dt>
              <dd className="tabular-nums">{t('hoursUnit', { value: selected.confirmation.otWeekendHours })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.otHolidayHours')}</dt>
              <dd className="tabular-nums">{t('hoursUnit', { value: selected.confirmation.otHolidayHours })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.nightHours')}</dt>
              <dd className="tabular-nums">{t('hoursUnit', { value: selected.confirmation.nightHours })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.lateCount')}</dt>
              <dd className="tabular-nums">{t('countUnit', { value: f.number(selected.confirmation.lateCount) })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.earlyLeaveCount')}</dt>
              <dd className="tabular-nums">{t('countUnit', { value: f.number(selected.confirmation.earlyLeaveCount) })}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('metrics.missingCheckoutCount')}</dt>
              <dd className="tabular-nums">
                {t('countUnit', { value: f.number(selected.confirmation.missingCheckoutCount) })}
              </dd>
            </div>
          </dl>

          {selected.confirmation.status === 'confirmed' && selected.confirmation.confirmedAt && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-my-timesheet-confirmed-at">
              {t('confirmedAtLabel', { at: f.dateTime(selected.confirmation.confirmedAt) })}
            </p>
          )}
          {selected.confirmation.disputedAt && selected.confirmation.disputeReason && (
            <p className="text-xs text-foreground tabular-nums" data-testid="hr-my-timesheet-disputed-at">
              {t('disputedAtLabel', {
                at: f.dateTime(selected.confirmation.disputedAt),
                reason: selected.confirmation.disputeReason,
              })}
            </p>
          )}
          {selected.confirmation.correctionId && (
            <Badge variant="outline" data-testid="hr-my-timesheet-linked-correction">
              {t('linkedCorrectionLabel', { id: selected.confirmation.correctionId.slice(0, 8) })}
            </Badge>
          )}
          {selected.confirmation.status !== 'disputed' &&
            selected.confirmation.resolvedAt &&
            selected.confirmation.resolutionNote && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-my-timesheet-resolved-at">
              {t('resolvedAtLabel', {
                at: f.dateTime(selected.confirmation.resolvedAt),
                note: selected.confirmation.resolutionNote,
              })}
            </p>
          )}

          {confirmMut.error && <ErrorText>{errorMessage(confirmMut.error)}</ErrorText>}
          {disputeMut.error && <ErrorText>{errorMessage(disputeMut.error)}</ErrorText>}

          {canAct && (
            <div className="space-y-3 border-t border-border pt-3">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  className={PHONE_TARGET}
                  loading={confirmMut.isPending}
                  disabled={confirmMut.isPending || disputeMut.isPending}
                  onClick={() => {
                    disputeMut.reset();
                    confirmMut.mutate({
                      confirmationId: selected.confirmation.id,
                      expectedSnapshotAt: selected.confirmation.snapshotAt,
                    });
                  }}
                  data-testid="hr-my-timesheet-confirm"
                >
                  {t('confirmBtn')}
                </Button>
                {!disputing && (
                  <Button
                    type="button"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => {
                      confirmMut.reset();
                      disputeMut.reset();
                      setDisputing(true);
                    }}
                    data-testid="hr-my-timesheet-dispute-open"
                  >
                    {t('disputeOpenBtn')}
                  </Button>
                )}
              </div>

              {disputing && (
                <form
                  className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
                  onSubmit={handleDisputeSubmit}
                  data-testid="hr-my-timesheet-dispute-form"
                >
                  <div className="space-y-1">
                    <Label htmlFor={`hr-my-timesheet-dispute-reason-${selected.confirmation.id}`}>
                      {t('disputeReasonLabel')}
                    </Label>
                    <Textarea
                      id={`hr-my-timesheet-dispute-reason-${selected.confirmation.id}`}
                      value={disputeReason}
                      onChange={(e) => setDisputeReason(e.target.value)}
                      maxLength={HR_TIMESHEET_NOTE_MAX}
                      placeholder={t('disputeReasonPlaceholder')}
                      className={PHONE_INPUT_TARGET}
                      data-testid="hr-my-timesheet-dispute-reason"
                    />
                  </div>

                  <div className="flex flex-wrap items-end gap-3">
                    <div className="min-w-0 flex-1 space-y-1 sm:min-w-60">
                      <Label htmlFor={`hr-my-timesheet-correction-${selected.confirmation.id}`}>
                        {t('correctionLinkLabel')}
                      </Label>
                      <NativeSelect
                        id={`hr-my-timesheet-correction-${selected.confirmation.id}`}
                        value={selectedCorrectionId}
                        onChange={(e) => setSelectedCorrectionId(e.target.value)}
                        className={`w-full ${PHONE_SELECT_TARGET}`}
                        data-testid="hr-my-timesheet-dispute-correction"
                      >
                        <NativeSelectOption value="">{t('correctionNoneOption')}</NativeSelectOption>
                        {myCorrections.map((req) => (
                          <NativeSelectOption key={req.id} value={req.id}>
                            {`${req.attendanceDate} · ${tc(`kinds.${req.kind}`)} (${tc(`statuses.${req.status}`)})`}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    {onCreateCorrection && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() => onCreateCorrection(selected.period.month)}
                        data-testid="hr-my-timesheet-create-correction"
                      >
                        {t('openCorrectionBtn')}
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      className={PHONE_TARGET}
                      loading={disputeMut.isPending}
                      disabled={disputeReason.trim().length === 0 || disputeMut.isPending}
                      data-testid="hr-my-timesheet-dispute-submit"
                    >
                      {t('disputeSubmitBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setDisputing(false);
                        setDisputeReason('');
                        setSelectedCorrectionId('');
                      }}
                    >
                      {t('disputeCancelBtn')}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
