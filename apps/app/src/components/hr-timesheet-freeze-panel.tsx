// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 19 S19-2 (#8006): Manager & owner/admin monthly timesheet sign-off panel
// inside /hr/attendance (publish snapshot, resolve disputes, lock/force-lock, reopen).
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_TIMESHEET_CONFIRMATION_STATUSES,
  HR_TIMESHEET_NOTE_MAX,
  localMonthInTimeZone,
  resolveOrgTimezone,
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
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { HrTimesheetAiPanel } from './hr-timesheet-ai-panel.tsx';
import { DataTable, Empty, ErrorText, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const DEFAULT_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

function resolveSafeTimeZone(timeZone: string | null | undefined): string {
  const candidate = (timeZone ?? '').trim();
  if (!candidate) return DEFAULT_VN_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

/** Formats an ISO timestamp as `YYYY-MM-DDTHH:mm` in the given IANA timezone (DST-safe, zero hardcoded offset). */
export function isoToLocalDateTimeInTimeZone(
  iso: string | null | undefined,
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const tz = resolveSafeTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(parsed));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const rawHour = get('hour');
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = get('minute');
  if (!year || !month || !day || !hour || !minute) return '';
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

/** Default sign-off deadline (+48h from `nowMs`) formatted as `YYYY-MM-DDTHH:mm` in the given IANA timezone. */
export function defaultDeadlineLocalInTimeZone(
  nowMs: number = Date.now(),
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string {
  return isoToLocalDateTimeInTimeZone(new Date(nowMs + 48 * 3_600_000).toISOString(), timeZone);
}

/**
 * Converts a `YYYY-MM-DDTHH:mm[:ss]` local datetime in an IANA timezone to a UTC ISO string
 * using iterative `Intl.DateTimeFormat` refinement (DST-safe, zero hardcoded UTC offsets).
 */
export function localDateTimeInTimeZoneToIso(
  raw: string,
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string | null {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const desiredUtcWallMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(desiredUtcWallMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const tz = resolveSafeTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const wallMsAt = (epochMs: number): number => {
    const parts = formatter.formatToParts(new Date(epochMs));
    const num = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((p) => p.type === type)?.value ?? '0');
    const h = num('hour');
    return Date.UTC(num('year'), num('month') - 1, num('day'), h === 24 ? 0 : h, num('minute'), num('second'));
  };
  let guessMs = desiredUtcWallMs;
  for (let i = 0; i < 3; i += 1) {
    const observedWallMs = wallMsAt(guessMs);
    const diff = desiredUtcWallMs - observedWallMs;
    if (diff === 0) break;
    guessMs += diff;
  }
  if (!Number.isFinite(guessMs) || wallMsAt(guessMs) !== desiredUtcWallMs) {
    return null;
  }
  return new Date(guessMs).toISOString();
}

export function defaultDeadlineVnLocal(
  nowMs: number = Date.now(),
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string {
  return defaultDeadlineLocalInTimeZone(nowMs, timeZone);
}

export function vnLocalDateTimeToIso(
  raw: string,
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string | null {
  return localDateTimeInTimeZoneToIso(raw, timeZone);
}

export function isoToVnLocalDateTime(
  iso: string | null | undefined,
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string {
  return isoToLocalDateTimeInTimeZone(iso, timeZone);
}

export function resolvePublishDeadlinePayload(args: {
  isExistingPeriod: boolean;
  deadlineDirty: boolean;
  deadlineLocal: string;
  timeZone?: string | undefined;
}): { deadlineAt?: string | null } {
  if (args.isExistingPeriod && !args.deadlineDirty) {
    return {};
  }
  const trimmed = args.deadlineLocal.trim();
  if (!trimmed) {
    return { deadlineAt: null };
  }
  return { deadlineAt: localDateTimeInTimeZoneToIso(trimmed, args.timeZone ?? DEFAULT_VN_TIMEZONE) };
}

export function hasInvalidPublishDeadline(args: {
  isExistingPeriod: boolean;
  deadlineDirty: boolean;
  deadlineLocal: string;
  deadlinePayload: { deadlineAt?: string | null };
}): boolean {
  if (args.isExistingPeriod && !args.deadlineDirty) {
    return false;
  }
  return args.deadlineLocal.trim() !== '' && args.deadlinePayload.deadlineAt == null;
}

export function resolveForceLockPromptPeriodId(args: {
  error: unknown;
  requestedPeriodId: string;
  activePeriodId: string | null;
}): string | null {
  const code = (args.error as { code?: string } | null)?.code;
  if (code !== 'HR_TIMESHEET_LOCK_BLOCKED') return null;
  if (!args.activePeriodId || args.requestedPeriodId !== args.activePeriodId) return null;
  return args.requestedPeriodId;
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

function HrTimesheetPeriodSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-timesheet-table-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-4 bg-muted px-3">
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="h-3.5 w-24" />
        <Skeleton className="h-3.5 w-16" />
        <Skeleton className="h-3.5 w-16" />
        <Skeleton className="h-3.5 flex-1" />
        <Skeleton className="h-3.5 w-20" />
      </div>
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-center gap-4 px-3 py-3">
          <Skeleton className="h-4 w-28" />
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 flex-1" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export function HrTimesheetFreezePanel({
  legalEntityId,
  month: controlledMonth,
  isAdmin,
  orgTimezone: orgTimezoneProp,
  onMonthChange,
}: {
  legalEntityId?: string | undefined;
  month?: string | undefined;
  isAdmin: boolean;
  orgTimezone?: string | undefined;
  onMonthChange?: ((nextMonth: string) => void) | undefined;
}) {
  const t = useTranslations('hrAttendance.timesheetFreeze');
  const ta = useTranslations('hrAttendance');
  const f = useFormat();

  const orgDetailQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: orgTimezoneProp === undefined,
    ...ONCE,
  });
  const activeTimeZone = resolveSafeTimeZone(
    orgTimezoneProp ?? (orgDetailQ.data !== undefined ? resolveOrgTimezone(orgDetailQ.data) : DEFAULT_VN_TIMEZONE),
  );

  const [localMonth, setLocalMonth] = useState(() => controlledMonth ?? localMonthInTimeZone(new Date(), activeTimeZone));
  const month = controlledMonth ?? localMonth;
  const setMonth = (next: string) => {
    setLocalMonth(next);
    onMonthChange?.(next);
  };

  const [statusFilter, setStatusFilter] = useState<'' | HrTimesheetConfirmationStatus>('');

  const periodQueryInput = {
    ...(legalEntityId ? { legalEntityId } : {}),
    month,
    ...(statusFilter ? { status: statusFilter } : {}),
  };

  const periodQ = useQuery({
    ...orpc.hr.timesheetPeriod.get.queryOptions({ input: periodQueryInput }),
    staleTime: 15_000,
  });

  const data = periodQ.data;
  const period = data?.period ?? null;
  const counts = data?.counts ?? { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 };
  const rows = data?.rows ?? [];

  const activeScopeKey = `${legalEntityId ?? ''}:${month}`;
  const activeScopeKeyRef = useRef(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;

  const activePeriodIdRef = useRef<string | null>(period?.id ?? null);
  activePeriodIdRef.current = period?.id ?? null;

  const lockSeqRef = useRef(0);
  const resolveSeqRef = useRef(0);

  const [deadlineLocal, setDeadlineLocal] = useState(() =>
    period
      ? isoToLocalDateTimeInTimeZone(period.deadlineAt, activeTimeZone)
      : defaultDeadlineLocalInTimeZone(Date.now(), activeTimeZone),
  );
  const [deadlineDirty, setDeadlineDirty] = useState(false);
  const [notifyEmployees, setNotifyEmployees] = useState(true);
  const [publishResult, setPublishResult] = useState<HrTimesheetPeriodPublishResult | null>(null);

  const [forceLockPeriodId, setForceLockPeriodId] = useState<string | null>(null);
  const [lockNote, setLockNote] = useState('');

  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');

  const [resolvingRow, setResolvingRow] = useState<HrTimesheetConfirmationView | null>(null);
  const resolvingRowIdRef = useRef<string | null>(resolvingRow?.id ?? null);
  resolvingRowIdRef.current = resolvingRow?.id ?? null;
  const [resolutionNote, setResolutionNote] = useState('');
  const [requireReconfirm, setRequireReconfirm] = useState(false);
  const [notifyEmployee, setNotifyEmployee] = useState(true);

  useEffect(() => {
    lockSeqRef.current += 1;
    resolveSeqRef.current += 1;
    setPublishResult(null);
    setDeadlineDirty(false);
    setForceLockPeriodId(null);
    setLockNote('');
    setReopenOpen(false);
    setReopenReason('');
    setResolvingRow(null);
    setResolutionNote('');
    setRequireReconfirm(false);
  }, [month, legalEntityId]);

  useEffect(() => {
    if (periodQ.isPending || deadlineDirty) return;
    setDeadlineLocal(
      period
        ? isoToLocalDateTimeInTimeZone(period.deadlineAt, activeTimeZone)
        : defaultDeadlineLocalInTimeZone(Date.now(), activeTimeZone),
    );
  }, [
    month,
    legalEntityId,
    activeTimeZone,
    period?.id,
    period?.updatedAt,
    period?.deadlineAt,
    periodQ.isPending,
    deadlineDirty,
  ]);

  useEffect(() => {
    if (forceLockPeriodId && forceLockPeriodId !== (period?.id ?? null)) {
      setForceLockPeriodId(null);
      setLockNote('');
    }
  }, [forceLockPeriodId, period?.id]);

  const invalidateTimesheet = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.timesheetPeriod.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.timesheet.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.exceptionWorkbench.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.key() }),
    ]);

  const publishMut = useMutation({
    mutationFn: (vars: {
      legalEntityId?: string | undefined;
      month: string;
      deadlineAt?: string | null;
      notifyEmployees: boolean;
    }) =>
      client.hr.timesheetPeriod.publish({
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        month: vars.month,
        ...('deadlineAt' in vars ? { deadlineAt: vars.deadlineAt } : {}),
        notifyEmployees: vars.notifyEmployees,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (`${vars.legalEntityId ?? ''}:${vars.month}` === activeScopeKeyRef.current) {
        setPublishResult(res);
        setForceLockPeriodId(null);
        setDeadlineDirty(false);
        setDeadlineLocal(isoToLocalDateTimeInTimeZone(res.period.deadlineAt, activeTimeZone));
      }
      toast(t('toastPublished', { month: vars.month }), 'success');
      await invalidateTimesheet();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const lockMut = useMutation({
    mutationFn: (vars: { periodId: string; forceLock: boolean; lockNote?: string; sequenceId: number }) =>
      client.hr.timesheetPeriod.lock({
        periodId: vars.periodId,
        forceLock: vars.forceLock,
        ...(vars.lockNote ? { lockNote: vars.lockNote } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_data, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (vars.sequenceId === lockSeqRef.current && vars.periodId === activePeriodIdRef.current) {
        setForceLockPeriodId(null);
        setLockNote('');
      }
      toast(t('toastLocked'), 'success');
      await invalidateTimesheet();
    },
    onError: (err, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (vars.sequenceId !== lockSeqRef.current) return;
      const nextPeriodId = resolveForceLockPromptPeriodId({
        error: err,
        requestedPeriodId: vars.periodId,
        activePeriodId: activePeriodIdRef.current,
      });
      if (nextPeriodId) {
        setForceLockPeriodId(nextPeriodId);
        toast(t('toastForceLockNeeded'), 'error');
        return;
      }
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const reopenMut = useMutation({
    mutationFn: (vars: { periodId: string; reopenReason: string }) =>
      client.hr.timesheetPeriod.reopen(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_data, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (vars.periodId === activePeriodIdRef.current) {
        setReopenOpen(false);
        setReopenReason('');
      }
      toast(t('toastReopened'), 'success');
      await invalidateTimesheet();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const resolveMut = useMutation({
    mutationFn: (vars: {
      confirmationId: string;
      expectedDisputedAt?: string | undefined;
      resolutionNote: string;
      requireReconfirm: boolean;
      notifyEmployee: boolean;
      sequenceId: number;
    }) =>
      client.hr.timesheetPeriod.resolveDispute({
        confirmationId: vars.confirmationId,
        ...(vars.expectedDisputedAt ? { expectedDisputedAt: vars.expectedDisputedAt } : {}),
        resolutionNote: vars.resolutionNote,
        requireReconfirm: vars.requireReconfirm,
        notifyEmployee: isAdmin ? vars.notifyEmployee : false,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_data, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (vars.sequenceId === resolveSeqRef.current && vars.confirmationId === resolvingRowIdRef.current) {
        setResolvingRow(null);
        setResolutionNote('');
        setRequireReconfirm(false);
      }
      toast(t('toastDisputeResolved'), 'success');
      await invalidateTimesheet();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const handleResolveSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!resolvingRow || !resolutionNote.trim() || resolveMut.isPending) return;
    resolveSeqRef.current += 1;
    resolveMut.mutate({
      confirmationId: resolvingRow.id,
      ...(resolvingRow.disputedAt ? { expectedDisputedAt: resolvingRow.disputedAt } : {}),
      resolutionNote: resolutionNote.trim(),
      requireReconfirm,
      notifyEmployee,
      sequenceId: resolveSeqRef.current,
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
                  lockSeqRef.current += 1;
                  resolveSeqRef.current += 1;
                  setMonth(e.target.value);
                  setPublishResult(null);
                  setDeadlineDirty(false);
                  setForceLockPeriodId(null);
                  setReopenOpen(false);
                  setResolvingRow(null);
                  publishMut.reset();
                  lockMut.reset();
                  reopenMut.reset();
                  resolveMut.reset();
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
                onChange={(e) => {
                  const next = e.target.value as '' | HrTimesheetConfirmationStatus;
                  startTransition(() => setStatusFilter(next));
                }}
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
                    onChange={(e) => {
                      setDeadlineDirty(true);
                      setDeadlineLocal(e.target.value);
                    }}
                    className={`w-56 ${PHONE_INPUT_TARGET}`}
                    data-timezone={activeTimeZone}
                    data-testid="hr-timesheet-deadline"
                  />
                  <p className="text-xs text-muted-foreground" data-testid="hr-timesheet-deadline-tz">
                    {t('deadlineTimezoneHint', { timeZone: activeTimeZone })}
                  </p>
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
                  onClick={() => {
                    const deadlinePayload = resolvePublishDeadlinePayload({
                      isExistingPeriod: period !== null,
                      deadlineDirty,
                      deadlineLocal,
                      timeZone: activeTimeZone,
                    });
                    if (
                      hasInvalidPublishDeadline({
                        isExistingPeriod: period !== null,
                        deadlineDirty,
                        deadlineLocal,
                        deadlinePayload,
                      })
                    ) {
                      toast(ta('toastInvalidTime'), 'error');
                      return;
                    }
                    publishMut.mutate({
                      ...(legalEntityId ? { legalEntityId } : {}),
                      month,
                      ...deadlinePayload,
                      notifyEmployees,
                    });
                  }}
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
                    onClick={() => {
                      lockSeqRef.current += 1;
                      lockMut.mutate({ periodId: period.id, forceLock: false, sequenceId: lockSeqRef.current });
                    }}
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

            {lockMut.error && period && lockMut.variables?.periodId === period.id && (
              <ErrorText>{errorMessage(lockMut.error)}</ErrorText>
            )}
            {period?.status === 'published' && forceLockPeriodId === period.id && (
              <div
                className="space-y-3 rounded-lg bg-warning/15 p-3"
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
                    onClick={() => {
                      lockSeqRef.current += 1;
                      lockMut.mutate({
                        periodId: period.id,
                        forceLock: true,
                        lockNote: lockNote.trim(),
                        sequenceId: lockSeqRef.current,
                      });
                    }}
                    data-testid="hr-timesheet-force-lock-confirm"
                  >
                    {t('confirmForceLockBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      lockSeqRef.current += 1;
                      setForceLockPeriodId(null);
                      setLockNote('');
                      lockMut.reset();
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
                className="space-y-3 rounded-lg bg-muted/30 p-3"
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
                  resolveSeqRef.current += 1;
                  setResolvingRow(null);
                  setResolutionNote('');
                  resolveMut.reset();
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
          <HrTimesheetPeriodSkeleton />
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
                        resolveSeqRef.current += 1;
                        resolveMut.reset();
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
