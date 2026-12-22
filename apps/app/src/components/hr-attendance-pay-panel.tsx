// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A Slice 3 (#10361, docs/plan/payroll.md section 38):
// "Chuyen can" attendance bonus policy CRUD, attendance-driven payroll preview-before-sync workbench,
// deterministic Ly checks (`llmCost: 0`), and optional task-framed Ly brief (`tainted: true`, 100% AI-off fallback).
// Strictly adheres to #1210: zero "Hoi Ly" / "Ask Ly" buttons, zero coworker chat drawers, zero chat switchers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  HrAttendanceBonusPolicyView,
  HrAttendancePayDeterministicCheck,
  HrAttendancePayPreviewResult,
  HrAttendancePayPreviewRow,
  HrRunSyncAttendancePayResult,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, LoadError, Notice, TableSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  formatHrCanonicalForLocale,
  hrCurrencyMinorUnits,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
  useHrCurrencyDefault,
} from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right tabular-nums whitespace-nowrap';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const amountOk = (v: string) => /^\d{1,14}(\.\d{1,2})?$/.test(v) && !/^0+(\.0+)?$/.test(v);
const dayWithin31Ok = (v: string) => /^\d{1,2}(\.\d)?$/.test(v) && money(v).lessThanOrEqualTo(31);
const minWorkedDaysOk = (v: string) =>
  /^\d{1,2}(\.\d)?$/.test(v) && money(v).greaterThan(0) && money(v).lessThanOrEqualTo(31);
const countWithin31Ok = (v: string) => /^\d{1,2}$/.test(v) && Number.parseInt(v, 10) >= 0 && Number.parseInt(v, 10) <= 31;

const normalizeNumeric = (raw: string): string => raw.replaceAll(',', '.').replace(/[^\d.]/g, '');
const normalizeInt = (raw: string): string => raw.replace(/\D/g, '').slice(0, 2);

const refreshAttendancePayQueries = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export interface HrAttendancePayBriefView {
  tainted: true;
  humanApprovalRequired: true;
  mode: 'deterministic_fallback' | 'ai';
  llmCost: 0;
  summary: string;
  highlights: string[];
  nextActions: string[];
}

export function buildDeterministicAttendancePayPanelBrief(
  preview: HrAttendancePayPreviewResult,
  locale: 'vi' | 'en',
  formatMoney: (value: string, currency?: string) => string,
  currency?: string,
): HrAttendancePayBriefView {
  const { totals, month, rows } = preview;
  const isVi = locale === 'vi';

  const isGlobalCurrency = currency !== undefined && currency !== 'VND';
  const summary = isGlobalCurrency
    ? isVi
      ? `Kỳ lương ${month}: ${totals.qualifiedCount}/${totals.employeeCount} nhân sự đủ điều kiện thưởng Chuyên cần (${formatMoney(totals.computedAttendanceBonusTotal, currency)}), ${totals.nearMissCount} nhân sự sát ngưỡng.`
      : `Payroll ${month}: ${totals.qualifiedCount}/${totals.employeeCount} employees qualify for attendance bonus (${formatMoney(totals.computedAttendanceBonusTotal, currency)}), ${totals.nearMissCount} near-miss.`
    : isVi
      ? `Kỳ lương ${month}: ${totals.qualifiedCount}/${totals.employeeCount} nhân sự đủ điều kiện thưởng Chuyên cần (${formatMoney(totals.computedAttendanceBonusTotal, currency)}), ${totals.nearMissCount} nhân sự sát ngưỡng, ${totals.mealPitCapExceededCount} nhân sự vượt trần miễn thuế ăn trưa 1.200.000 đ/tháng.`
      : `Payroll ${month}: ${totals.qualifiedCount}/${totals.employeeCount} employees qualify for attendance bonus (${formatMoney(totals.computedAttendanceBonusTotal, currency)}), ${totals.nearMissCount} near-miss, and ${totals.mealPitCapExceededCount} exceeded the 1,200,000 VND/month meal PIT-exempt cap.`;

  const highlights: string[] = [];
  for (const check of preview.deterministicChecks) {
    highlights.push(isVi ? check.summaryVi : check.summaryEn);
  }
  const nearMissCheck = preview.deterministicChecks.find((c) => c.code === 'chuyen_can_near_miss');
  const nearMissAliases =
    nearMissCheck && nearMissCheck.aliases.length > 0
      ? nearMissCheck.aliases.slice(0, 3)
      : rows
          .map((r, idx) => (r.nearMiss ? `E${idx + 1}` : null))
          .filter((a): a is string => a !== null)
          .slice(0, 3);
  if (nearMissAliases.length > 0 && highlights.length < 5) {
    const aliases = nearMissAliases.join(', ');
    highlights.push(
      isVi
        ? `Nhóm sát ngưỡng cần rà soát lại chấm công (${aliases}): tổng ${totals.nearMissCount} nhân sự.`
        : `Near-miss rows to verify attendance logs (${aliases}): ${totals.nearMissCount} employee(s) total.`,
    );
  }
  if (totals.manualOverrideCount > 0) {
    highlights.push(
      isVi
        ? `${totals.manualOverrideCount} dòng đang có ghi đè thủ công sẽ được giữ nguyên khi đồng bộ trừ khi đặt lại từng dòng.`
        : `${totals.manualOverrideCount} line(s) have manual overrides that will be preserved during sync unless reset per line.`,
    );
  }

  const nextActions: string[] = [];
  if (totals.nearMissCount > 0) {
    nextActions.push(
      isVi
        ? 'Rà soát chấm công và giải trình của các nhân sự sát ngưỡng trước khi xác nhận đồng bộ vào bảng lương nháp.'
        : 'Review timekeeping logs and explanations for near-miss employees before confirming sync into the draft run.',
    );
  }
  if (totals.mealPitCapExceededCount > 0) {
    nextActions.push(
      isVi
        ? 'Kiểm tra phần phụ cấp ăn trưa chịu thuế TNCN vượt 1.200.000 đ/tháng trước khi trình duyệt kỳ lương.'
        : 'Verify the taxable meal allowance portion above 1,200,000 VND/month before approving the payroll run.',
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      isVi
        ? 'Đối chiếu bản xem trước và bấm xác nhận đồng bộ vào bảng lương nháp khi số liệu đã chính xác.'
        : 'Verify the preview totals and confirm sync into the draft payroll run once figures look accurate.',
    );
  }

  return {
    tainted: true,
    humanApprovalRequired: true,
    mode: 'deterministic_fallback',
    llmCost: 0,
    summary,
    highlights,
    nextActions,
  };
}

