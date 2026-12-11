// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 19 S19-2 (#8006): Manager & owner/admin monthly timesheet sign-off panel
// inside /hr/attendance (publish snapshot, resolve disputes, lock/force-lock, reopen).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_TIMESHEET_CONFIRMATION_STATUSES,
  HR_TIMESHEET_NOTE_MAX,
  vietnamMonth,
  type HrTimesheetConfirmationStatus,
  type HrTimesheetConfirmationView,
  type HrTimesheetPeriodPublishResult,
  type HrTimesheetPeriodStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { HrTimesheetAiPanel } from './hr-timesheet-ai-panel.tsx';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const VN_OFFSET_MS = 7 * 3_600_000;
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export function defaultDeadlineVnLocal(nowMs: number = Date.now()): string {
  const targetMs = nowMs + 48 * 3_600_000 + VN_OFFSET_MS;
  return new Date(targetMs).toISOString().slice(0, 16);
}

export function vnLocalDateTimeToIso(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasSeconds = (trimmed.match(/:/g) ?? []).length === 2;
  const parsed = Date.parse(`${trimmed}${hasSeconds ? '' : ':00'}+07:00`);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function timesheetPeriodBadgeVariant(
  status: HrTimesheetPeriodStatus | null | undefined,
): 'brand' | 'success' | 'warning' | 'outline' {
  if (status === 'locked') return 'brand';
  if (status === 'published') return 'success';
  if (status === 'draft') return 'warning';
  return 'outline';
}

export function timesheetConfirmationBadgeVariant(
  status: HrTimesheetConfirmationStatus,
): 'success' | 'destructive' | 'brand' | 'warning' {
  if (status === 'confirmed') return 'success';
  if (status === 'disputed') return 'destructive';
  if (status === 'resolved') return 'brand';
  return 'warning';
}

export function HrTimesheetFreezePanel({
  legalEntityId,
  month: controlledMonth,
  isAdmin,
  onMonthChange,
}: {
  legalEntityId?: string | undefined;
  month?: string | undefined;
  isAdmin: boolean;
  onMonthChange?: ((nextMonth: string) => void) | undefined;
}) {
  const t = useTranslations('hrAttendance.timesheetFreeze');
  const ta = useTranslations('hrAttendance');
  const f = useFormat();

  const [localMonth, setLocalMonth] = useState(() => controlledMonth ?? vietnamMonth(new Date()));
  const month = controlledMonth ?? localMonth;
  const setMonth = (next: string) => {
    setLocalMonth(next);
    onMonthChange?.(next);
  };

  const [statusFilter, setStatusFilter] = useState<'' | HrTimesheetConfirmationStatus>('');
  const [deadlineLocal, setDeadlineLocal] = useState(() => defaultDeadlineVnLocal());
  const [notifyEmployees, setNotifyEmployees] = useState(true);
  const [publishResult, setPublishResult] = useState<HrTimesheetPeriodPublishResult | null>(null);

  const [forceLockOpen, setForceLockOpen] = useState(false);
  const [lockNote, setLockNote] = useState('');

  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');

  const [resolvingRow, setResolvingRow] = useState<HrTimesheetConfirmationView | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [requireReconfirm, setRequireReconfirm] = useState(false);
  const [notifyEmployee, setNotifyEmployee] = useState(true);

  useEffect(() => {
    setPublishResult(null);
    setForceLockOpen(false);
    setLockNote('');
    setReopenOpen(false);
    setReopenReason('');
    setResolvingRow(null);
    setResolutionNote('');
    setRequireReconfirm(false);
  }, [month, legalEntityId]);

  const periodQueryInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    month,
    ...(statusFilter ? { status: statusFilter } : {}),
  };

  const periodQ = useQuery({
    ...orpc.hr.timesheetPeriod.get.queryOptions({ input: periodQueryInput }),
    staleTime: 15_000,
  });

  const invalidateTimesheet = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.timesheetPeriod.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.timesheet.key() }),
    ]);

  const publishMut = useMutation({
    mutationFn: () =>
      client.hr.timesheetPeriod.publish({
        ...(legalEntityId ? { legalEntityId } : {}),
        month,
        deadlineAt: vnLocalDateTimeToIso(deadlineLocal),
        notifyEmployees,
      }),
    onSuccess: async (res) => {
      setPublishResult(res);
      setForceLockOpen(false);
      await invalidateTimesheet();
    },
  });

  const lockMut = useMutation({
    mutationFn: (vars: { periodId: string; forceLock: boolean; lockNote?: string }) =>
      client.hr.timesheetPeriod.lock({
        periodId: vars.periodId,
        forceLock: vars.forceLock,
        ...(vars.lockNote ? { lockNote: vars.lockNote } : {}),
      }),
    onSuccess: async () => {
      setForceLockOpen(false);
      setLockNote('');
      await invalidateTimesheet();
    },
    onError: (err) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'HR_TIMESHEET_LOCK_BLOCKED') {
        setForceLockOpen(true);
      }
    },
  });

  const reopenMut = useMutation({
    mutationFn: (vars: { periodId: string; reopenReason: string }) =>
      client.hr.timesheetPeriod.reopen(vars),
    onSuccess: async () => {
      setReopenOpen(false);
      setReopenReason('');
      await invalidateTimesheet();
    },
  });

  const resolveMut = useMutation({
    mutationFn: (vars: {
      confirmationId: string;
      resolutionNote: string;
      requireReconfirm: boolean;
      notifyEmployee: boolean;
    }) =>
      client.hr.timesheetPeriod.resolveDispute({
        confirmationId: vars.confirmationId,
        resolutionNote: vars.resolutionNote,
        requireReconfirm: vars.requireReconfirm,
        notifyEmployee: isAdmin ? vars.notifyEmployee : false,
      }),
    onSuccess: async () => {
      setResolvingRow(null);
      setResolutionNote('');
      setRequireReconfirm(false);
      await invalidateTimesheet();
    },
  });

  const data = periodQ.data;
  const period = data?.period ?? null;
  const counts = data?.counts ?? { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 };
  const rows = data?.rows ?? [];

  const handleResolveSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!resolvingRow || !resolutionNote.trim() || resolveMut.isPending) return;
    resolveMut.mutate({
      confirmationId: resolvingRow.id,
      resolutionNote: resolutionNote.trim(),
      requireReconfirm,
      notifyEmployee,
    });
  };

  return (
    <div className="space-y-6" data-testid="hr-timesheet-freeze-panel">
      <Card className="block space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge
                variant={timesheetPeriodBadgeVariant(period?.status)}
                data-testid="hr-timesheet-period-status"
              >
                {t(`periodStatuses.${period?.status ?? 'unopened'}`)}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
            {!isAdmin && <p className="text-xs text-muted-foreground">{t('l1ReadOnlyHint')}</p>}
            {period && (
              <div className="flex flex-wrap gap-3 pt-1 text-xs text-muted-foreground tabular-nums">
                {period.publishedAt && <span>{t('publishedAtValue', { time: f.dateTime(period.publishedAt) })}</span>}
                {period.deadlineAt && <span>{t('deadlineValue', { time: f.dateTime(period.deadlineAt) })}</span>}
                {period.lockedAt && <span>{t('lockedAtValue', { time: f.dateTime(period.lockedAt) })}</span>}
              </div>
            )}
            {period?.lockNote && (
              <p className="text-xs text-foreground" data-testid="hr-timesheet-lock-note-display">
                {period.lockNote}
              </p>
            )}
            {period?.reopenReason && (
              <p className="text-xs text-muted-foreground" data-testid="hr-timesheet-reopen-reason-display">
                {period.reopenReason}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="hr-timesheet-month" className="text-xs text-muted-foreground">
                {ta('monthLabel')}
              </Label>
              <Input
                id="hr-timesheet-month"
                type="month"
                value={month}
                onChange={(e) => {
                  setMonth(e.target.value);
                  setPublishResult(null);
                  setForceLockOpen(false);
                  setReopenOpen(false);
                  setResolvingRow(null);
                }}
                className={`w-40 ${PHONE_INPUT_TARGET}`}
                data-testid="hr-timesheet-month"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-timesheet-status-filter" className="text-xs text-muted-foreground">
                {t('statusFilterLabel')}
              </Label>
              <NativeSelect
                id="hr-timesheet-status-filter"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as '' | HrTimesheetConfirmationStatus)}
                className={PHONE_SELECT_TARGET}
                data-testid="hr-timesheet-status-filter"
              >
                <NativeSelectOption value="">{t('confirmationStatuses.all')}</NativeSelectOption>
                {HR_TIMESHEET_CONFIRMATION_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`confirmationStatuses.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="hr-timesheet-counts">
          <StatCard density="compact" label={t('counts.total')} value={f.number(counts.total)} />
          <StatCard density="compact" label={t('counts.confirmed')} value={f.number(counts.confirmed)} />
          <StatCard density="compact" label={t('counts.pending')} value={f.number(counts.pending)} />
          <StatCard density="compact" label={t('counts.disputed')} value={f.number(counts.disputed)} />
          <StatCard density="compact" label={t('counts.resolved')} value={f.number(counts.resolved)} />
        </div>

        {isAdmin && (
          <div className="space-y-3 border-t border-border pt-3" data-testid="hr-timesheet-admin-actions">
            {period?.status !== 'locked' && (
              <div className="flex flex-wrap items-end gap-3">
                <div className="space-y-1">
                  <Label htmlFor="hr-timesheet-deadline" className="text-xs text-muted-foreground">
                    {t('deadlineLabel')}
                  </Label>
                  <Input
                    id="hr-timesheet-deadline"
                    type="datetime-local"
                    value={deadlineLocal}
                    onChange={(e) => setDeadlineLocal(e.target.value)}
                    className={`w-56 ${PHONE_INPUT_TARGET}`}
                    data-testid="hr-timesheet-deadline"
                  />
                </div>
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={notifyEmployees}
                    onCheckedChange={(checked) => setNotifyEmployees(Boolean(checked))}
                    data-testid="hr-timesheet-notify-employees"
                  />
                  <span>{t('notifyEmployeesLabel')}</span>
                </label>
                <Button
                  type="button"
                  className={PHONE_TARGET}
                  loading={publishMut.isPending}
                  onClick={() => publishMut.mutate()}
                  data-testid="hr-timesheet-publish-btn"
                >
                  {period ? t('republishBtn') : t('publishBtn')}
                </Button>
                {period?.status === 'published' && (
                  <Button
                    type="button"
                    variant="outline"
                    className={PHONE_TARGET}
                    loading={lockMut.isPending}
                    onClick={() => lockMut.mutate({ periodId: period.id, forceLock: false })}
                    data-testid="hr-timesheet-lock-btn"
                  >
                    {t('lockBtn')}
                  </Button>
                )}
              </div>
            )}

            {period?.status === 'locked' && (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => setReopenOpen((cur) => !cur)}
                  data-testid="hr-timesheet-reopen-open"
                >
                  {t('reopenBtn')}
                </Button>
              </div>
            )}

            {publishMut.error && <ErrorText>{errorMessage(publishMut.error)}</ErrorText>}
            {publishResult && (
              <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-timesheet-publish-summary">
                {t('publishSummary', {
                  created: f.number(publishResult.snapshotCreatedCount),
                  updated: f.number(publishResult.snapshotUpdatedCount),
                  unchanged: f.number(publishResult.snapshotUnchangedCount),
                  reset: f.number(publishResult.reconfirmedResetCount),
                  queued: f.number(publishResult.queuedChatCount),
                  dedup: f.number(publishResult.deduplicatedChatCount),
                  skipped: f.number(publishResult.skippedNoOptInCount),
                })}
              </p>
            )}

            {lockMut.error && <ErrorText>{errorMessage(lockMut.error)}</ErrorText>}
            {forceLockOpen && period?.status === 'published' && (
              <div
                className="space-y-3 rounded-lg border border-warning/40 bg-warning/10 p-3"
                data-testid="hr-timesheet-force-lock-panel"
              >
                <div>
                  <p className="text-sm font-medium text-foreground">{t('forceLockSectionTitle')}</p>
                  <p className="text-xs text-muted-foreground">{t('forceLockHint')}</p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-timesheet-force-lock-note">{t('forceLockNoteLabel')}</Label>
                  <Input
                    id="hr-timesheet-force-lock-note"
                    value={lockNote}
                    onChange={(e) => setLockNote(e.target.value)}
                    maxLength={HR_TIMESHEET_NOTE_MAX}
                    placeholder={t('forceLockNotePlaceholder')}
                    className={PHONE_INPUT_TARGET}
                    data-testid="hr-timesheet-force-lock-note"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="destructive"
                    className={PHONE_TARGET}
                    loading={lockMut.isPending}
                    disabled={lockNote.trim().length < 3 || lockMut.isPending}
                    onClick={() =>
                      lockMut.mutate({ periodId: period.id, forceLock: true, lockNote: lockNote.trim() })
                    }
                    data-testid="hr-timesheet-force-lock-confirm"
                  >
                    {t('confirmForceLockBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setForceLockOpen(false);
                      setLockNote('');
                    }}
                  >
                    {t('cancelForceLockBtn')}
                  </Button>
                </div>
              </div>
            )}

            {reopenMut.error && <ErrorText>{errorMessage(reopenMut.error)}</ErrorText>}
            {reopenOpen && period?.status === 'locked' && (
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
                data-testid="hr-timesheet-reopen-panel"
              >
                <div className="space-y-1">
                  <Label htmlFor="hr-timesheet-reopen-reason">{t('reopenReasonLabel')}</Label>
                  <Input
                    id="hr-timesheet-reopen-reason"
                    value={reopenReason}
                    onChange={(e) => setReopenReason(e.target.value)}
                    maxLength={HR_TIMESHEET_NOTE_MAX}
                    placeholder={t('reopenReasonPlaceholder')}
                    className={PHONE_INPUT_TARGET}
                    data-testid="hr-timesheet-reopen-reason"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    className={PHONE_TARGET}
                    loading={reopenMut.isPending}
                    disabled={reopenReason.trim().length < 3 || reopenMut.isPending}
                    onClick={() =>
                      reopenMut.mutate({ periodId: period.id, reopenReason: reopenReason.trim() })
                    }
                    data-testid="hr-timesheet-reopen-confirm"
                  >
                    {t('confirmReopenBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setReopenOpen(false);
                      setReopenReason('');
                    }}
                  >
                    {t('cancelReopenBtn')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </Card>

      <HrTimesheetAiPanel legalEntityId={data?.legalEntityId ?? legalEntityId} month={month} />

      {resolvingRow && (
        <Card className="block space-y-3 border-primary/40 p-4" data-testid="hr-timesheet-resolve-panel">
          <div className="space-y-1">
            <h3 className="text-sm font-semibold text-foreground">
              {t('resolveFormTitle', { name: resolvingRow.employeeName })}
            </h3>
            {resolvingRow.disputeReason && (
              <p className="text-xs text-foreground">
                {t('disputeReasonPrefix', { reason: resolvingRow.disputeReason })}
              </p>
            )}
            {resolvingRow.correctionId && (
              <Badge variant="outline" data-testid="hr-timesheet-resolve-correction-link">
                {t('linkedCorrectionBadge', { id: resolvingRow.correctionId.slice(0, 8) })}
              </Badge>
            )}
          </div>

          <form className="space-y-3" onSubmit={handleResolveSubmit}>
            <div className="space-y-1">
              <Label htmlFor="hr-timesheet-resolve-note">{t('resolutionNoteLabel')}</Label>
              <Textarea
                id="hr-timesheet-resolve-note"
                value={resolutionNote}
                onChange={(e) => setResolutionNote(e.target.value)}
                maxLength={HR_TIMESHEET_NOTE_MAX}
                placeholder={t('resolutionNotePlaceholder')}
                className={PHONE_INPUT_TARGET}
                data-testid="hr-timesheet-resolve-note"
              />
            </div>

            <div className="flex flex-wrap gap-4">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={requireReconfirm}
                  onCheckedChange={(checked) => setRequireReconfirm(Boolean(checked))}
                  data-testid="hr-timesheet-resolve-reconfirm"
                />
                <span>{t('requireReconfirmLabel')}</span>
              </label>
              {isAdmin && (
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={notifyEmployee}
                    onCheckedChange={(checked) => setNotifyEmployee(Boolean(checked))}
                    data-testid="hr-timesheet-resolve-notify"
                  />
                  <span>{t('notifyEmployeeLabel')}</span>
                </label>
              )}
            </div>

            {resolveMut.error && <ErrorText>{errorMessage(resolveMut.error)}</ErrorText>}

            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={resolveMut.isPending}
                disabled={resolutionNote.trim().length === 0 || resolveMut.isPending}
                data-testid="hr-timesheet-resolve-submit"
              >
                {t('submitResolveBtn')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => {
                  setResolvingRow(null);
                  setResolutionNote('');
                }}
              >
                {t('cancelResolveBtn')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      <Card className="block space-y-3 p-4">
        {periodQ.isPending ? (
          <TableSkeleton columns={7} rows={4} />
        ) : periodQ.error ? (
          <LoadError error={periodQ.error} refetch={periodQ.refetch} isFetching={periodQ.isFetching} />
        ) : !period ? (
          <Empty title={t('emptyNotPublished', { month })} />
        ) : rows.length === 0 ? (
          <Empty title={t('emptyFiltered')} />
        ) : (
          <DataTable
            stacked
            head={[
              t('colEmployee'),
              t('colDepartment'),
              t('colDays'),
              t('colHours'),
              t('colLeave'),
              t('colOt'),
              t('colFlags'),
              t('colStatus'),
              t('colActions'),
            ]}
          >
            {rows.map((row) => (
              <TableRow key={row.id} data-testid={`hr-timesheet-row-${row.id}`}>
                <TableCell data-label={t('colEmployee')} className="font-medium">
                  {row.employeeName}
                </TableCell>
                <TableCell data-label={t('colDepartment')} className="text-sm text-muted-foreground">
                  {row.departmentName ?? t('unassignedDept')}
                </TableCell>
                <TableCell data-label={t('colDays')} className="tabular-nums">
                  {t('daysValue', { worked: row.workedDays, standard: row.standardDays })}
                </TableCell>
                <TableCell data-label={t('colHours')} className="tabular-nums">
                  {t('hoursValue', { hours: row.workedHours })}
                </TableCell>
                <TableCell data-label={t('colLeave')} className="tabular-nums">
                  {t('leaveValue', { paid: row.paidLeaveDays, unpaid: row.unpaidDays })}
                </TableCell>
                <TableCell data-label={t('colOt')} className="text-xs tabular-nums">
                  {t('otNightValue', {
                    weekday: row.otWeekdayHours,
                    weekend: row.otWeekendHours,
                    holiday: row.otHolidayHours,
                    night: row.nightHours,
                  })}
                </TableCell>
                <TableCell data-label={t('colFlags')} className="text-xs tabular-nums">
                  {t('flagsValue', {
                    late: String(row.lateCount),
                    early: String(row.earlyLeaveCount),
                    missing: String(row.missingCheckoutCount),
                  })}
                </TableCell>
                <TableCell data-label={t('colStatus')}>
                  <div className="space-y-1">
                    <Badge
                      variant={timesheetConfirmationBadgeVariant(row.status)}
                      data-testid={`hr-timesheet-row-status-${row.id}`}
                    >
                      {t(`confirmationStatuses.${row.status}`)}
                    </Badge>
                    {row.disputeReason && (
                      <p className="text-xs text-foreground">
                        {t('disputeReasonPrefix', { reason: row.disputeReason })}
                      </p>
                    )}
                    {row.correctionId && (
                      <Badge variant="outline" data-testid={`hr-timesheet-row-correction-${row.id}`}>
                        {t('linkedCorrectionBadge', { id: row.correctionId.slice(0, 8) })}
                      </Badge>
                    )}
                    {row.status !== 'disputed' && row.resolutionNote && (
                      <p className="text-xs text-muted-foreground">
                        {t('resolutionNotePrefix', { note: row.resolutionNote })}
                      </p>
                    )}
                  </div>
                </TableCell>
                <TableCell data-label={t('colActions')}>
                  {period.status === 'published' && row.status === 'disputed' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setResolvingRow(row);
                        setResolutionNote('');
                        setRequireReconfirm(false);
                      }}
                      data-testid={`hr-timesheet-resolve-open-${row.id}`}
                    >
                      {t('resolveDisputeBtn')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </Card>
    </div>
  );
}
