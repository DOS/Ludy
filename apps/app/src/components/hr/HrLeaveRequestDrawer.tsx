// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-3 (#12705, docs/plan/payroll.md Section 46):
// 1-Click Leave Request Drawer with quick presets, debounced live Smart Preview
// (`hr.self.leave.preview`), and Global (`ludy.so`) BHXH suppression.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_LEAVE_REQUEST_KINDS,
  HR_SELF_LEAVE_HALF_DAY_STEP_RE,
  HR_UNPAID_LEAVE_PRECISION_RE,
  isGlobalPack,
  vietnamToday,
  type HrLeaveRequestKind,
  type HrSelfLeavePreviewResult,
  type HrSelfLeaveSubmitResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { DateInput } from '../date-input.tsx';
import { normalizeLeaveDaysInput } from '../hr-leave-panel.tsx';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const DEFAULT_PREVIEW_DEBOUNCE_MS = 250;

export const LEAVE_QUICK_PRESETS = ['half_day', 'full_day', 'tomorrow', 'next_mon_fri'] as const;
export type LeaveQuickPreset = (typeof LEAVE_QUICK_PRESETS)[number];

function addDaysIso(isoDate: string, deltaDays: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function lastDayOfMonthIso(isoDate: string): string {
  const [y, m] = isoDate.split('-').map(Number) as [number, number];
  const dt = new Date(Date.UTC(y, m, 0));
  return dt.toISOString().slice(0, 10);
}

/**
 * Computes deterministic start/end/days values for 1-click duration presets.
 * Clamps `next_mon_fri` within Monday's calendar month so single-month leave validation always passes.
 */
export function computeLeavePresetDates(
  preset: LeaveQuickPreset,
  todayIso: string,
): { startOn: string; endOn: string; days: string } {
  if (preset === 'half_day') {
    return { startOn: todayIso, endOn: todayIso, days: '0.5' };
  }
  if (preset === 'full_day') {
    return { startOn: todayIso, endOn: todayIso, days: '1' };
  }
  if (preset === 'tomorrow') {
    const next = addDaysIso(todayIso, 1);
    return { startOn: next, endOn: next, days: '1' };
  }
  // Next Monday through Friday (clamped to Monday's calendar month if Friday crosses month end).
  const [y, m, d] = todayIso.split('-').map(Number) as [number, number, number];
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun .. 6=Sat
  const daysUntilNextMon = dow === 0 ? 1 : 8 - dow;
  const monday = addDaysIso(todayIso, daysUntilNextMon);
  const friday = addDaysIso(monday, 4);
  const monthEnd = lastDayOfMonthIso(monday);
  const endOn = friday <= monthEnd ? friday : monthEnd;
  const spanDays =
    Math.round(
      (Date.parse(`${endOn}T00:00:00Z`) - Date.parse(`${monday}T00:00:00Z`)) / 86_400_000,
    ) + 1;
  return { startOn: monday, endOn, days: String(Math.max(1, spanDays)) };
}

/** Validates leave request days against contract bounds and precision rules. */
export function isValidDrawerLeaveDays(kind: HrLeaveRequestKind, raw: string): boolean {
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) return false;
  if (kind === 'unpaid_leave' && !HR_UNPAID_LEAVE_PRECISION_RE.test(raw)) return false;
  const [wholeRaw = '0', fracRaw = ''] = raw.split('.');
  const hundredths = Number(wholeRaw) * 100 + Number(fracRaw.padEnd(2, '0').slice(0, 2));
  return Number.isSafeInteger(hundredths) && hundredths > 0 && hundredths <= 3100;
}

/** Returns localized leave kind label respecting VN vs Global (`ludy.so`) neutral terminology. */
export function formatLeaveKindLabel(
  kind: HrLeaveRequestKind,
  isGlobalOrg: boolean,
  tLeave: ReturnType<typeof useTranslations<'hrMy.leave'>>,
): string {
  return isGlobalOrg ? tLeave(`kindsGlobal.${kind}`) : tLeave(`kinds.${kind}`);
}