function checkSeverityVariant(severity: HrAttendancePayDeterministicCheck['severity']): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function rowQualificationBadge(row: HrAttendancePayPreviewRow): {
  kind: 'qualified' | 'near_miss' | 'disqualified' | 'no_policy';
  variant: 'success' | 'warning' | 'destructive' | 'outline';
} {
  if (row.policyId === null) return { kind: 'no_policy', variant: 'outline' };
  if (row.qualified) return { kind: 'qualified', variant: 'success' };
  if (row.nearMiss) return { kind: 'near_miss', variant: 'warning' };
  return { kind: 'disqualified', variant: 'destructive' };
}

export interface HrAttendancePayPanelProps {
  runId?: string | null | undefined;
  legalEntityId?: string | undefined;
  month?: string | undefined;
  draft?: boolean | undefined;
  currency?: string | undefined;
  onSynced?: (() => void | Promise<void>) | undefined;
  policiesOverride?: readonly HrAttendanceBonusPolicyView[] | undefined;
  previewOverride?: HrAttendancePayPreviewResult | null | undefined;
  workLocationsOverride?: readonly HrWorkLocationView[] | undefined;
  departmentsOverride?: readonly { id: string; name: string }[] | undefined;
  lyBriefOverride?: HrAttendancePayBriefView | null | undefined;
}

