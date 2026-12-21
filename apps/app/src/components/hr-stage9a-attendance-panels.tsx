// SPDX-License-Identifier: AGPL-3.0-only
// Admin attendance correction queue & comp-off ledger panels on /$slug/hr/attendance (#6009 Stage 9A).
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_CORRECTION_STATUSES,
  vietnamToday,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionStatus,
  type HrAttendanceCorrectionView,
  type HrEmployeeSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { formatVietnamTime } from './hr-attendance-checkin-card.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

const STATUS_BADGE: Record<HrAttendanceCorrectionStatus, 'secondary' | 'warning' | 'brand' | 'destructive' | 'outline'> = {
  pending: 'warning',
  pending_l1: 'warning',
  pending_final: 'secondary',
  approved: 'brand',
  rejected: 'destructive',
  cancelled: 'outline',
};

export function applyOptimisticCorrectionDecision(
  rows: readonly HrAttendanceCorrectionView[],
  requestId: string,
  nextStatus: 'pending_final' | 'approved' | 'rejected',
  activeStatusFilter: HrAttendanceCorrectionStatus | '',
  note?: string,
): HrAttendanceCorrectionView[] {
  const updated = rows.map((row) =>
    row.id === requestId
      ? {
          ...row,
          status: nextStatus,
          ...(note ? { decisionNote: note } : {}),
        }
      : row,
  );
  if (!activeStatusFilter) return updated;
  return updated.filter((row) => row.status === activeStatusFilter);
}

function HrCorrectionsCardSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border rounded-lg bg-muted/30"
      data-testid="hr-attendance-corrections-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      {[0, 1, 2].map((idx) => (
        <div key={idx} className="space-y-2.5 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-3.5 w-24" />
            </div>
            <Skeleton className="h-5 w-24 rounded-full" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton className="h-9 min-w-48 flex-1 rounded-md" />
            <Skeleton className="h-8 w-24 rounded-md" />
            <Skeleton className="h-8 w-20 rounded-md" />
          </div>
        </div>
      ))}
    </div>
  );
}

function HrCompOffSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-attendance-compoff-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-6 bg-muted px-3">
        <Skeleton className="h-3 w-32" />
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-3 w-20" />
      </div>
      {[0, 1].map((idx) => (
        <div key={idx} className="flex h-10 items-center gap-6 px-3">
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-20" />
        </div>
      ))}
    </div>
  );
}

