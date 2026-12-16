// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 11B (#6514, S11-2): Annual leave year-end carry-over batch preview/commit, Q1 expiry,
// and deterministic unused-leave payout settlement into payroll adjustments on /hr/attendance.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CARRYOVER_DEFAULT_ANNUAL_DAYS,
  HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY,
  HR_CARRYOVER_DEFAULT_MAX_DAYS,
  HR_LEAVE_CARRYOVER_PAYOUT_MODES,
  vietnamMonth,
  vietnamToday,
  type HrLeaveCarryoverPayoutMode,
  type HrLeaveCarryoverStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { DataTable, ErrorText } from './ui.tsx';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_DAY_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const DAYS_RE = /^\d{1,3}(\.\d{1,2})?$/;
const YEAR_RE = /^\d{4}$/;

const STATUS_BADGE: Record<HrLeaveCarryoverStatus, 'outline' | 'secondary' | 'warning' | 'success'> = {
  preview: 'outline',
  committed: 'warning',
  expired: 'secondary',
  settled: 'success',
  cancelled: 'secondary',
};

function HrLeaveCarryoverSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div
      aria-busy="true"
      className="divide-y divide-border overflow-hidden rounded-xl border bg-card"
      data-testid="hr-carryover-skeleton"
    >
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex h-9 items-center gap-4 bg-muted px-3">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 w-16" />
        <Skeleton className="h-3 w-14" />
        <Skeleton className="h-3 w-14" />
        <Skeleton className="h-3 flex-1" />
        <Skeleton className="h-3 w-20" />
      </div>
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex h-10 items-center gap-4 px-3">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 w-14" />
          <Skeleton className="h-3.5 w-14" />
          <Skeleton className="h-3.5 flex-1" />
          <Skeleton className="h-5 w-20 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export function HrLeaveCarryoverPanel({ legalEntityId }: { legalEntityId?: string | undefined }) {
  const t = useTranslations('hrAttendance.carryover');
  const f = useFormat();
  const today = vietnamToday();
  const currentYear = Number(today.slice(0, 4));
  const defaultFromYear = currentYear - 1;

  const [fromYearInput, setFromYearInput] = useState(() => String(defaultFromYear));
  const [maxCarryoverDays, setMaxCarryoverDays] = useState(HR_CARRYOVER_DEFAULT_MAX_DAYS);
  const [expiryMonthDay, setExpiryMonthDay] = useState(HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY);
  const [annualDaysDefault, setAnnualDaysDefault] = useState(HR_CARRYOVER_DEFAULT_ANNUAL_DAYS);
  const [payoutMode, setPayoutMode] = useState<HrLeaveCarryoverPayoutMode>('none');
  const [adjustmentMonth, setAdjustmentMonth] = useState(() => vietnamMonth(new Date()));
  const [statusFilter, setStatusFilter] = useState<HrLeaveCarryoverStatus | ''>('');
  const [settleRemainingCarried, setSettleRemainingCarried] = useState(false);

  const trimmedFromYear = fromYearInput.trim();
  const parsedFromYear = YEAR_RE.test(trimmedFromYear) ? Number(trimmedFromYear) : null;
  const fromYearValid = parsedFromYear !== null && parsedFromYear >= 2000 && parsedFromYear <= 2100;
  const fromYear = fromYearValid ? parsedFromYear : null;
  const toYear = fromYear !== null ? fromYear + 1 : null;

  const listQ = useQuery({
    ...orpc.hr.payroll.leave.carryover.list.queryOptions({
      input: {
        fromYear: fromYear ?? defaultFromYear,
        toYear: toYear ?? defaultFromYear + 1,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(statusFilter ? { status: statusFilter } : {}),
        limit: 100,
      },
    }),
    ...ONCE,
    gcTime: 0,
    enabled: fromYearValid,
  });

  const refreshCarryover = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.leave.key() });
    await queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.adjustments.key() });
  };

  const previewMut = useMutation({
    mutationFn: () => {
      if (fromYear === null || toYear === null) {
        return Promise.reject(new Error('Invalid carry-over year'));
      }
      return client.hr.payroll.leave.carryover.preview({
        fromYear,
        toYear,
        ...(legalEntityId ? { legalEntityId } : {}),
        maxCarryoverDays: maxCarryoverDays.trim() || HR_CARRYOVER_DEFAULT_MAX_DAYS,
        expiryMonthDay: expiryMonthDay.trim() || HR_CARRYOVER_DEFAULT_EXPIRY_MONTH_DAY,
        annualDaysDefault: annualDaysDefault.trim() || HR_CARRYOVER_DEFAULT_ANNUAL_DAYS,
        payoutMode,
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('previewBtn'), 'success');
      void refreshCarryover();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const commitMut = useMutation({
    mutationFn: () => {
      if (fromYear === null || toYear === null) {
        return Promise.reject(new Error('Invalid carry-over year'));
      }
      return client.hr.payroll.leave.carryover.commit({
        fromYear,
        toYear,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('commitBtn'), 'success');
      void refreshCarryover();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const expireMut = useMutation({
    mutationFn: () => {
      if (toYear === null) {
        return Promise.reject(new Error('Invalid carry-over year'));
      }
      return client.hr.payroll.leave.carryover.expire({
        toYear,
        asOfDate: today,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('expireBtn'), 'success');
      void refreshCarryover();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const settleMut = useMutation({
    mutationFn: (entryId: string) =>
      client.hr.payroll.leave.carryover.settle({
        entryId,
        adjustmentMonth,
        settleRemainingCarried,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('settleBtn'), 'success');
      void refreshCarryover();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const cancelMut = useMutation({
    mutationFn: (entryId: string) =>
      client.hr.payroll.leave.carryover.cancel({
        entryId,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(t('cancelBtn'), 'success');
      void refreshCarryover();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const data = fromYearValid ? listQ.data : undefined;
  const items = data?.items ?? [];
  const summary = data?.summary;
  const formValid =
    fromYearValid &&
    DAYS_RE.test(maxCarryoverDays.trim()) &&
    MONTH_DAY_RE.test(expiryMonthDay.trim()) &&
    DAYS_RE.test(annualDaysDefault.trim()) &&
    Number(annualDaysDefault.trim()) >= 12;
  const monthValid = MONTH_RE.test(adjustmentMonth.trim());
  const mutationError = previewMut.error ?? commitMut.error ?? expireMut.error ?? settleMut.error ?? cancelMut.error;

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-leave-carryover-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!formValid}
            loading={previewMut.isPending}
            onClick={() => previewMut.mutate()}
            data-testid="hr-carryover-preview-btn"
          >
            {t('previewBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            disabled={!fromYearValid || (summary?.previewCount ?? 0) === 0}
            loading={commitMut.isPending}
            onClick={() => commitMut.mutate()}
            data-testid="hr-carryover-commit-btn"
          >
            {t('commitBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!fromYearValid || (summary?.committedCount ?? 0) === 0}
            loading={expireMut.isPending}
            onClick={() => expireMut.mutate()}
            data-testid="hr-carryover-expire-btn"
          >
            {t('expireBtn')}
          </Button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-from-year" className="text-xs text-muted-foreground">
            {t('fromYearLabel')}
          </Label>
          <Input
            id="hr-carryover-from-year"
            type="number"
            min={2000}
            max={2100}
            className={PHONE_INPUT_TARGET}
            value={fromYearInput}
            aria-invalid={!fromYearValid}
            onChange={(e) => setFromYearInput(e.target.value)}
            data-testid="hr-carryover-from-year"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-max-days" className="text-xs text-muted-foreground">
            {t('maxDaysLabel')}
          </Label>
          <Input
            id="hr-carryover-max-days"
            inputMode="decimal"
            className={PHONE_INPUT_TARGET}
            value={maxCarryoverDays}
            onChange={(e) => setMaxCarryoverDays(e.target.value)}
            data-testid="hr-carryover-max-days"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-expiry-md" className="text-xs text-muted-foreground">
            {t('expiryMonthDayLabel')}
          </Label>
          <Input
            id="hr-carryover-expiry-md"
            placeholder="03-31"
            className={PHONE_INPUT_TARGET}
            value={expiryMonthDay}
            onChange={(e) => setExpiryMonthDay(e.target.value)}
            data-testid="hr-carryover-expiry-md"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-annual-default" className="text-xs text-muted-foreground">
            {t('annualDefaultLabel')}
          </Label>
          <Input
            id="hr-carryover-annual-default"
            inputMode="decimal"
            className={PHONE_INPUT_TARGET}
            value={annualDaysDefault}
            onChange={(e) => setAnnualDaysDefault(e.target.value)}
            data-testid="hr-carryover-annual-default"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-payout-mode" className="text-xs text-muted-foreground">
            {t('payoutModeLabel')}
          </Label>
          <NativeSelect
            id="hr-carryover-payout-mode"
            value={payoutMode}
            onChange={(e) => setPayoutMode(e.target.value as HrLeaveCarryoverPayoutMode)}
            className={PHONE_SELECT_TARGET}
            data-testid="hr-carryover-payout-mode"
          >
            {HR_LEAVE_CARRYOVER_PAYOUT_MODES.map((m) => (
              <NativeSelectOption key={m} value={m}>
                {t(`payoutModes.${m}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-carryover-adj-month" className="text-xs text-muted-foreground">
            {t('adjustmentMonthLabel')}
          </Label>
          <Input
            id="hr-carryover-adj-month"
            type="month"
            className={PHONE_INPUT_TARGET}
            value={adjustmentMonth}
            onChange={(e) => setAdjustmentMonth(e.target.value)}
            data-testid="hr-carryover-adj-month"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div className="min-w-44">
            <Label htmlFor="hr-carryover-status-filter" className="sr-only">
              {t('statusFilterLabel')}
            </Label>
            <NativeSelect
              id="hr-carryover-status-filter"
              value={statusFilter}
              onChange={(e) => {
                const next = e.target.value as HrLeaveCarryoverStatus | '';
                startTransition(() => setStatusFilter(next));
              }}
              className={PHONE_SELECT_TARGET}
              data-testid="hr-carryover-status-filter"
            >
              <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
              {(['preview', 'committed', 'expired', 'settled', 'cancelled'] as const).map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {t(`statuses.${s}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={settleRemainingCarried}
              onCheckedChange={(checked) => setSettleRemainingCarried(Boolean(checked))}
              data-testid="hr-carryover-settle-remaining"
            />
            <span>{t('settleRemainingLabel')}</span>
          </label>
        </div>
      </div>

      {summary && (
        <div className="grid gap-3 rounded-lg bg-muted/30 p-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <div className="text-xs text-muted-foreground">{t('summaryCarried')}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums" data-testid="hr-carryover-summary-carried">
              {summary.totalCarriedDays}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('summaryRemaining')}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums" data-testid="hr-carryover-summary-remaining">
              {summary.totalRemainingCarriedDays}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('summaryExpiringSoon')}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums" data-testid="hr-carryover-summary-expiring">
              {summary.expiringSoonCount}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted-foreground">{t('summaryPayoutAmount')}</div>
            <div className="mt-0.5 text-sm font-semibold tabular-nums" data-testid="hr-carryover-summary-payout">
              {f.money(summary.totalPayoutAmount, 'VND')}
            </div>
          </div>
        </div>
      )}

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}
      {fromYearValid && listQ.error && <ErrorText>{errorMessage(listQ.error)}</ErrorText>}

      {!fromYearValid || fromYear === null || toYear === null ? null : listQ.isPending ? (
        <HrLeaveCarryoverSkeleton />
      ) : items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-carryover-empty">
          {t('empty', { fromYear: String(fromYear), toYear: String(toYear) })}
        </p>
      ) : (
        <DataTable
          stacked
          head={[
            t('colEmployee'),
            t('colYears'),
            t('colUnused'),
            t('colCarried'),
            t('colRemaining'),
            t('colExpires'),
            t('colPayout'),
            t('colStatus'),
            t('colActions'),
          ]}
          numeric={[2, 3, 4, 6]}
        >
          {items.map((item) => {
            const canSettle =
              monthValid &&
              (item.status === 'committed' || item.status === 'expired') &&
              item.payrollAdjustmentId === null &&
              (Number(item.payoutDays) > 0 || (settleRemainingCarried && Number(item.remainingCarriedDays) > 0));
            const canCancel =
              (item.status === 'preview' || item.status === 'committed') && item.payrollAdjustmentId === null;
            return (
              <TableRow key={item.id} data-testid="hr-carryover-row">
                <TableCell data-label={t('colEmployee')} className="font-medium">
                  <div>{item.employeeName}</div>
                  {item.departmentName && (
                    <div className="text-xs text-muted-foreground">{item.departmentName}</div>
                  )}
                </TableCell>
                <TableCell data-label={t('colYears')} className="tabular-nums">
                  {item.fromYear === item.toYear ? String(item.fromYear) : `${item.fromYear} -> ${item.toYear}`}
                </TableCell>
                <TableCell data-label={t('colUnused')} className="text-right tabular-nums">
                  {item.unusedDays}
                </TableCell>
                <TableCell data-label={t('colCarried')} className="text-right tabular-nums">
                  {item.carriedDays}
                </TableCell>
                <TableCell data-label={t('colRemaining')} className="text-right tabular-nums">
                  {item.remainingCarriedDays}
                </TableCell>
                <TableCell data-label={t('colExpires')} className="tabular-nums">
                  {f.date(item.expiresOn)}
                </TableCell>
                <TableCell data-label={t('colPayout')} className="text-right tabular-nums">
                  <div>{f.money(item.payoutAmount, 'VND')}</div>
                  {Number(item.payoutDays) > 0 && (
                    <div className="text-xs text-muted-foreground">
                      {t('payoutDaysMeta', { days: item.payoutDays })}
                    </div>
                  )}
                </TableCell>
                <TableCell data-label={t('colStatus')}>
                  <Badge variant={STATUS_BADGE[item.status]}>{t(`statuses.${item.status}`)}</Badge>
                </TableCell>
                <TableCell data-label={t('colActions')}>
                  <div className="flex flex-wrap gap-1.5">
                    {canSettle && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={settleMut.isPending && settleMut.variables === item.id}
                        onClick={() => settleMut.mutate(item.id)}
                        data-testid="hr-carryover-settle-btn"
                      >
                        {t('settleBtn')}
                      </Button>
                    )}
                    {canCancel && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={cancelMut.isPending && cancelMut.variables === item.id}
                        onClick={() => cancelMut.mutate(item.id)}
                        data-testid="hr-carryover-cancel-btn"
                      >
                        {t('cancelBtn')}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </DataTable>
      )}
    </Card>
  );
}