export function HrAttendancePayPanel({
  runId,
  legalEntityId,
  month,
  draft,
  currency: runCurrency,
  onSynced,
  policiesOverride,
  previewOverride,
  workLocationsOverride,
  departmentsOverride,
  lyBriefOverride,
}: HrAttendancePayPanelProps) {
  const t = useTranslations('hrPayroll.attendancePay');
  const tPayroll = useTranslations('hrPayroll');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [showArchived, setShowArchived] = useState(false);
  const [editingPolicyId, setEditingPolicyId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [bonusAmount, setBonusAmount, resetBonusAmount] = useHrCurrencyDefault((c) =>
    c === 'VND' ? '500000' : '',
  );
  const [maxLateCount, setMaxLateCount] = useState('0');
  const [maxEarlyLeaveCount, setMaxEarlyLeaveCount] = useState('0');
  const [maxUnpaidLeaveDays, setMaxUnpaidLeaveDays] = useState('0');
  const [minWorkedDays, setMinWorkedDays] = useState('');
  const [allowMissingCheckout, setAllowMissingCheckout] = useState(false);
  const [workLocationId, setWorkLocationId] = useState('');
  const [departmentId, setDepartmentId] = useState('');

  const [syncConfirmed, setSyncConfirmed] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<HrRunSyncAttendancePayResult | null>(null);
  const [lyBrief, setLyBrief] = useState<HrAttendancePayBriefView | null>(lyBriefOverride ?? null);

  const policiesQ = useQuery({
    ...orpc.hr.payroll.attendanceBonusPolicies.list.queryOptions({
      input: {
        activeOnly: !showArchived,
        limit: 100,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: policiesOverride === undefined,
    ...ONCE,
  });

  const locationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({
      input: {
        includeArchived: false,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: workLocationsOverride === undefined,
    ...ONCE,
  });

  const departmentsQ = useQuery({
    ...orpc.hr.departments.list.queryOptions({
      input: {
        includeArchived: false,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: departmentsOverride === undefined,
    ...ONCE,
  });

  const previewQ = useQuery({
    ...orpc.hr.payroll.attendancePay.preview.queryOptions({
      input: { runId: runId ?? '' },
    }),
    enabled: previewOverride === undefined && Boolean(runId),
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const policies = policiesOverride ?? policiesQ.data ?? [];
  const workLocations = useMemo(
    () => (workLocationsOverride ?? locationsQ.data?.locations ?? []).filter((loc) => loc.archivedAt === null),
    [workLocationsOverride, locationsQ.data?.locations],
  );
  const departments = useMemo(
    () =>
      departmentsOverride ??
      (departmentsQ.data ?? []).map((d) => ({
        id: d.id,
        name: d.name,
      })),
    [departmentsOverride, departmentsQ.data],
  );
  const hasBranches = workLocations.length > 0;
  const preview = previewOverride !== undefined ? previewOverride : previewQ.data;
  const isDraft = preview ? preview.runStatus === 'draft' : Boolean(draft);

  const resetPolicyForm = () => {
    setEditingPolicyId(null);
    setName('');
    resetBonusAmount();
    setMaxLateCount('0');
    setMaxEarlyLeaveCount('0');
    setMaxUnpaidLeaveDays('0');
    setMinWorkedDays('');
    setAllowMissingCheckout(false);
    setWorkLocationId('');
    setDepartmentId('');
  };

  const beginEditPolicy = (policy: HrAttendanceBonusPolicyView) => {
    setEditingPolicyId(policy.id);
    setName(policy.name);
    setBonusAmount(formatHrCanonicalForLocale(policy.bonusAmount, locale));
    setMaxLateCount(String(policy.maxLateCount));
    setMaxEarlyLeaveCount(String(policy.maxEarlyLeaveCount));
    setMaxUnpaidLeaveDays(policy.maxUnpaidLeaveDays);
    setMinWorkedDays(policy.minWorkedDays ?? '');
    setAllowMissingCheckout(policy.allowMissingCheckout);
    setWorkLocationId(policy.workLocationId ?? '');
    setDepartmentId(policy.departmentId ?? '');
  };

  const maxBonusDecimals = Math.min(hrCurrencyMinorUnits(orgCurrency), 2);
  const normalizedBonusAmount = normalizeHrCurrencyInput(
    bonusAmount,
    orgCurrency,
    locale,
    maxBonusDecimals,
  );
  const bonusAmountInvalid = bonusAmount.trim() !== '' && normalizedBonusAmount === '';

  const savePolicyMut = useMutation({
    mutationFn: () => {
      const normalizedMinWorked = minWorkedDays.trim() === '' ? null : minWorkedDays.trim();
      const normalizedLoc = workLocationId !== '' ? workLocationId : null;
      const normalizedDept = departmentId !== '' ? departmentId : null;

      if (editingPolicyId !== null) {
        return client.hr.payroll.attendanceBonusPolicies.update({
          policyId: editingPolicyId,
          name: name.trim(),
          bonusAmount: normalizedBonusAmount,
          maxLateCount: Number.parseInt(maxLateCount, 10),
          maxEarlyLeaveCount: Number.parseInt(maxEarlyLeaveCount, 10),
          maxUnpaidLeaveDays,
          minWorkedDays: normalizedMinWorked,
          allowMissingCheckout,
          workLocationId: normalizedLoc,
          departmentId: normalizedDept,
        });
      }
      return client.hr.payroll.attendanceBonusPolicies.create({
        ...(legalEntityId ? { legalEntityId } : {}),
        name: name.trim(),
        bonusAmount: normalizedBonusAmount,
        maxLateCount: Number.parseInt(maxLateCount, 10),
        maxEarlyLeaveCount: Number.parseInt(maxEarlyLeaveCount, 10),
        maxUnpaidLeaveDays,
        minWorkedDays: normalizedMinWorked,
        allowMissingCheckout,
        ...(normalizedLoc !== null ? { workLocationId: normalizedLoc } : {}),
        ...(normalizedDept !== null ? { departmentId: normalizedDept } : {}),
      });
    },
    onSuccess: async () => {
      resetPolicyForm();
      await refreshAttendancePayQueries();
    },
  });

  const archivePolicyMut = useMutation({
    mutationFn: (policyId: string) => client.hr.payroll.attendanceBonusPolicies.archive({ policyId }),
    onSuccess: async (_res, policyId) => {
      if (editingPolicyId === policyId) resetPolicyForm();
      await refreshAttendancePayQueries();
    },
  });

  const syncMut = useMutation({
    mutationFn: (resetLineId?: string) => {
      if (!runId) throw new Error('runId is required');
      return client.hr.payroll.runs.syncAttendancePay({
        runId,
        ...(resetLineId ? { resetManualOverridesForLineId: resetLineId } : {}),
      });
    },
    onSuccess: async (res) => {
      setLastSyncResult(res);
      setSyncConfirmed(false);
      await refreshAttendancePayQueries();
      await onSynced?.();
    },
  });

  // Reset confirmation, sync feedback, and advisory brief whenever the target payroll run changes.
  useEffect(() => {
    setSyncConfirmed(false);
    setLastSyncResult(null);
    setLyBrief(lyBriefOverride ?? null);
    syncMut.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentionally reset only on runId change
  }, [runId]);

  const canSavePolicy =
    name.trim().length > 0 &&
    normalizedBonusAmount !== '' &&
    amountOk(normalizedBonusAmount) &&
    countWithin31Ok(maxLateCount) &&
    countWithin31Ok(maxEarlyLeaveCount) &&
    dayWithin31Ok(maxUnpaidLeaveDays) &&
    (minWorkedDays.trim() === '' || minWorkedDaysOk(minWorkedDays.trim()));

  const handlePolicySubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSavePolicy || savePolicyMut.isPending) return;
    savePolicyMut.mutate();
  };

  const handleGenerateBrief = () => {
    if (!preview) return;
    setLyBrief(
      buildDeterministicAttendancePayPanelBrief(preview, locale, f.money, runCurrency ?? orgCurrency),
    );
  };

  const formatScope = (policy: HrAttendanceBonusPolicyView): string => {
    if (policy.workLocationName && policy.departmentName) {
      return `${policy.workLocationName} · ${policy.departmentName}`;
    }
    if (policy.workLocationName) return policy.workLocationName;
    if (policy.departmentName) return policy.departmentName;
    return t('policyScopeOrgDefault');
  };

  const translateFailReason = (code: string): string => {
    switch (code) {
      case 'late_count_exceeded':
        return t('failReasons.late_count_exceeded');
      case 'early_leave_count_exceeded':
        return t('failReasons.early_leave_count_exceeded');
      case 'unpaid_leave_exceeded':
        return t('failReasons.unpaid_leave_exceeded');
      case 'min_worked_days_not_met':
        return t('failReasons.min_worked_days_not_met');
      case 'missing_checkout':
        return t('failReasons.missing_checkout');
      default:
        return code;
    }
  };

  return (
    <section
      id="hr-payroll-attendance-pay"
      tabIndex={-1}
      className="mb-6 min-w-0 space-y-4 outline-none"
      aria-label={t('title')}
      data-testid="hr-attendance-pay-panel"
    >
      {/* 1. Chuyen can Attendance Bonus Policies */}
      <Card className="block min-w-0 space-y-4 p-4" data-testid="hr-attendance-bonus-policies-card">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('policiesTitle')}</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('policiesSubtitle')}</p>
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={showArchived}
              onCheckedChange={(checked) => setShowArchived(Boolean(checked))}
              data-testid="hr-attendance-policy-show-archived"
            />
            {t('policyShowArchived')}
          </label>
        </div>

        <form onSubmit={handlePolicySubmit} className="space-y-3 rounded-md border bg-muted/20 p-3" data-testid="hr-attendance-policy-form">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-name">{t('policyName')}</Label>
              <Input
                id="hr-att-pol-name"
                className={PHONE_TARGET}
                value={name}
                maxLength={120}
                placeholder={t('policyNamePlaceholder')}
                onChange={(e) => setName(e.target.value)}
                data-testid="hr-attendance-policy-name"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-amount">{t('policyBonusAmount', { currency: orgCurrency })}</Label>
              <Input
                id="hr-att-pol-amount"
                className={PHONE_TARGET}
                inputMode="decimal"
                value={bonusAmount}
                aria-invalid={bonusAmountInvalid || undefined}
                aria-describedby={bonusAmountInvalid ? 'hr-att-pol-amount-err' : undefined}
                onChange={(e) => setBonusAmount(sanitizeHrMoneyInput(e.target.value))}
                data-testid="hr-attendance-policy-amount"
              />
              {bonusAmountInvalid && (
                <p
                  id="hr-att-pol-amount-err"
                  role="alert"
                  className="text-xs text-destructive"
                  data-testid="hr-attendance-policy-amount-error"
                >
                  {tPayroll('globalDeductionRules.validation.flatAmount', {
                    currency: orgCurrency,
                    decimals: String(maxBonusDecimals),
                  })}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-late">{t('policyMaxLate')}</Label>
              <Input
                id="hr-att-pol-late"
                className={PHONE_TARGET}
                inputMode="numeric"
                value={maxLateCount}
                onChange={(e) => setMaxLateCount(normalizeInt(e.target.value))}
                data-testid="hr-attendance-policy-max-late"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-early">{t('policyMaxEarly')}</Label>
              <Input
                id="hr-att-pol-early"
                className={PHONE_TARGET}
                inputMode="numeric"
                value={maxEarlyLeaveCount}
                onChange={(e) => setMaxEarlyLeaveCount(normalizeInt(e.target.value))}
                data-testid="hr-attendance-policy-max-early"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-unpaid">{t('policyMaxUnpaid')}</Label>
              <Input
                id="hr-att-pol-unpaid"
                className={PHONE_TARGET}
                inputMode="decimal"
                value={maxUnpaidLeaveDays}
                onChange={(e) => setMaxUnpaidLeaveDays(normalizeNumeric(e.target.value))}
                data-testid="hr-attendance-policy-max-unpaid"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-att-pol-min-days">{t('policyMinWorkedDays')}</Label>
              <Input
                id="hr-att-pol-min-days"
                className={PHONE_TARGET}
                inputMode="decimal"
                value={minWorkedDays}
                placeholder={t('policyMinWorkedDaysPlaceholder')}
                onChange={(e) => setMinWorkedDays(normalizeNumeric(e.target.value))}
                data-testid="hr-attendance-policy-min-worked"
              />
            </div>

            {hasBranches && (
              <div className="space-y-1" data-testid="hr-attendance-policy-branch-field">
                <Label htmlFor="hr-att-pol-branch">{t('policyBranchScope')}</Label>
                <NativeSelect
                  id="hr-att-pol-branch"
                  className={PHONE_SELECT}
                  value={workLocationId}
                  onChange={(e) => setWorkLocationId(e.target.value)}
                  data-testid="hr-attendance-policy-branch"
                >
                  <NativeSelectOption value="">{t('policyAllBranches')}</NativeSelectOption>
                  {workLocations.map((loc) => (
                    <NativeSelectOption key={loc.id} value={loc.id}>
                      {loc.code} - {loc.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            {departments.length > 0 && (
              <div className="space-y-1" data-testid="hr-attendance-policy-dept-field">
                <Label htmlFor="hr-att-pol-dept">{t('policyDeptScope')}</Label>
                <NativeSelect
                  id="hr-att-pol-dept"
                  className={PHONE_SELECT}
                  value={departmentId}
                  onChange={(e) => setDepartmentId(e.target.value)}
                  data-testid="hr-attendance-policy-dept"
                >
                  <NativeSelectOption value="">{t('policyAllDepts')}</NativeSelectOption>
                  {departments.map((dept) => (
                    <NativeSelectOption key={dept.id} value={dept.id}>
                      {dept.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={allowMissingCheckout}
                onCheckedChange={(checked) => setAllowMissingCheckout(Boolean(checked))}
                data-testid="hr-attendance-policy-allow-missing-checkout"
              />
              {t('policyAllowMissingCheckout')}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {editingPolicyId !== null && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={resetPolicyForm}
                  data-testid="hr-attendance-policy-cancel-edit"
                >
                  {t('policyCancelEditBtn')}
                </Button>
              )}
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={savePolicyMut.isPending}
                disabled={!canSavePolicy || savePolicyMut.isPending}
                data-testid="hr-attendance-policy-submit"
              >
                {editingPolicyId !== null ? t('policyUpdateBtn') : t('policyCreateBtn')}
              </Button>
            </div>
          </div>
          {savePolicyMut.error && <ErrorText>{errorMessage(savePolicyMut.error)}</ErrorText>}
        </form>

        {policiesOverride === undefined && policiesQ.isPending ? (
          <TableSkeleton columns={5} rows={2} />
        ) : policiesQ.error ? (
          <LoadError error={policiesQ.error} refetch={policiesQ.refetch} isFetching={policiesQ.isFetching} />
        ) : policies.length === 0 ? (
          <Empty title={t('policyEmptyTitle')} hint={t('policyEmptyHint')} compact />
        ) : (
          <DataTable
            head={[
              t('colPolicyName'),
              t('colPolicyScope'),
              t('colPolicyAmount'),
              t('colPolicyRules'),
              t('colPolicyStatus'),
              '',
            ]}
            numeric={[2]}
            stacked
          >
            {policies.map((pol) => (
              <TableRow key={pol.id} data-testid="hr-attendance-policy-row">
                <TableCell className="font-medium">{pol.name}</TableCell>
                <TableCell data-label={t('colPolicyScope')} className="text-xs text-muted-foreground">
                  {formatScope(pol)}
                </TableCell>
                <TableCell data-label={t('colPolicyAmount')} className={NUM}>
                  {f.money(pol.bonusAmount)}
                </TableCell>
                <TableCell data-label={t('colPolicyRules')} className="text-xs text-muted-foreground">
                  <div className="flex flex-wrap gap-1.5">
                    <span>{t('ruleLateChip', { count: String(pol.maxLateCount) })}</span>
                    <span>·</span>
                    <span>{t('ruleEarlyChip', { count: String(pol.maxEarlyLeaveCount) })}</span>
                    <span>·</span>
                    <span>{t('ruleUnpaidChip', { days: pol.maxUnpaidLeaveDays })}</span>
                    {pol.minWorkedDays !== null && (
                      <>
                        <span>·</span>
                        <span>{t('ruleMinWorkedChip', { days: pol.minWorkedDays })}</span>
                      </>
                    )}
                    <span>·</span>
                    <span>
                      {pol.allowMissingCheckout ? t('ruleMissingCheckoutAllowed') : t('ruleMissingCheckoutStrict')}
                    </span>
                  </div>
                </TableCell>
                <TableCell data-label={t('colPolicyStatus')}>
                  <Badge variant={pol.active ? 'success' : 'outline'}>
                    {pol.active ? t('policyStatusActive') : t('policyStatusArchived')}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  {pol.active && (
                    <div className="flex flex-wrap justify-end gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        aria-label={`${t('policyEditBtn')}: ${pol.name}`}
                        onClick={() => beginEditPolicy(pol)}
                        data-testid="hr-attendance-policy-edit"
                      >
                        {t('policyEditBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={`${t('policyArchiveBtn')}: ${pol.name}`}
                        loading={archivePolicyMut.isPending && archivePolicyMut.variables === pol.id}
                        disabled={archivePolicyMut.isPending}
                        onClick={() => archivePolicyMut.mutate(pol.id)}
                        data-testid="hr-attendance-policy-archive"
                      >
                        {t('policyArchiveBtn')}
                      </Button>
                    </div>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
        {archivePolicyMut.error && <ErrorText>{errorMessage(archivePolicyMut.error)}</ErrorText>}
      </Card>

      {/* 2. Preview-Before-Sync & Ly Deterministic Checks */}
      {(Boolean(runId) || previewOverride !== undefined) && (
        <Card className="block min-w-0 space-y-4 p-4" data-testid="hr-attendance-pay-preview-card">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-base font-semibold text-foreground">
                  {t('previewTitle', { month: preview?.month ?? month ?? '' })}
                </h3>
                <Badge variant="outline" data-testid="hr-attendance-pay-zero-ai-badge">
                  {t('deterministicZeroAiBadge')}
                </Badge>
                {preview && !isDraft && (
                  <Badge variant="secondary" data-testid="hr-attendance-pay-locked-badge">
                    {t('runLockedBadge')}
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('previewSubtitle')}</p>
            </div>

            {preview && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={handleGenerateBrief}
                data-testid="hr-attendance-pay-ly-brief-btn"
              >
                {t('lyBriefActionBtn')}
              </Button>
            )}
          </div>

          {previewOverride === undefined && previewQ.isPending ? (
            <TableSkeleton columns={6} rows={3} />
          ) : previewQ.error ? (
            <LoadError error={previewQ.error} refetch={previewQ.refetch} isFetching={previewQ.isFetching} />
          ) : !preview ? (
            <Empty title={t('previewEmptyTitle')} hint={t('previewEmptyHint')} compact />
          ) : (
            <div className="space-y-4">
              {/* Ly Deterministic Checks (llmCost: 0) */}
              {preview.deterministicChecks.length > 0 && (
                <div
                  className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
                  data-testid="hr-attendance-pay-deterministic-checks"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {t('deterministicChecksTitle')}
                    </span>
                    <Badge variant="outline">{t('deterministicZeroAiBadge')}</Badge>
                  </div>
                  <ul className="space-y-1.5 text-xs">
                    {preview.deterministicChecks.map((chk) => (
                      <li
                        key={chk.code}
                        className="flex flex-wrap items-start gap-2"
                        data-testid={`hr-attendance-pay-check-${chk.code}`}
                      >
                        <Badge variant={checkSeverityVariant(chk.severity)}>{chk.count}</Badge>
                        <span className="text-foreground">
                          {locale === 'vi' ? chk.summaryVi : chk.summaryEn}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Optional Task-Framed Ly Brief (tainted: true, 100% AI-off fallback) */}
              {lyBrief && (
                <div
                  className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="hr-attendance-pay-ly-brief-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {t('lyBriefResultTitle')}
                      </span>
                      <Badge variant="proposal" data-testid="hr-attendance-pay-ly-tainted-badge">
                        {t('lyBriefTaintedBadge')}
                      </Badge>
                    </div>
                    <Badge variant="secondary" data-testid="hr-attendance-pay-ly-fallback-badge">
                      {t('lyBriefFallbackBadge')}
                    </Badge>
                  </div>
                  <p className="text-sm text-foreground">{lyBrief.summary}</p>
                  {lyBrief.highlights.length > 0 && (
                    <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                      {lyBrief.highlights.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  )}
                  {lyBrief.nextActions.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-foreground">{t('lyBriefNextActionsTitle')}</p>
                      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                        {lyBrief.nextActions.map((act, idx) => (
                          <li key={idx}>{act}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <p className="text-xs text-subtle-foreground">{t('lyBriefHumanApprovalNote')}</p>
                </div>
              )}

              {/* Summary KPIs */}
              <StatStrip columns={4} data-testid="hr-attendance-pay-kpis">
                <StatCard
                  density="compact"
                  label={t('kpiQualified')}
                  value={`${preview.totals.qualifiedCount}/${preview.totals.employeeCount}`}
                  hint={t('kpiNearMissHint', { count: String(preview.totals.nearMissCount) })}
                />
                <StatCard
                  density="compact"
                  label={t('kpiAttendanceBonusTotal')}
                  value={f.money(preview.totals.computedAttendanceBonusTotal, runCurrency)}
                />
                <StatCard
                  density="compact"
                  label={t('kpiPerDayAllowanceTotal')}
                  value={f.money(preview.totals.computedPerDayAllowanceTotal, runCurrency)}
                  hint={t('kpiMealPitCapHint', { count: String(preview.totals.mealPitCapExceededCount) })}
                />
                <StatCard
                  density="compact"
                  label={t('kpiChangedLines')}
                  value={f.number(preview.totals.changedLineCount)}
                  hint={t('kpiManualOverridesHint', { count: String(preview.totals.manualOverrideCount) })}
                />
              </StatStrip>

              {/* Preview Table */}
              {preview.rows.length === 0 ? (
                <Empty title={t('previewEmptyTitle')} hint={t('previewEmptyHint')} compact />
              ) : (
                <DataTable
                  stickyFirstCol
                  stacked
                  head={[
                    t('colEmployee'),
                    t('colAttendanceMetrics'),
                    t('colQualification'),
                    t('colAttendanceBonus'),
                    t('colPerDayAllowances'),
                    '',
                  ]}
                  numeric={[3, 4]}
                >
                  {preview.rows.map((row) => {
                    const status = rowQualificationBadge(row);
                    const hasManualOverride =
                      row.attendanceBonusManualOverride || row.allowancesManualOverride;
                    return (
                      <TableRow key={row.lineId} data-testid="hr-attendance-pay-preview-row">
                        <TableCell className="font-medium">
                          <div>{row.employeeName}</div>
                          <div className="text-xs text-muted-foreground">
                            {[row.departmentName, row.homeLocationName].filter(Boolean).join(' · ') ||
                              row.policyName ||
                              '-'}
                          </div>
                        </TableCell>
                        <TableCell data-label={t('colAttendanceMetrics')} className="text-xs tabular-nums">
                          <div>
                            {t('metricsWorkedDays', {
                              worked: row.workedDays,
                              standard: row.standardDays,
                            })}
                          </div>
                          <div className="text-muted-foreground">
                            {t('metricsExceptions', {
                              late: String(row.lateCount),
                              early: String(row.earlyLeaveCount),
                              unpaid: row.unpaidLeaveDays,
                              missing: String(row.missingCheckoutCount),
                            })}
                          </div>
                        </TableCell>
                        <TableCell data-label={t('colQualification')}>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={status.variant} data-testid={`hr-att-pay-status-${status.kind}`}>
                              {t(`qualStatus.${status.kind}`)}
                            </Badge>
                            {row.nearMiss && row.nearMissReason && (
                              <span className="text-xs text-warning">
                                {translateFailReason(row.nearMissReason)}
                              </span>
                            )}
                            {!row.qualified && !row.nearMiss && row.failedReasons.length > 0 && (
                              <span className="text-xs text-muted-foreground">
                                {row.failedReasons.map(translateFailReason).join(', ')}
                              </span>
                            )}
                          </div>
                        </TableCell>
                        <TableCell data-label={t('colAttendanceBonus')} className={NUM}>
                          <div className="font-medium">{f.money(row.computedAttendanceBonus, runCurrency)}</div>
                          {!money(row.attendanceBonusDiff).isZero() && (
                            <div className="text-xs text-muted-foreground">
                              {t('diffLabel', { amount: f.money(row.attendanceBonusDiff, runCurrency) })}
                            </div>
                          )}
                          {row.attendanceBonusManualOverride && (
                            <Badge variant="warning" className="mt-1" data-testid="hr-att-pay-manual-override">
                              {t('manualOverrideBadge')}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell data-label={t('colPerDayAllowances')} className={NUM}>
                          <div className="font-medium">{f.money(row.computedPerDayAllowanceTotal, runCurrency)}</div>
                          {money(row.computedPerDayTaxableTotal).greaterThan(0) && (
                            <div className="text-xs text-muted-foreground">
                              {t('taxSplitCompact', {
                                exempt: f.money(row.computedPerDayTaxExemptTotal, runCurrency),
                                taxable: f.money(row.computedPerDayTaxableTotal, runCurrency),
                              })}
                            </div>
                          )}
                          {row.mealPitCapExceeded && (
                            <Badge variant="warning" className="mt-1" data-testid="hr-att-pay-meal-cap-badge">
                              {t('mealPitCapExceededBadge')}
                            </Badge>
                          )}
                          {row.allowancesManualOverride && (
                            <Badge variant="warning" className="mt-1" data-testid="hr-att-pay-allowance-override">
                              {t('manualOverrideBadge')}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          {isDraft && hasManualOverride && runId && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              loading={syncMut.isPending && syncMut.variables === row.lineId}
                              disabled={!syncConfirmed || syncMut.isPending}
                              onClick={() => syncMut.mutate(row.lineId)}
                              data-testid="hr-attendance-pay-reset-override"
                            >
                              {t('resetManualOverrideBtn')}
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </DataTable>
              )}

              {/* Explicit Human-Confirmed Sync Action */}
              {!isDraft ? (
                <p
                  className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                  data-testid="hr-attendance-pay-locked-notice"
                >
                  {t('syncDisabledLockedNotice')}
                </p>
              ) : (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/20 p-3"
                  data-testid="hr-attendance-pay-sync-bar"
                >
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                    <Checkbox
                      checked={syncConfirmed}
                      onCheckedChange={(checked) => setSyncConfirmed(Boolean(checked))}
                      data-testid="hr-attendance-pay-sync-confirm"
                    />
                    <span>{t('syncConfirmLabel')}</span>
                  </label>
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={syncMut.isPending && syncMut.variables === undefined}
                    disabled={!syncConfirmed || !runId || syncMut.isPending}
                    onClick={() => syncMut.mutate(undefined)}
                    data-testid="hr-attendance-pay-sync-btn"
                  >
                    {t('syncActionBtn')}
                  </Button>
                </div>
              )}

              {syncMut.error && <ErrorText>{errorMessage(syncMut.error)}</ErrorText>}
              {lastSyncResult && (
                <div data-testid="hr-attendance-pay-sync-success">
                  <Notice>
                    {t('syncSuccessNotice', {
                      bonusLines: String(lastSyncResult.syncedAttendanceBonusLines),
                      allowanceLines: String(lastSyncResult.syncedPerDayAllowanceLines),
                      skipped: String(lastSyncResult.skippedManualOverrideLines),
                    })}
                  </Notice>
                </div>
              )}
            </div>
          )}
        </Card>
      )}
    </section>
  );
}