export function HrAttendanceCorrectionsQueuePanel({
  month,
  legalEntityId,
  onChanged,
}: {
  month: string;
  legalEntityId: string;
  onChanged: () => Promise<void>;
}) {
  const t = useTranslations('hrAttendance.corrections');
  const f = useFormat();
  const mountedRef = useRef(true);
  const [statusFilter, setStatusFilter] = useState<HrAttendanceCorrectionStatus | ''>('');
  const [notes, setNotes] = useState<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const listInput = {
    month,
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(statusFilter ? { status: statusFilter } : {}),
    limit: 100,
  };
  const listQueryOptions = orpc.hr.attendance.corrections.list.queryOptions({ input: listInput });
  const listQueryKey = listQueryOptions.queryKey;
  const baseQueryKey = orpc.hr.attendance.corrections.list.queryOptions({
    input: {
      month,
      ...(legalEntityId ? { legalEntityId } : {}),
      limit: 100,
    },
  }).queryKey;

  const listQ = useQuery({
    ...listQueryOptions,
    ...ONCE,
  });

  const invalidateAll = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.self.attendance.key() });
    await onChanged();
  };

  type CorrectionMutVars = { requestId: string; note?: string };
  const makeDecisionHandlers = (
    nextStatus: 'pending_final' | 'approved' | 'rejected',
    successMessage: string,
  ) => ({
    onMutate: async (vars: CorrectionMutVars) => {
      const startedOrg = getCurrentOrg();
      const previousNote = notes[vars.requestId];
      if (previousNote) {
        setNotes((prev) => {
          const next = { ...prev };
          delete next[vars.requestId];
          return next;
        });
      }

      await queryClient.cancelQueries({ queryKey: orpc.hr.attendance.corrections.list.key() });
      if (getCurrentOrg() !== startedOrg) {
        return {
          startedOrg,
          previousRows: undefined as HrAttendanceCorrectionView[] | undefined,
          previousBaseRows: undefined as HrAttendanceCorrectionView[] | undefined,
          targetQueryKey: null as typeof listQueryKey | null,
          baseTargetQueryKey: null as typeof baseQueryKey | null,
          previousNote,
          requestId: vars.requestId,
        };
      }

      const previousRows = queryClient.getQueryData<HrAttendanceCorrectionView[]>(listQueryKey);
      if (previousRows) {
        queryClient.setQueryData(
          listQueryKey,
          applyOptimisticCorrectionDecision(previousRows, vars.requestId, nextStatus, statusFilter, vars.note),
        );
      }
      const sameKey = statusFilter === '';
      const previousBaseRows = sameKey
        ? undefined
        : queryClient.getQueryData<HrAttendanceCorrectionView[]>(baseQueryKey);
      if (!sameKey && previousBaseRows) {
        queryClient.setQueryData(
          baseQueryKey,
          applyOptimisticCorrectionDecision(previousBaseRows, vars.requestId, nextStatus, '', vars.note),
        );
      }

      return {
        startedOrg,
        previousRows,
        previousBaseRows,
        targetQueryKey: listQueryKey,
        baseTargetQueryKey: sameKey ? null : baseQueryKey,
        previousNote,
        requestId: vars.requestId,
      };
    },
    onError: (
      err: Error,
      _vars: CorrectionMutVars,
      context?: {
        startedOrg: string | null;
        previousRows: HrAttendanceCorrectionView[] | undefined;
        previousBaseRows: HrAttendanceCorrectionView[] | undefined;
        targetQueryKey: typeof listQueryKey | null;
        baseTargetQueryKey: typeof baseQueryKey | null;
        previousNote: string | undefined;
        requestId: string;
      },
    ) => {
      const sameOrg = !context || context.startedOrg === getCurrentOrg();
      if (mountedRef.current && sameOrg && context) {
        if (context.previousRows !== undefined && context.targetQueryKey) {
          queryClient.setQueryData(context.targetQueryKey, context.previousRows);
        }
        if (context.previousBaseRows !== undefined && context.baseTargetQueryKey) {
          queryClient.setQueryData(context.baseTargetQueryKey, context.previousBaseRows);
        }
        if (context.previousNote !== undefined) {
          setNotes((prev) => ({ ...prev, [context.requestId]: context.previousNote! }));
        }
      }
      if (sameOrg) {
        toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
      }
    },
    onSuccess: (
      _res: HrAttendanceCorrectionActionResult,
      _vars: CorrectionMutVars,
      context?: { startedOrg: string | null },
    ) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(successMessage, 'success');
    },
    onSettled: async (
      _res: HrAttendanceCorrectionActionResult | undefined,
      _err: Error | null,
      _vars: CorrectionMutVars,
      context?: { startedOrg: string | null },
    ) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      await invalidateAll();
    },
  });

  const approveL1Mut = useMutation({
    mutationFn: ({ requestId, note }: CorrectionMutVars) =>
      client.hr.attendance.corrections.approveL1({ requestId, ...(note ? { note } : {}) }),
    ...makeDecisionHandlers('pending_final', t('toastApprovedL1')),
  });

  const approveFinalMut = useMutation({
    mutationFn: ({ requestId, note }: CorrectionMutVars) =>
      client.hr.attendance.corrections.approveFinal({ requestId, ...(note ? { note } : {}) }),
    ...makeDecisionHandlers('approved', t('toastApprovedFinal')),
  });

  const rejectMut = useMutation({
    mutationFn: ({ requestId, note }: CorrectionMutVars) =>
      client.hr.attendance.corrections.reject({ requestId, ...(note ? { note } : {}) }),
    ...makeDecisionHandlers('rejected', t('toastRejected')),
  });

  const rows: readonly HrAttendanceCorrectionView[] = listQ.data ?? [];
  const mutError = approveL1Mut.error ?? approveFinalMut.error ?? rejectMut.error;
  const mutBusy = approveL1Mut.isPending || approveFinalMut.isPending || rejectMut.isPending;

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-corrections-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <NativeSelect
          className={PHONE_SELECT_TARGET}
          aria-label={t('title')}
          value={statusFilter}
          onChange={(e) => {
            const next = (e.target.value || '') as HrAttendanceCorrectionStatus | '';
            startTransition(() => setStatusFilter(next));
          }}
          data-testid="hr-attendance-corrections-filter"
        >
          <NativeSelectOption value="">{t('filterAll')}</NativeSelectOption>
          {HR_ATTENDANCE_CORRECTION_STATUSES.map((s) => (
            <NativeSelectOption key={s} value={s}>
              {t(`statuses.${s}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {listQ.error && <ErrorText>{errorMessage(listQ.error)}</ErrorText>}
      {mutError ? <ErrorText>{errorMessage(mutError)}</ErrorText> : null}

      {listQ.isLoading ? (
        <HrCorrectionsCardSkeleton />
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-attendance-corrections-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="divide-y divide-border rounded-lg bg-muted/30">
          {rows.map((r) => {
            const note = notes[r.id]?.trim() || undefined;
            const canL1 = r.status === 'pending' || r.status === 'pending_l1';
            const canFinal = r.status === 'pending_final';
            const canDecide = canL1 || canFinal;
            const inLabel = formatVietnamTime(r.requestedCheckIn) || '--:--';
            const outLabel = formatVietnamTime(r.requestedCheckOut) || '--:--';
            return (
              <div
                key={r.id}
                className="space-y-2 p-3 text-sm"
                data-testid="hr-attendance-correction-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{r.employeeName}</span>
                    {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                    <span className="tabular-nums text-xs">{f.date(r.attendanceDate)}</span>
                    <Badge variant="outline">{t(`kinds.${r.kind}`)}</Badge>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t('requestedTimes', { inTime: inLabel, outTime: outLabel })}
                    </span>
                    {r.cleanMatch && <Badge variant="secondary">{t('cleanMatchBadge')}</Badge>}
                  </div>
                  <Badge variant={STATUS_BADGE[r.status]}>{t(`statuses.${r.status}`)}</Badge>
                </div>
                {r.reason && <p className="text-xs text-muted-foreground">{r.reason}</p>}
                {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                {canDecide && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      className={`min-w-48 flex-1 ${PHONE_INPUT_TARGET}`}
                      aria-label={t('notePlaceholder')}
                      placeholder={t('notePlaceholder')}
                      maxLength={500}
                      value={notes[r.id] ?? ''}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [r.id]: e.target.value }))}
                      data-testid={`hr-attendance-corr-note-${r.id}`}
                    />
                    {canL1 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        aria-label={`${t('approveL1')} ${r.employeeName} ${r.attendanceDate}`}
                        loading={approveL1Mut.isPending && approveL1Mut.variables?.requestId === r.id}
                        disabled={mutBusy}
                        onClick={() => approveL1Mut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                        data-testid="hr-attendance-corr-approve-l1"
                      >
                        {t('approveL1')}
                      </Button>
                    )}
                    {canFinal && (
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={`${t('approveFinal')} ${r.employeeName} ${r.attendanceDate}`}
                        loading={approveFinalMut.isPending && approveFinalMut.variables?.requestId === r.id}
                        disabled={mutBusy}
                        onClick={() => approveFinalMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                        data-testid="hr-attendance-corr-approve-final"
                      >
                        {t('approveFinal')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      aria-label={`${t('reject')} ${r.employeeName} ${r.attendanceDate}`}
                      loading={rejectMut.isPending && rejectMut.variables?.requestId === r.id}
                      disabled={mutBusy}
                      onClick={() => rejectMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                      data-testid="hr-attendance-corr-reject"
                    >
                      {t('reject')}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

export function HrCompOffLedgerPanel({
  legalEntityId,
  employees,
}: {
  legalEntityId: string;
  employees: readonly HrEmployeeSummary[];
}) {
  const t = useTranslations('hrAttendance.compOff');
  const f = useFormat();
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [hoursDelta, setHoursDelta] = useState('4');
  const [workDate, setWorkDate] = useState(() => vietnamToday(new Date()));
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!employees.some((e) => e.id === employeeId)) {
      setEmployeeId(employees[0]?.id ?? '');
    }
  }, [employees, employeeId]);

  const listQ = useQuery({
    ...orpc.hr.attendance.compOff.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: 50,
      },
    }),
    ...ONCE,
  });

  const adjustMut = useMutation({
    mutationFn: () =>
      client.hr.attendance.compOff.adjust({
        employeeId,
        hoursDelta: hoursDelta.trim(),
        ...(workDate ? { workDate } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setNote('');
      toast(t('toastAdjusted'), 'success');
      await queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.hr.self.compOff.key() });
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('toastActionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const canSubmit = Boolean(employeeId) && /^-?\d+(?:\.\d{1,2})?$/.test(hoursDelta.trim()) && Number(hoursDelta.trim()) !== 0;
  const onSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canSubmit || adjustMut.isPending) return;
    adjustMut.mutate();
  };

  const balances = listQ.data?.balances ?? [];
  const entries = listQ.data?.entries ?? [];

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-compoff-card">
      <div>
        <h2 className="text-base font-semibold">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>

      {employees.length > 0 && (
        <form onSubmit={onSubmit} className="space-y-3 rounded-lg bg-muted/30 p-3" data-testid="hr-attendance-compoff-form">
          <h3 className="text-sm font-medium">{t('adjustTitle')}</h3>
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="hr-compoff-emp">{t('employeeLabel')}</Label>
              <NativeSelect
                id="hr-compoff-emp"
                className={`w-full ${PHONE_SELECT_TARGET}`}
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)}
                data-testid="hr-compoff-emp"
              >
                {employees.map((e) => (
                  <NativeSelectOption key={e.id} value={e.id}>
                    {e.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-compoff-delta">{t('hoursDeltaLabel')}</Label>
              <Input
                id="hr-compoff-delta"
                className={PHONE_INPUT_TARGET}
                inputMode="decimal"
                value={hoursDelta}
                onChange={(e) => setHoursDelta(e.target.value.replace(/,/g, '.').replace(/[^\d.-]/g, ''))}
                data-testid="hr-compoff-delta"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-compoff-date">{t('workDateLabel')}</Label>
              <Input
                id="hr-compoff-date"
                type="date"
                className={PHONE_INPUT_TARGET}
                value={workDate}
                onChange={(e) => setWorkDate(e.target.value)}
                data-testid="hr-compoff-date"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="hr-compoff-note">{t('noteLabel')}</Label>
              <Input
                id="hr-compoff-note"
                className={PHONE_INPUT_TARGET}
                maxLength={500}
                placeholder={t('notePlaceholder')}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                data-testid="hr-compoff-note"
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('hoursDeltaHint')}</p>
          <Button
            type="submit"
            className={PHONE_TARGET}
            disabled={!canSubmit}
            loading={adjustMut.isPending}
            data-testid="hr-compoff-save"
          >
            {t('saveBtn')}
          </Button>
          {adjustMut.error && <ErrorText>{errorMessage(adjustMut.error)}</ErrorText>}
        </form>
      )}

      {listQ.error && <LoadError error={listQ.error} refetch={listQ.refetch} isFetching={listQ.isFetching} />}
      {listQ.isLoading ? (
        <HrCompOffSkeleton />
      ) : listQ.isError ? null : balances.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-attendance-compoff-empty">
          {t('empty')}
        </p>
      ) : (
        <DataTable stacked head={[t('colEmployee'), t('colBalance'), t('colEarned'), t('colUsed')]} numeric={[1, 2, 3]}>
          {balances.map((b) => (
            <TableRow key={b.employeeId} data-testid="hr-attendance-compoff-balance-row">
              <TableCell data-label={t('colEmployee')} className="font-medium">{b.employeeName}</TableCell>
              <TableCell data-label={t('colBalance')} className="tabular-nums font-semibold">
                {b.balanceHours} h ({b.availableLeaveDays} d)
              </TableCell>
              <TableCell data-label={t('colEarned')} className="tabular-nums">{b.totalCreditedHours} h</TableCell>
              <TableCell data-label={t('colUsed')} className="tabular-nums">{b.totalDebitedHours} h</TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      {entries.length > 0 && (
        <div className="space-y-2 border-t pt-3">
          <h3 className="text-sm font-medium">{t('entriesTitle', { count: String(entries.length) })}</h3>
          <div className="divide-y divide-border rounded-lg bg-muted/30">
            {entries.slice(0, 12).map((e) => (
              <div
                key={e.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                data-testid="hr-attendance-compoff-entry-row"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{e.employeeName}</span>
                  <Badge variant="outline">{t(`sourceKinds.${e.sourceKind}`)}</Badge>
                  {e.workDate && <span className="tabular-nums text-muted-foreground">{f.date(e.workDate)}</span>}
                  {e.note && <span className="text-muted-foreground">{e.note}</span>}
                </div>
                <span className="font-semibold tabular-nums">
                  {e.hoursDelta.startsWith('-') ? e.hoursDelta : `+${e.hoursDelta}`} h
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