function riskBadgeVariant(risk: 'normal' | 'watch' | 'risk'): 'success' | 'warning' | 'destructive' {
  if (risk === 'risk') return 'destructive';
  if (risk === 'watch') return 'warning';
  return 'success';
}

export interface HrLeaveRequestDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isGlobalOrg?: boolean | undefined;
  defaultStartOn?: string | undefined;
  defaultEndOn?: string | undefined;
  todayIso?: string | undefined;
  previewDebounceMs?: number | undefined;
  onSubmitted?: (result: HrSelfLeaveSubmitResult) => void;
}

export function HrLeaveRequestDrawer({
  open,
  onOpenChange,
  isGlobalOrg: isGlobalOrgProp,
  defaultStartOn,
  defaultEndOn,
  todayIso,
  previewDebounceMs = DEFAULT_PREVIEW_DEBOUNCE_MS,
  onSubmitted,
}: HrLeaveRequestDrawerProps) {
  const uid = useId();
  const t = useTranslations('hrTeam.leaveCalendar.drawer');
  const tCal = useTranslations('hrTeam.leaveCalendar');
  const tLeave = useTranslations('hrMy.leave');
  const f = useFormat();

  const resolvedToday = todayIso ?? vietnamToday();
  const [startOn, setStartOn] = useState(defaultStartOn ?? resolvedToday);
  const [endOn, setEndOn] = useState(defaultEndOn ?? defaultStartOn ?? resolvedToday);
  const [kind, setKind] = useState<HrLeaveRequestKind>('annual_leave');
  const [days, setDays] = useState('1');
  const [activePreset, setActivePreset] = useState<LeaveQuickPreset | null>('full_day');
  const [reason, setReason] = useState('');
  const [hospitalDischargeOn, setHospitalDischargeOn] = useState('');
  const [bhxhCertificateNo, setBhxhCertificateNo] = useState('');
  const [daysManuallyEdited, setDaysManuallyEdited] = useState(false);

  const orgQ = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: isGlobalOrgProp === undefined && open,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  // Reset dates when drawer opens with a new default range.
  useEffect(() => {
    if (!open) return;
    if (defaultStartOn) {
      setStartOn(defaultStartOn);
      setEndOn(defaultEndOn && defaultEndOn >= defaultStartOn ? defaultEndOn : defaultStartOn);
      setActivePreset(null);
      setDaysManuallyEdited(false);
    }
  }, [open, defaultStartOn, defaultEndOn]);

  const sameMonth = Boolean(startOn) && Boolean(endOn) && startOn.slice(0, 7) === endOn.slice(0, 7);
  const rangeValid = Boolean(startOn) && Boolean(endOn) && endOn >= startOn && sameMonth;
  const hasNonHalfDayManualStep =
    daysManuallyEdited &&
    isValidDrawerLeaveDays(kind, days) &&
    !HR_SELF_LEAVE_HALF_DAY_STEP_RE.test(days);
  const previewDaysArg =
    daysManuallyEdited && HR_SELF_LEAVE_HALF_DAY_STEP_RE.test(days) && Number(days) > 0
      ? days
      : undefined;

  const rawPreviewInput = useMemo(
    () =>
      rangeValid && !hasNonHalfDayManualStep
        ? {
            startOn,
            endOn,
            kind,
            ...(previewDaysArg !== undefined ? { days: previewDaysArg } : {}),
          }
        : null,
    [rangeValid, hasNonHalfDayManualStep, startOn, endOn, kind, previewDaysArg],
  );

  const [debouncedInput, setDebouncedInput] = useState(rawPreviewInput);
  useEffect(() => {
    if (!open || !rawPreviewInput) {
      setDebouncedInput(null);
      return;
    }
    if (previewDebounceMs <= 0) {
      setDebouncedInput(rawPreviewInput);
      return;
    }
    const timer = setTimeout(() => setDebouncedInput(rawPreviewInput), previewDebounceMs);
    return () => clearTimeout(timer);
  }, [open, rawPreviewInput, previewDebounceMs]);

  const previewQ = useQuery({
    ...orpc.hr.self.leave.preview.queryOptions({
      input: debouncedInput ?? { startOn: resolvedToday, endOn: resolvedToday, kind: 'annual_leave' },
    }),
    enabled: open && debouncedInput !== null,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const preview: HrSelfLeavePreviewResult | undefined = hasNonHalfDayManualStep
    ? undefined
    : previewQ.data;
  const localizationPackKnown =
    isGlobalOrgProp !== undefined ||
    preview?.payrollImpact.localizationPack !== undefined ||
    orgQ.data !== undefined;
  const isGlobalOrg =
    isGlobalOrgProp !== undefined
      ? isGlobalOrgProp
      : preview?.payrollImpact.localizationPack !== undefined
        ? preview.payrollImpact.localizationPack === 'global'
        : orgQ.data !== undefined
          ? isGlobalPack(orgQ.data)
          : false;

  const debouncedMatchesRaw =
    rawPreviewInput !== null &&
    debouncedInput !== null &&
    debouncedInput.startOn === rawPreviewInput.startOn &&
    debouncedInput.endOn === rawPreviewInput.endOn &&
    debouncedInput.kind === rawPreviewInput.kind &&
    debouncedInput.days === rawPreviewInput.days;

  const previewMatchesCurrent =
    debouncedMatchesRaw &&
    preview !== undefined &&
    preview.startOn === startOn &&
    preview.endOn === endOn &&
    preview.kind === kind;

  // Auto-sync computed effective workdays (including '0' on holidays/Sundays) unless edited manually.
  useEffect(() => {
    if (!preview || !previewMatchesCurrent || daysManuallyEdited) return;
    if (preview.requestedDays !== undefined) {
      setDays(preview.requestedDays);
    }
  }, [preview, previewMatchesCurrent, daysManuallyEdited]);

  // Fail closed: only render/submit VN BHXH fields once VN localization pack is positively confirmed.
  const isBhxhKind = kind === 'sickness_bhxh' || kind === 'maternity_bhxh';
  const showVnBhxhFields = localizationPackKnown && !isGlobalOrg && isBhxhKind;
  useEffect(() => {
    if (!showVnBhxhFields) {
      setHospitalDischargeOn('');
      setBhxhCertificateNo('');
    }
  }, [showVnBhxhFields]);

  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.leave.submit({
        startOn,
        endOn,
        kind,
        days,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(showVnBhxhFields && hospitalDischargeOn.trim()
          ? { hospitalDischargeOn: hospitalDischargeOn.trim() }
          : {}),
        ...(showVnBhxhFields && bhxhCertificateNo.trim()
          ? { bhxhCertificateNo: bhxhCertificateNo.trim() }
          : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx && ctx.startedOrg !== getCurrentOrg()) return;
      toast(t('submittedToast'), 'success');
      setReason('');
      setHospitalDischargeOn('');
      setBhxhCertificateNo('');
      setDaysManuallyEdited(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.team.leaveCalendar.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.team.absences.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.team.managerConsole.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.leaveRequests.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.approvals.key() }),
      ]);
      onSubmitted?.(res);
      onOpenChange(false);
    },
  });

  const resetSubmitMut = submitMut.reset;
  useEffect(() => {
    if (open) {
      resetSubmitMut();
    }
  }, [open, resetSubmitMut]);

  const autoDaysSynced =
    daysManuallyEdited || (previewMatchesCurrent && preview?.requestedDays === days);
  const canSubmit =
    rangeValid && isValidDrawerLeaveDays(kind, days) && autoDaysSynced && !submitMut.isPending;

  const applyPreset = (preset: LeaveQuickPreset) => {
    const next = computeLeavePresetDates(preset, resolvedToday);
    setActivePreset(preset);
    setStartOn(next.startOn);
    setEndOn(next.endOn);
    setDays(next.days);
    setDaysManuallyEdited(preset === 'half_day');
  };

  const handleSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canSubmit) return;
    submitMut.mutate();
  };

  const renderPayrollImpactText = (p: HrSelfLeavePreviewResult): string => {
    const impact = p.payrollImpact;
    if (impact.noteCode === 'unpaid_prorata_estimated') {
      if (!impact.estimatedDeductionAmount) {
        return t('payrollNotes.unpaid_no_prior_payslip');
      }
      return t('payrollNotes.unpaid_prorata_estimated', {
        amount: f.money(impact.estimatedDeductionAmount, impact.currency),
        dailyRate: impact.dailyRateBasis ? f.money(impact.dailyRateBasis, impact.currency) : '-',
      });
    }
    if (impact.noteCode === 'vn_bhxh_social_insurance_fund' && isGlobalOrg) {
      return t('payrollNotes.global_statutory_or_unpaid_policy');
    }
    return t(`payrollNotes.${impact.noteCode}`);
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={t('closeLabel')}
        side="right"
        className="sm:max-w-lg"
        data-testid="hr-leave-request-drawer"
      >
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>

        <form id={`${uid}-form`} onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <SheetBody className="space-y-4">
            {/* Quick duration presets */}
            <div className="space-y-1.5" data-testid="hr-leave-drawer-presets">
              <p className="text-xs font-medium text-muted-foreground">{t('presetsLabel')}</p>
              <div className="flex flex-wrap gap-2">
                {LEAVE_QUICK_PRESETS.map((preset) => {
                  const isActive = activePreset === preset;
                  return (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={isActive ? 'default' : 'outline'}
                      aria-pressed={isActive}
                      className={PHONE_TARGET}
                      onClick={() => applyPreset(preset)}
                      data-testid={`hr-leave-preset-${preset}`}
                    >
                      {t(`presets.${preset}`)}
                    </Button>
                  );
                })}
              </div>
            </div>

            {/* Date range, leave kind, and days */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-start`}>{tLeave('startOn')}</Label>
                <DateInput
                  id={`${uid}-start`}
                  inputClassName={PHONE_INPUT_TARGET}
                  value={startOn}
                  onChange={(next) => {
                    setActivePreset(null);
                    setDaysManuallyEdited(false);
                    setStartOn(next);
                    if (endOn < next) setEndOn(next);
                  }}
                  data-testid="hr-leave-drawer-start"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-end`}>{tLeave('endOn')}</Label>
                <DateInput
                  id={`${uid}-end`}
                  inputClassName={PHONE_INPUT_TARGET}
                  min={startOn}
                  value={endOn}
                  onChange={(next) => {
                    setActivePreset(null);
                    setDaysManuallyEdited(false);
                    setEndOn(next);
                  }}
                  data-testid="hr-leave-drawer-end"
                />
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-kind`}>{tLeave('kind')}</Label>
                <NativeSelect
                  id={`${uid}-kind`}
                  className={`w-full ${PHONE_SELECT_TARGET}`}
                  value={kind}
                  onChange={(ev) => {
                    const next = ev.target.value as HrLeaveRequestKind;
                    setKind(next);
                  }}
                  data-testid="hr-leave-drawer-kind"
                >
                  {HR_LEAVE_REQUEST_KINDS.map((k) => (
                    <NativeSelectOption key={k} value={k}>
                      {formatLeaveKindLabel(k, isGlobalOrg, tLeave)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-days`}>{tLeave('days')}</Label>
                <Input
                  id={`${uid}-days`}
                  className={PHONE_INPUT_TARGET}
                  inputMode="decimal"
                  value={days}
                  onChange={(ev) => {
                    setActivePreset(null);
                    setDaysManuallyEdited(true);
                    setDays(normalizeLeaveDaysInput(ev.target.value));
                  }}
                  data-testid="hr-leave-drawer-days"
                />
              </div>
            </div>

            {!sameMonth && startOn && endOn && endOn >= startOn && (
              <p className="text-xs text-destructive" data-testid="hr-leave-drawer-month-error">
                {t('previewSingleMonthHint')}
              </p>
            )}

            {/* VN BHXH fields strictly suppressed on Global (ludy.so) localization pack */}
            {showVnBhxhFields && (
              <div
                className="grid gap-3 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-2"
                data-testid="hr-leave-drawer-bhxh-fields"
              >
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-discharge`}>{tLeave('hospitalDischargeOn')}</Label>
                  <DateInput
                    id={`${uid}-discharge`}
                    inputClassName={PHONE_INPUT_TARGET}
                    value={hospitalDischargeOn}
                    onChange={setHospitalDischargeOn}
                    data-testid="hr-leave-drawer-hospital-discharge"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-cert`}>{tLeave('bhxhCertificateNo')}</Label>
                  <Input
                    id={`${uid}-cert`}
                    className={PHONE_INPUT_TARGET}
                    maxLength={64}
                    placeholder={tLeave('bhxhCertificatePlaceholder')}
                    value={bhxhCertificateNo}
                    onChange={(ev) => setBhxhCertificateNo(ev.target.value)}
                    data-testid="hr-leave-drawer-bhxh-cert"
                  />
                </div>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor={`${uid}-reason`}>{tLeave('reason')}</Label>
              <Input
                id={`${uid}-reason`}
                className={PHONE_INPUT_TARGET}
                maxLength={2000}
                placeholder={tLeave('reasonPlaceholder')}
                value={reason}
                onChange={(ev) => setReason(ev.target.value)}
                data-testid="hr-leave-drawer-reason"
              />
            </div>

            {/* Live Smart Preview (aria-live="polite") */}
            <section
              aria-live="polite"
              aria-label={t('previewTitle')}
              className="space-y-3 rounded-lg border border-border bg-muted/25 p-3.5"
              data-testid="hr-leave-drawer-preview"
            >
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('previewTitle')}
              </h3>

              {hasNonHalfDayManualStep && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="hr-leave-drawer-preview-step-hint"
                >
                  {t('previewHalfDayStepHint')}
                </p>
              )}

              {!hasNonHalfDayManualStep && previewQ.isFetching && !preview && (
                <div className="space-y-2" aria-busy="true" data-testid="hr-leave-drawer-preview-loading">
                  <span className="sr-only">{t('previewLoading')}</span>
                  <Skeleton className="h-4 w-44" />
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-4 w-56" />
                </div>
              )}

              {previewQ.error && (
                <div data-testid="hr-leave-drawer-preview-error">
                  <ErrorText>{errorMessage(previewQ.error)}</ErrorText>
                </div>
              )}

              {preview && (
                <div className="space-y-3 text-xs">
                  {/* 1. Effective working days & holidays */}
                  <div className="space-y-1" data-testid="hr-leave-preview-workdays">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t('workdaysLabel')}</span>
                      <span className="font-medium text-foreground tabular-nums">
                        {t('workdaysValue', {
                          days: preview.requestedDays,
                          workdays: String(preview.effectiveWorkdays),
                        })}
                      </span>
                    </div>
                    {(preview.excludedHolidayCount > 0 || preview.compensatoryWorkdayCount > 0) && (
                      <div className="flex flex-wrap gap-1.5">
                        {preview.excludedHolidayCount > 0 && (
                          <Badge variant="outline" data-testid="hr-leave-preview-holidays-excluded">
                            {t('holidaysExcludedBadge', {
                              count: String(preview.excludedHolidayCount),
                            })}
                          </Badge>
                        )}
                        {preview.compensatoryWorkdayCount > 0 && (
                          <Badge variant="secondary">
                            {t('compWorkdaysBadge', {
                              count: String(preview.compensatoryWorkdayCount),
                            })}
                          </Badge>
                        )}
                      </div>
                    )}
                    {preview.holidaysInRange.length > 0 && (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {preview.holidaysInRange.map((h) => (
                          <Badge key={`${h.date}:${h.kind}`} variant="outline">
                            {f.date(h.date)}: {h.name}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 2. Before -> After Balance Pill */}
                  <div
                    className="space-y-1 border-t border-border pt-2.5"
                    data-testid="hr-leave-preview-balance"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">
                        {kind === 'comp_off' ? t('compOffLabel') : t('balanceLabel')}
                      </span>
                      {kind === 'comp_off' ? (
                        <Badge
                          variant={preview.balancePreview.exceedsBalance ? 'destructive' : 'brand'}
                          className="tabular-nums"
                          data-testid="hr-leave-preview-balance-pill"
                        >
                          {t('compOffBeforeAfter', {
                            before: preview.balancePreview.compOffBeforeHours,
                            after: preview.balancePreview.compOffAfterHours,
                          })}
                        </Badge>
                      ) : preview.balancePreview.beforeDays !== null &&
                        preview.balancePreview.afterDays !== null ? (
                        <Badge
                          variant={preview.balancePreview.exceedsBalance ? 'destructive' : 'brand'}
                          className="tabular-nums"
                          data-testid="hr-leave-preview-balance-pill"
                        >
                          {t('balanceBeforeAfter', {
                            before: preview.balancePreview.beforeDays,
                            after: preview.balancePreview.afterDays,
                          })}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">{t('balanceUnset')}</span>
                      )}
                    </div>
                    {Number(preview.balancePreview.carryoverUsedDays) > 0 && (
                      <Badge variant="secondary" data-testid="hr-leave-preview-carryover-pill">
                        {t('carryoverBadge', { days: preview.balancePreview.carryoverUsedDays })}
                      </Badge>
                    )}
                    {preview.balancePreview.exceedsBalance && (
                      <Alert variant="destructive" data-testid="hr-leave-preview-exceeds-balance">
                        <AlertDescription>{t('exceedsBalanceWarning')}</AlertDescription>
                      </Alert>
                    )}
                  </div>

                  {/* 3. Team Overlap & Coverage % Warning */}
                  <div
                    className="space-y-1 border-t border-border pt-2.5"
                    data-testid="hr-leave-preview-overlap"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t('overlapLabel')}</span>
                      {preview.teamOverlap.departmentName && (
                        <Badge variant={riskBadgeVariant(preview.teamOverlap.riskLevel)}>
                          {tCal(`riskLevels.${preview.teamOverlap.riskLevel}`)}
                        </Badge>
                      )}
                    </div>
                    {preview.teamOverlap.departmentName ? (
                      <p className="text-foreground tabular-nums">
                        {t('overlapCoverage', {
                          dept: preview.teamOverlap.departmentName,
                          before: String(preview.teamOverlap.coveragePctBefore),
                          after: String(preview.teamOverlap.coveragePctAfter),
                          count: String(preview.teamOverlap.overlappingCount),
                        })}
                      </p>
                    ) : (
                      <p className="text-muted-foreground">{t('overlapNoDept')}</p>
                    )}
                    {preview.teamOverlap.overlappingMembers.length > 0 ? (
                      <ul className="space-y-0.5 pl-4 text-muted-foreground list-disc">
                        {preview.teamOverlap.overlappingMembers.map((member) => (
                          <li key={`${member.employeeId}:${member.startOn}:${member.endOn}`}>
                            {member.employeeName} ({f.date(member.startOn)} - {f.date(member.endOn)})
                          </li>
                        ))}
                      </ul>
                    ) : (
                      preview.teamOverlap.departmentName && (
                        <p className="text-muted-foreground">{t('overlapNone')}</p>
                      )
                    )}
                  </div>

                  {/* 4. VN vs Global Payroll Impact Preview */}
                  <div
                    className="space-y-1 border-t border-border pt-2.5"
                    data-testid="hr-leave-preview-payroll"
                  >
                    <span className="text-muted-foreground">{t('payrollLabel')}</span>
                    <p className="text-foreground">{renderPayrollImpactText(preview)}</p>
                    {preview.payrollImpact.attendanceBonusAtRisk && (
                      <p
                        className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-foreground"
                        data-testid="hr-leave-preview-bonus-risk"
                      >
                        {t('attendanceBonusRisk')}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </section>

            {submitMut.error && (
              <div data-testid="hr-leave-drawer-submit-error">
                <ErrorText>{errorMessage(submitMut.error)}</ErrorText>
              </div>
            )}
          </SheetBody>

          <SheetFooter>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => onOpenChange(false)}
              data-testid="hr-leave-drawer-cancel"
            >
              {t('cancelBtn')}
            </Button>
            <Button
              type="submit"
              className={PHONE_TARGET}
              loading={submitMut.isPending}
              disabled={!canSubmit}
              data-testid="hr-leave-drawer-submit"
            >
              {t('submitBtn')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
