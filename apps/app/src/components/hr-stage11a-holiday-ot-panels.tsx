// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11A (S11-1, #6513): Org holiday & compensatory workday calendar panel and
// annual 200h/300h overtime cap setting + employee YTD tracker rendered inside /hr/attendance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_HOLIDAY_OVERRIDE_KINDS,
  HR_OVERTIME_ANNUAL_CAP_OPTIONS,
  isGlobalPack as isGlobalPackOrg,
  localDateInTimeZone,
  resolveOrgTimezone,
  type HrHolidayOverrideKind,
  type HrOvertimeAnnualCapHours,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

function HrHolidayCalendarSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-holiday-calendar-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-6 bg-muted px-3">
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-3 flex-1" />
        <Skeleton className="h-3 w-24" />
        <Skeleton className="h-3 w-16" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex h-10 items-center gap-6 px-3">
          <Skeleton className="h-3.5 w-24" />
          <Skeleton className="h-3.5 flex-1" />
          <Skeleton className="h-5 w-24 rounded-full" />
          <Skeleton className="h-8 w-14 rounded-md" />
        </div>
      ))}
    </div>
  );
}

function HrAnnualOvertimeCapSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-ot-cap-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-6 bg-muted px-3">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-3 w-32" />
        <Skeleton className="h-3 w-24" />
      </div>
      {[0, 1].map((row) => (
        <div key={row} className="flex h-11 items-center gap-6 px-3">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-5 w-24 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export interface HrHolidayCalendarPanelProps {
  legalEntityId: string;
  year: number;
  isGlobalPack?: boolean | undefined;
  orgTimezone?: string | undefined;
  onChanged?: () => void;
}

export function HrHolidayCalendarPanel({
  legalEntityId,
  year,
  isGlobalPack: isGlobalPackProp,
  orgTimezone: orgTimezoneProp,
  onChanged,
}: HrHolidayCalendarPanelProps) {
  const t = useTranslations('hrAttendance.holidayCalendar');
  const f = useFormat();
  const orgDetailQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalPackProp === undefined || orgTimezoneProp === undefined,
    ...ONCE,
  });
  const isGlobal = isGlobalPackProp ?? (orgDetailQ.data !== undefined && isGlobalPackOrg(orgDetailQ.data));
  const activeTimeZone =
    orgTimezoneProp ??
    (orgDetailQ.data !== undefined ? resolveOrgTimezone(orgDetailQ.data) : 'Asia/Ho_Chi_Minh');

  const [overrideDate, setOverrideDate] = useState(() => localDateInTimeZone(new Date(), activeTimeZone));
  const overrideDateTouchedRef = useRef(false);
  useEffect(() => {
    if (!overrideDateTouchedRef.current) {
      setOverrideDate(localDateInTimeZone(new Date(), activeTimeZone));
    }
  }, [activeTimeZone]);
  const [kind, setKind] = useState<HrHolidayOverrideKind>('holiday');
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');

  const q = useQuery({
    ...orpc.hr.attendance.holidays.list.queryOptions({
      input: { year, ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    ...ONCE,
  });

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
    ]);
    onChanged?.();
  };

  const upsertMut = useMutation({
    mutationFn: () =>
      client.hr.attendance.holidays.upsert({
        ...(legalEntityId ? { legalEntityId } : {}),
        overrideDate,
        kind,
        label: label.trim(),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setLabel('');
      setNote('');
      toast(t('saveBtn'), 'success');
      await invalidate();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const deleteMut = useMutation({
    mutationFn: (overrideId: string) => client.hr.attendance.holidays.delete({ overrideId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('deleteBtn'), 'success');
      await invalidate();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const canSave = overrideDate !== '' && label.trim().length > 0 && !upsertMut.isPending;

  const handleSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canSave) return;
    upsertMut.mutate();
  };

  const holidays = q.data?.holidays ?? [];
  const overrides = q.data?.overrides ?? [];
  const overrideById = new Map(overrides.map((o) => [o.id, o]));

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-holiday-calendar">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title', { year: String(year) })}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Badge variant="outline" data-testid="hr-holiday-override-count">
          {t('overrideCountBadge', { count: String(overrides.length) })}
        </Badge>
      </div>

      {isGlobal && (
        <Alert data-testid="hr-holiday-global-note">
          <AlertTitle>{t('globalModeNoteTitle')}</AlertTitle>
          <AlertDescription>{t('globalModeNote')}</AlertDescription>
        </Alert>
      )}

      <form onSubmit={handleSubmit} className="grid gap-3 sm:grid-cols-4" data-testid="hr-holiday-override-form">
        <div className="space-y-1">
          <Label htmlFor="hr-holiday-date" className="text-xs text-muted-foreground">
            {t('dateLabel')}
          </Label>
          <Input
            id="hr-holiday-date"
            type="date"
            value={overrideDate}
            onChange={(ev) => {
              overrideDateTouchedRef.current = true;
              setOverrideDate(ev.target.value);
            }}
            className={PHONE_INPUT_TARGET}
            data-testid="hr-holiday-date"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-holiday-kind" className="text-xs text-muted-foreground">
            {t('kindLabel')}
          </Label>
          <NativeSelect
            id="hr-holiday-kind"
            value={kind}
            onChange={(ev) => setKind(ev.target.value as HrHolidayOverrideKind)}
            className={`w-full ${PHONE_SELECT_TARGET}`}
            data-testid="hr-holiday-kind"
          >
            {HR_HOLIDAY_OVERRIDE_KINDS.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`kinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-holiday-label" className="text-xs text-muted-foreground">
            {t('nameLabel')}
          </Label>
          <Input
            id="hr-holiday-label"
            value={label}
            maxLength={120}
            placeholder={t('namePlaceholder')}
            onChange={(ev) => setLabel(ev.target.value)}
            className={PHONE_INPUT_TARGET}
            data-testid="hr-holiday-label"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-holiday-note" className="text-xs text-muted-foreground">
            {t('noteLabel')}
          </Label>
          <div className="flex gap-2">
            <Input
              id="hr-holiday-note"
              value={note}
              maxLength={300}
              placeholder={t('notePlaceholder')}
              onChange={(ev) => setNote(ev.target.value)}
              className={`flex-1 ${PHONE_INPUT_TARGET}`}
              data-testid="hr-holiday-note"
            />
            <Button
              type="submit"
              disabled={!canSave}
              loading={upsertMut.isPending}
              className={`${PHONE_TARGET} max-md:min-w-11`}
              data-testid="hr-holiday-save"
            >
              {t('saveBtn')}
            </Button>
          </div>
        </div>
      </form>

      {upsertMut.error && <ErrorText>{errorMessage(upsertMut.error)}</ErrorText>}
      {deleteMut.error && <ErrorText>{errorMessage(deleteMut.error)}</ErrorText>}
      {q.error && <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />}

      {q.isLoading ? (
        <HrHolidayCalendarSkeleton />
      ) : q.isError ? null : holidays.length === 0 ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid={isGlobal ? 'hr-holiday-global-empty' : 'hr-holiday-empty'}
        >
          {isGlobal ? t('globalEmpty', { year: String(year) }) : t('empty')}
        </p>
      ) : (
        <DataTable stacked head={[t('colDate'), t('colName'), t('colKind'), t('colActions')]}>
          {holidays.map((item) => {
            const ov = item.overrideId ? overrideById.get(item.overrideId) : undefined;
            return (
              <TableRow key={`${item.date}:${item.kind}:${item.overrideId ?? 'stat'}`} data-testid="hr-holiday-row">
                <TableCell data-label={t('colDate')} className="tabular-nums font-medium">{f.date(item.date)}</TableCell>
                <TableCell data-label={t('colName')}>
                  <div className="font-medium text-foreground">{item.name}</div>
                  {(item.note ?? ov?.note) && <div className="text-xs text-muted-foreground">{item.note ?? ov?.note}</div>}
                </TableCell>
                <TableCell data-label={t('colKind')}>
                  <Badge variant={item.kind === 'compensatory_workday' ? 'warning' : item.source !== 'statutory' ? 'brand' : 'secondary'}>
                    {item.source !== 'statutory' ? t(`kinds.${item.kind}`) : t('statutoryBadge')}
                  </Badge>
                </TableCell>
                <TableCell data-label={t('colActions')}>
                  {item.source !== 'statutory' && item.overrideId && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={`${PHONE_TARGET} max-md:min-w-11`}
                      loading={deleteMut.isPending && deleteMut.variables === item.overrideId}
                      onClick={() => deleteMut.mutate(item.overrideId!)}
                      data-testid={`hr-holiday-delete-${item.overrideId}`}
                    >
                      {t('deleteBtn')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}

export interface HrAnnualOvertimeCapPanelProps {
  legalEntityId: string;
  year: number;
  isGlobalPack?: boolean | undefined;
  onChanged?: () => void;
}

export function HrAnnualOvertimeCapPanel({
  legalEntityId,
  year,
  isGlobalPack: isGlobalPackProp,
  onChanged,
}: HrAnnualOvertimeCapPanelProps) {
  const t = useTranslations('hrAttendance.annualOvertimeCap');

  const orgDetailQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalPackProp === undefined,
    ...ONCE,
  });
  // Suppress VN Labor Code Art. 107 (200h/300h) statutory OT cap tracker completely for Global (ludy.so) orgs.
  const isGlobal = isGlobalPackProp ?? (orgDetailQ.data !== undefined && isGlobalPackOrg(orgDetailQ.data));

  const settingsQ = useQuery({
    ...orpc.hr.overtimeRequests.settings.get.queryOptions({ input: {} }),
    enabled: !isGlobal,
    ...ONCE,
  });

  const ytdQ = useQuery({
    ...orpc.hr.overtimeRequests.ytdSummary.queryOptions({
      input: { year: String(year), ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: !isGlobal,
    ...ONCE,
  });

  const setCapMut = useMutation({
    mutationFn: (annualCapHours: HrOvertimeAnnualCapHours) =>
      client.hr.overtimeRequests.settings.set({ annualCapHours }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, cap, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t(`capOptions.${cap}`), 'success');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.overtimeRequests.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.attendance.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
      ]);
      onChanged?.();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  if (isGlobal) {
    return null;
  }

  const activeCap: HrOvertimeAnnualCapHours =
    ytdQ.data?.annualCapHours ?? settingsQ.data?.annualCapHours ?? 200;
  const rows = ytdQ.data?.employees ?? [];

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-ot-cap-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">{t('title', { year: String(year) })}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle', { cap: String(activeCap) })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor="hr-ot-annual-cap-select" className="text-xs text-muted-foreground">
            {t('capLabel')}
          </Label>
          <NativeSelect
            id="hr-ot-annual-cap-select"
            value={String(activeCap)}
            disabled={setCapMut.isPending}
            onChange={(ev) => {
              const nextCap = Number(ev.target.value) === 300 ? 300 : 200;
              if (nextCap !== activeCap) {
                setCapMut.mutate(nextCap);
              }
            }}
            className={PHONE_SELECT_TARGET}
            data-testid="hr-ot-annual-cap-select"
          >
            {HR_OVERTIME_ANNUAL_CAP_OPTIONS.map((cap) => (
              <NativeSelectOption key={cap} value={String(cap)}>
                {t(`capOptions.${cap}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      {setCapMut.error && <ErrorText>{errorMessage(setCapMut.error)}</ErrorText>}
      {settingsQ.isError && <LoadError error={settingsQ.error} refetch={settingsQ.refetch} isFetching={settingsQ.isFetching} />}
      {ytdQ.error && <LoadError error={ytdQ.error} refetch={ytdQ.refetch} isFetching={ytdQ.isFetching} />}

      {ytdQ.isLoading ? (
        <HrAnnualOvertimeCapSkeleton />
      ) : ytdQ.isError ? null : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-ot-ytd-empty">
          {t('empty', { year: String(year) })}
        </p>
      ) : (
        <DataTable stacked head={[t('colEmployee'), t('colApproved'), t('colPending'), t('colYtdTotal'), t('colStatus')]}>
          {rows.map((emp) => {
            const barWidth = Math.min(100, Math.max(0, Math.round(emp.percentOfCap)));
            const pendingHours = money(emp.ytdActiveHours).minus(emp.ytdApprovedHours).toDecimalPlaces(2).toString();
            return (
              <TableRow key={emp.employeeId} data-testid={`hr-ot-ytd-row-${emp.employeeId}`}>
                <TableCell data-label={t('colEmployee')} className="font-medium text-foreground">{emp.employeeName}</TableCell>
                <TableCell data-label={t('colApproved')} className="tabular-nums">{t('hoursUnit', { hours: emp.ytdApprovedHours })}</TableCell>
                <TableCell data-label={t('colPending')} className="tabular-nums">{t('hoursUnit', { hours: pendingHours })}</TableCell>
                <TableCell data-label={t('colYtdTotal')}>
                  <div className="space-y-1">
                    <div className="text-xs font-medium tabular-nums">
                      {t('ytdProgress', {
                        hours: emp.ytdActiveHours,
                        cap: String(activeCap),
                        percent: String(emp.percentOfCap),
                      })}
                    </div>
                    <div className="h-1.5 w-28 overflow-hidden rounded-full bg-muted">
                      <div
                        className={
                          emp.exceedsAnnualCap
                            ? 'h-full bg-destructive'
                            : emp.nearAnnualCap
                              ? 'h-full bg-warning'
                              : 'h-full bg-primary'
                        }
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  </div>
                </TableCell>
                <TableCell data-label={t('colStatus')}>
                  {emp.exceedsAnnualCap ? (
                    <Badge variant="destructive" data-testid="hr-ot-ytd-exceeded-badge">
                      {t('statusExceeded')}
                    </Badge>
                  ) : emp.nearAnnualCap ? (
                    <Badge variant="warning" data-testid="hr-ot-ytd-near-badge">
                      {t('statusNearCap')}
                    </Badge>
                  ) : (
                    <Badge variant="secondary">{t('statusOk')}</Badge>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}
