// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 42 (S42-3, #12352, docs/plan/payroll.md section 44):
// 3-Step Guided Payroll Run Wizard on /hr/payroll for Vietnam (ludy.vn) and Global (ludy.so).
// Step 1: Prepare & Sync (period/legal-entity selector, Stage 41 onboarding blockers, source
//         readiness cards, 1-click idempotent `hr.payroll.guided.syncAll`).
// Step 2: Review & Ly Risk Checks (compact KPI strip with MoM deltas via exact decimal math,
//         4 deterministic llmCost: 0 checks always visible with AI off, optional task-framed
//         metered risk brief `hr.payroll.guided.brief`, searchable/filterable variance table
//         with inline quick-adjust calling `hr.payroll.lines.setInputs`).
// Step 3: Approve, Publish & Pay (compliance flag ack, MFA step-up `hr.payroll.runs.approve`,
//         automatic chain to `hr.payroll.guided.publishPayslips` with idempotent inline retry
//         on partial failure, and VN vs Global payout/accounting handoff bar).
// Strictly obeys #1210 (DESIGN.md 1.1): zero "Ask Ly" / "Hỏi Ly" buttons or coworker chat drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type HrGuidedPayrollCheckCode,
  type HrGuidedPayrollStep,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedBriefResult,
  type HrPayrollGuidedDeterministicCheck,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateResult,
  type HrGuidedSyncStatus,
  type HrPayrollGuidedSyncAllResult,
  type HrPayrollGuidedVarianceRow,
  type HrPayrollInputsInput,
  type HrPayrollVarianceComponentDeltas,
  type HrPayrollVarianceReason,
  type HrRunSheet,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { StepUpPrompt } from '../two-factor.tsx';
import { Empty, ErrorText, LoadError, MoneyText, Notice } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../../lib/api.ts';
import {
  formatHrCanonicalForLocale,
  hrCurrencyMinorUnits,
  normalizeHrCurrency,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrMoney,
} from '../../lib/hr-currency.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_RE = /^\d{1,2}(\.\d)?$/;

function isPlausibleMonth(value: string): boolean {
  if (!MONTH_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  return year >= 2000 && year <= 2100;
}

export const HR_GUIDED_PAYROLL_MODES = ['guided', 'advanced'] as const;
export type HrGuidedPayrollMode = (typeof HR_GUIDED_PAYROLL_MODES)[number];
export type { HrGuidedPayrollStep };

export const HR_GUIDED_VARIANCE_FILTERS = ['all', 'outliers', 'flagged', 'joiners_leavers'] as const;
export type HrGuidedVarianceFilter = (typeof HR_GUIDED_VARIANCE_FILTERS)[number];

export interface HrGuidedPayrollSearchParams {
  mode: HrGuidedPayrollMode | null;
  step: HrGuidedPayrollStep | null;
  runId: string | null;
}

export function resolvePayrollGuidedSearch(search: string): HrGuidedPayrollSearchParams {
  const params = new URLSearchParams(search);
  const rawMode = params.get('mode');
  const rawStep = params.get('step');
  const rawRunId = params.get('runId');

  let step: HrGuidedPayrollStep | null = null;
  if (rawStep === '1') step = 1;
  else if (rawStep === '2') step = 2;
  else if (rawStep === '3') step = 3;

  let mode: HrGuidedPayrollMode | null = null;
  if (rawMode === 'guided' || rawMode === 'advanced') {
    mode = rawMode;
  } else if (step !== null) {
    mode = 'guided';
  }

  const runId = rawRunId && UUID_RE.test(rawRunId.trim()) ? rawRunId.trim() : null;
  return { mode, step, runId };
}

export interface HrGuidedPayrollScopeSearchParams {
  month: string | null;
  legalEntityId: string | null;
}

export function resolvePayrollGuidedScopeSearch(search: string): HrGuidedPayrollScopeSearchParams {
  const params = new URLSearchParams(search);
  const rawMonth = params.get('month')?.trim() ?? '';
  const rawEntity = params.get('legalEntityId')?.trim() ?? '';
  return {
    month: isPlausibleMonth(rawMonth) ? rawMonth : null,
    legalEntityId: UUID_RE.test(rawEntity) ? rawEntity : null,
  };
}

export function resolveDefaultPayrollMode(
  runs: ReadonlyArray<{ month: string; status: string }>,
  currentMonth: string,
): HrGuidedPayrollMode {
  if (runs.some((r) => r.status === 'draft')) return 'guided';
  const currentMonthRuns = runs.filter((r) => r.month === currentMonth);
  if (currentMonthRuns.length === 0) return 'guided';
  if (currentMonthRuns.every((r) => r.status === 'approved' || r.status === 'paid' || r.status === 'closed')) {
    return 'advanced';
  }
  return 'guided';
}

export function isGuidedVarianceOutlier(row: HrPayrollGuidedVarianceRow): boolean {
  if (row.reasons.includes('net_jump_over_20pct') || row.reasons.includes('refused_line')) {
    return true;
  }
  try {
    const priorNet = money(row.priorNet);
    if (priorNet.isZero()) return false;
    const deltaNet = money(row.deltaNet);
    return deltaNet.abs().mul(100).greaterThanOrEqualTo(priorNet.abs().mul(20));
  } catch {
    return false;
  }
}

export function filterGuidedVarianceRows(
  rows: readonly HrPayrollGuidedVarianceRow[],
  filter: HrGuidedVarianceFilter,
  query: string,
): HrPayrollGuidedVarianceRow[] {
  const q = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (filter === 'outliers' && !isGuidedVarianceOutlier(row)) return false;
    if (filter === 'flagged' && row.flags.length === 0 && !row.reasons.includes('refused_line')) {
      return false;
    }
    if (
      filter === 'joiners_leavers' &&
      !row.reasons.includes('new_hire') &&
      !row.reasons.includes('leaver')
    ) {
      return false;
    }
    if (q !== '' && !row.employeeName.toLowerCase().includes(q)) return false;
    return true;
  });
}

export function formatGuidedSignedMoney(
  formatMoney: (value: string | null | undefined, currency?: string) => string,
  value: string,
  currency?: string,
): string {
  const dec = money(value);
  if (dec.isZero()) return formatMoney('0', currency);
  const absStr = toMoney(dec.abs());
  return `${dec.greaterThan(0) ? '+' : '-'}${formatMoney(absStr, currency)}`;
}

export function formatGuidedSignedPercent(deltaPercent: string | null): string | null {
  if (deltaPercent === null) return null;
  const dec = money(deltaPercent);
  if (dec.isZero()) return '0.0%';
  return dec.isNegative() ? `${deltaPercent}%` : `+${deltaPercent}%`;
}

export function buildEmployeesMissingDocsHref(orgSlug: string | undefined): string {
  const trimmed = orgSlug?.trim() ?? '';
  if (trimmed !== '') {
    return `/${encodeURIComponent(trimmed)}/hr/employees?missing=payroll_blocking`;
  }
  return '/hr/employees?missing=payroll_blocking';
}

export function buildScheduledPayChangesHref(orgSlug: string | undefined): string {
  const trimmed = orgSlug?.trim() ?? '';
  if (trimmed !== '') {
    return `/${encodeURIComponent(trimmed)}/hr/employees?tab=directory&filter=scheduled_changes`;
  }
  return '/hr/employees?tab=directory&filter=scheduled_changes';
}

function isConflictStatusError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; code?: unknown };
  if (e.code === 'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE') return false;
  return (
    e.status === 409 ||
    e.code === 'CONFLICT' ||
    e.code === 'HR_RUN_CHANGED' ||
    e.code === 'HR_RUN_FROZEN' ||
    e.code === 'HR_RUN_NOT_DRAFT' ||
    e.code === 'HR_RUN_NOT_APPROVED'
  );
}

const CHECK_ORDER: Record<HrGuidedPayrollCheckCode, number> = {
  guided_unsynced_inputs: 0,
  guided_onboarding_payroll_blockers: 1,
  guided_variance_outlier: 2,
  guided_compliance_blockers: 3,
};

const COMPONENT_KEYS: ReadonlyArray<keyof HrPayrollVarianceComponentDeltas> = [
  'baseWage',
  'allowances',
  'overtimeAndNight',
  'bonusAndRetro',
  'leaveAndBhxhReduction',
  'pitAndInsurance',
  'deductionsAndAdvance',
];

const REASON_BADGE_VARIANT: Record<
  HrPayrollVarianceReason,
  'success' | 'destructive' | 'warning' | 'secondary' | 'brand'
> = {
  new_hire: 'success',
  leaver: 'destructive',
  probation_end: 'warning',
  base_wage_change: 'brand',
  overtime_change: 'secondary',
  bonus_or_retro: 'secondary',
  leave_or_bhxh: 'warning',
  deduction_or_advance: 'secondary',
  net_jump_over_20pct: 'destructive',
  refused_line: 'destructive',
};

function checkBadgeVariant(
  check: HrPayrollGuidedDeterministicCheck,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (check.count === 0) return 'success';
  if (check.severity === 'block') return 'destructive';
  if (check.severity === 'warn') return 'warning';
  return 'secondary';
}

function syncStatusVariant(status: HrGuidedSyncStatus): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (status === 'synced') return 'success';
  if (status === 'blocked') return 'destructive';
  if (status === 'skipped') return 'warning';
  return 'secondary';
}

function deltaToneClass(value: string): string {
  const dec = money(value);
  if (dec.greaterThan(0)) return 'text-success';
  if (dec.isNegative()) return 'text-destructive';
  return 'text-muted-foreground';
}

function normalizeQuickNumericInput(value: string): string {
  return value.replace(',', '.');
}

export interface QuickAdjustFormValues {
  bonus: string;
  unpaidLeaveDays: string;
  advance: string;
  retroPay: string;
  offsetDeduction: string;
}

export function buildQuickAdjustInputsPayload(
  existingInputs: Record<string, unknown>,
  values: QuickAdjustFormValues,
  initial: QuickAdjustFormValues,
  currency: string,
  locale: Locale,
): HrPayrollInputsInput | null {
  if (!DAY_RE.test(values.unpaidLeaveDays.trim())) return null;
  const resolveMoneyField = (
    key: 'bonus' | 'advance' | 'retroPay' | 'offsetDeduction',
  ): string | null => {
    if (values[key] === initial[key]) {
      const existing = existingInputs[key];
      return typeof existing === 'string' && existing !== '' ? existing : '0';
    }
    const parsed = normalizeHrCurrencyInput(values[key], currency, locale);
    return parsed === '' ? null : parsed;
  };
  const bonus = resolveMoneyField('bonus');
  const advance = resolveMoneyField('advance');
  const retroPay = resolveMoneyField('retroPay');
  const offsetDeduction = resolveMoneyField('offsetDeduction');
  if (bonus === null || advance === null || retroPay === null || offsetDeduction === null) {
    return null;
  }

  const next: Record<string, unknown> = { ...existingInputs };
  next.bonus = bonus;
  const unpaidChanged = values.unpaidLeaveDays.trim() !== initial.unpaidLeaveDays.trim();
  const existingUnpaid = existingInputs.unpaidLeaveDays;
  next.unpaidLeaveDays = unpaidChanged
    ? values.unpaidLeaveDays.trim()
    : typeof existingUnpaid === 'string' && existingUnpaid !== ''
      ? existingUnpaid
      : '0';
  if (unpaidChanged) {
    next.unpaidLeaveFromLedger = false;
    next.unpaidLeaveManualOverride = true;
  }
  next.advance = advance;
  if (values.advance !== initial.advance) {
    next.advanceFromRequests = false;
  }
  next.retroPay = retroPay;
  if (values.retroPay !== initial.retroPay) {
    next.retroPayFromAdjustments = false;
  }
  next.offsetDeduction = offsetDeduction;
  if (values.offsetDeduction !== initial.offsetDeduction) {
    next.offsetFromAdjustments = false;
  }
  return next as HrPayrollInputsInput;
}

export interface HrGuidedPayrollWizardProps {
  orgSlug?: string | undefined;
  legalEntities?: ReadonlyArray<{ id: string; name: string }> | undefined;
  initialStep?: HrGuidedPayrollStep | null | undefined;
  initialRunId?: string | null | undefined;
  initialMonth?: string | null | undefined;
  initialLegalEntityId?: string | null | undefined;
  isGlobalOrg?: boolean | undefined;
  orgCurrency?: string | undefined;
  isOwnerOrAdmin?: boolean | undefined;
  onOpenDeductionRules?: ((scope?: { legalEntityId?: string; currency?: string }) => void) | undefined;
  onSwitchToAdvanced?: ((opts?: { runId?: string | null; anchor?: string | null }) => void) | undefined;
  onStepChange?: ((step: HrGuidedPayrollStep, runId: string | null) => void) | undefined;
  onScopeChange?: ((runId: string | null) => void) | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
  onDataChanged?: (() => Promise<void> | void) | undefined;
  /** Optional overrides for SSR and unit tests. */
  stateOverride?: HrPayrollGuidedStateResult | undefined;
  aiStatusOverride?: HrPayrollGuidedAiStatusResult | undefined;
  briefOverride?: HrPayrollGuidedBriefResult | undefined;
  sheetOverride?: HrRunSheet | undefined;
  errorOverride?: unknown;
}

export function HrGuidedPayrollWizard({
  orgSlug = '',
  legalEntities = [],
  initialStep = null,
  initialRunId = null,
  initialMonth = null,
  initialLegalEntityId = null,
  isGlobalOrg = false,
  orgCurrency,
  isOwnerOrAdmin = false,
  onOpenDeductionRules,
  onSwitchToAdvanced,
  onStepChange,
  onScopeChange,
  onPendingChange,
  onDataChanged,
  stateOverride,
  aiStatusOverride,
  briefOverride,
  sheetOverride,
  errorOverride,
}: HrGuidedPayrollWizardProps) {
  const t = useTranslations('hrPayroll.guided');
  const tPayroll = useTranslations('hrPayroll');
  const f = useFormat();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const uid = useId();

  const [selectedRunId, setSelectedRunId] = useState<string | null>(initialRunId);
  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    stateOverride?.month ??
    (initialMonth && isPlausibleMonth(initialMonth) ? initialMonth : vietnamToday().slice(0, 7)),
  );
  const [monthDraft, setMonthDraft] = useState<string | null>(null);
  const [selectedLegalEntityId, setSelectedLegalEntityId] = useState<string>(
    () =>
      stateOverride?.legalEntityId ??
      (initialLegalEntityId && UUID_RE.test(initialLegalEntityId)
        ? initialLegalEntityId
        : legalEntities[0]?.id ?? ''),
  );
  const scopeTokenRef = useRef(0);
  const [userStep, setUserStep] = useState<HrGuidedPayrollStep | null>(initialStep);
  const [announcement, setAnnouncement] = useState('');

  // Step 1 state
  const [syncResult, setSyncResult] = useState<HrPayrollGuidedSyncAllResult | null>(null);
  const [syncConflictError, setSyncConflictError] = useState(false);

  // Step 2 state
  const [brief, setBrief] = useState<HrPayrollGuidedBriefResult | null>(briefOverride ?? null);
  const [varianceSearch, setVarianceSearch] = useState('');
  const deferredVarianceSearch = useDeferredValue(varianceSearch);
  const [varianceFilter, setVarianceFilter] = useState<HrGuidedVarianceFilter>('all');
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const editingLineIdRef = useRef<string | null>(null);
  const [quickForm, setQuickForm] = useState<QuickAdjustFormValues | null>(null);
  const [quickInitial, setQuickInitial] = useState<QuickAdjustFormValues | null>(null);
  const [quickInvalid, setQuickInvalid] = useState(false);
  const quickInitKeyRef = useRef<string | null>(null);

  // Step 3 state
  const [acceptFlags, setAcceptFlags] = useState(false);
  const [autoPublish, setAutoPublish] = useState(true);
  const [publishReceipts, setPublishReceipts] = useState(true);
  const [sendEmails, setSendEmails] = useState(false);
  const [notifyChat, setNotifyChat] = useState(false);
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const stepUpCancelledRef = useRef(false);
  useEffect(() => {
    stepUpCancelledRef.current = false;
    return () => {
      stepUpCancelledRef.current = true;
    };
  }, []);
  const [approveConflictError, setApproveConflictError] = useState(false);
  const [retryPublishRunId, setRetryPublishRunId] = useState<string | null>(null);
  const [publishResult, setPublishResult] = useState<HrPayrollGuidedPublishPayslipsResult | null>(null);

  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const stepTabRefs = useRef<Record<HrGuidedPayrollStep, HTMLButtonElement | null>>({
    1: null,
    2: null,
    3: null,
  });
  const shouldFocusStepHeadingRef = useRef(false);

  const stateInput = useMemo(() => {
    if (selectedRunId) {
      return { runId: selectedRunId };
    }
    return {
      ...(MONTH_RE.test(selectedMonth) ? { month: selectedMonth } : {}),
      ...(selectedLegalEntityId ? { legalEntityId: selectedLegalEntityId } : {}),
    };
  }, [selectedLegalEntityId, selectedMonth, selectedRunId]);

  const stateQ = useQuery({
    ...orpc.hr.payroll.guided.state.queryOptions({ input: stateInput }),
    enabled: stateOverride === undefined && errorOverride === undefined,
    ...ONCE,
  });

  const data = stateOverride ?? stateQ.data;
  const activeError = errorOverride ?? stateQ.error;
  const activeStep: HrGuidedPayrollStep = userStep ?? data?.recommendedStep ?? 1;
  const runMeta = data?.inputs.run;
  const activeRunId = runMeta?.runId ?? selectedRunId;
  const effectiveMonth = data?.month ?? selectedMonth;
  const effectiveLegalEntityId = data?.legalEntityId ?? selectedLegalEntityId;
  const isGlobal = data ? data.inputs.run.localizationPack === 'global' : isGlobalOrg;
  const runCurrency = normalizeHrCurrency(runMeta?.currency ?? orgCurrency);
  const hrMoney = useHrMoney(runCurrency);
  const minorUnits = hrCurrencyMinorUnits(runCurrency);
  const isDraft = runMeta?.status === 'draft';
  const isFinalized =
    runMeta?.status === 'approved' || runMeta?.status === 'paid' || runMeta?.status === 'closed';
  const effectiveNotifyChat =
    notifyChat && (data?.finalize.payslips.chat.enabledChannelsCount ?? 0) > 0;

  const aiStatusQ = useQuery({
    ...orpc.hr.payroll.guided.aiStatus.queryOptions({ input: {} }),
    enabled:
      aiStatusOverride === undefined &&
      errorOverride === undefined &&
      Boolean(data) &&
      activeStep === 2,
    ...ONCE,
  });
  const aiStatus = aiStatusOverride ?? aiStatusQ.data;

  const sheetQ = useQuery({
    ...orpc.hr.payroll.runs.sheet.queryOptions({ input: { runId: activeRunId ?? '' } }),
    enabled:
      sheetOverride === undefined &&
      editingLineId !== null &&
      Boolean(activeRunId) &&
      activeStep === 2,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const sheetData = sheetOverride ?? sheetQ.data;
  const sheetLoading = sheetOverride === undefined && (sheetQ.isPending || sheetQ.isFetching);
  const sheetLoadError = sheetOverride === undefined ? sheetQ.error : null;

  const invalidateAll = useCallback(async () => {
    if (onDataChanged) {
      await onDataChanged();
      return;
    }
    await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
  }, [onDataChanged]);

  // Populate inline quick-adjust form once per opened line from fresh sheet data (never overwrite user edits)
  useEffect(() => {
    if (!editingLineId || !sheetData || sheetLoading || sheetLoadError) return;
    if (quickInitKeyRef.current === editingLineId) return;
    const line = sheetData.lines.find((l) => l.id === editingLineId);
    if (!line) return;
    const raw = line.inputs as Record<string, unknown>;
    const strVal = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : '0');
    const init: QuickAdjustFormValues = {
      bonus: formatHrCanonicalForLocale(strVal('bonus'), locale, runCurrency),
      unpaidLeaveDays: strVal('unpaidLeaveDays'),
      advance: formatHrCanonicalForLocale(strVal('advance'), locale, runCurrency),
      retroPay: formatHrCanonicalForLocale(strVal('retroPay'), locale, runCurrency),
      offsetDeduction: formatHrCanonicalForLocale(strVal('offsetDeduction'), locale, runCurrency),
    };
    quickInitKeyRef.current = editingLineId;
    setQuickInitial(init);
    setQuickForm(init);
    setQuickInvalid(false);
  }, [editingLineId, locale, runCurrency, sheetData, sheetLoadError, sheetLoading]);

  // Focus step heading only on user-initiated step transitions (never steal focus on first render)
  useEffect(() => {
    if (!shouldFocusStepHeadingRef.current) return;
    shouldFocusStepHeadingRef.current = false;
    stepHeadingRef.current?.focus();
  }, [activeStep]);

  const navigateStep = useCallback(
    (nextStep: HrGuidedPayrollStep, focusHeading = true) => {
      shouldFocusStepHeadingRef.current = focusHeading;
      setUserStep(nextStep);
      const stepTitle =
        nextStep === 1
          ? t('stepper.step1Title')
          : nextStep === 2
            ? t('stepper.step2Title')
            : t('stepper.step3Title');
      setAnnouncement(t('stepper.announcedStep', { step: String(nextStep), title: stepTitle }));
      onStepChange?.(nextStep, activeRunId ?? null);
    },
    [activeRunId, onStepChange, t],
  );

  const handleStepKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, step: HrGuidedPayrollStep) => {
      let target: HrGuidedPayrollStep | null = null;
      if (e.key === 'ArrowRight') {
        target = step === 3 ? 1 : ((step + 1) as HrGuidedPayrollStep);
      } else if (e.key === 'ArrowLeft') {
        target = step === 1 ? 3 : ((step - 1) as HrGuidedPayrollStep);
      } else if (e.key === 'Home') {
        target = 1;
      } else if (e.key === 'End') {
        target = 3;
      }
      if (target !== null) {
        e.preventDefault();
        navigateStep(target, false);
        stepTabRefs.current[target]?.focus();
      }
    },
    [navigateStep],
  );

  // Mutations (each captures scopeTokenRef so late completions after a scope change never mutate the new scope)
  const openDraftMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.runs.open({
        month: effectiveMonth,
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
      }),
    onMutate: () => {
      if (userStep === null) setUserStep(activeStep);
      return { token: scopeTokenRef.current, month: effectiveMonth };
    },
    onSuccess: async (res, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) {
        await invalidateAll();
        return;
      }
      setSelectedRunId(res.runId);
      setMonthDraft(null);
      setSyncResult(null);
      setSyncConflictError(false);
      onScopeChange?.(res.runId);
      toast(t('step1.openDraftToast', { month: ctx.month }));
      await invalidateAll();
    },
  });

  const syncAllMut = useMutation({
    mutationFn: () => {
      if (activeRunId && isDraft) {
        return client.hr.payroll.guided.syncAll({ runId: activeRunId });
      }
      return client.hr.payroll.guided.syncAll({
        month: effectiveMonth,
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        openIfMissing: true,
      });
    },
    onMutate: () => {
      if (userStep === null) setUserStep(activeStep);
      setSyncConflictError(false);
      return { token: scopeTokenRef.current };
    },
    onSuccess: async (res, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) {
        await invalidateAll();
        return;
      }
      quickInitKeyRef.current = null;
      editingLineIdRef.current = null;
      setEditingLineId(null);
      setQuickForm(null);
      setQuickInitial(null);
      setQuickInvalid(false);
      setSelectedRunId(res.runId);
      setMonthDraft(null);
      setSyncResult(res);
      setAcceptFlags(false);
      setBrief(null);
      onScopeChange?.(res.runId);
      setAnnouncement(t('step1.syncResultTitle', { updated: String(res.totalUpdatedLines) }));
      await invalidateAll();
    },
    onError: async (err, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) return;
      if (isConflictStatusError(err)) {
        setSyncConflictError(true);
        await invalidateAll();
      }
    },
  });

  const briefMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.guided.brief({
        ...(activeRunId
          ? { runId: activeRunId }
          : {
              month: effectiveMonth,
              ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
            }),
        lang: locale,
      }),
    onMutate: () => ({ token: scopeTokenRef.current }),
    onSuccess: (res, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) return;
      setBrief(res);
    },
  });

  const quickAdjustMut = useMutation({
    mutationFn: async (args: { lineId: string; employeeName: string; inputs: HrPayrollInputsInput }) => {
      await client.hr.payroll.lines.setInputs({ lineId: args.lineId, inputs: args.inputs });
      return args.employeeName;
    },
    onMutate: () => {
      if (userStep === null) setUserStep(activeStep);
      return { token: scopeTokenRef.current };
    },
    onSuccess: async (employeeName, vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) {
        await invalidateAll();
        return;
      }
      if (editingLineIdRef.current === vars.lineId) {
        quickInitKeyRef.current = null;
        editingLineIdRef.current = null;
        setEditingLineId(null);
        setQuickForm(null);
        setQuickInitial(null);
        setQuickInvalid(false);
      }
      setAcceptFlags(false);
      setBrief(null);
      const msg = t('step2.quickAdjustSavedToast', { name: employeeName });
      toast(msg);
      setAnnouncement(msg);
      await invalidateAll();
    },
  });

  const publishMut = useMutation({
    mutationFn: (targetRunId: string) =>
      client.hr.payroll.guided.publishPayslips({
        runId: targetRunId,
        publishReceipts,
        sendEmails,
        notifyChat: effectiveNotifyChat,
      }),
    onMutate: () => ({ token: scopeTokenRef.current }),
    onSuccess: async (res, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) {
        await invalidateAll();
        return;
      }
      setPublishResult(res);
      setRetryPublishRunId(null);
      const msg = t('step3.publishedToast');
      toast(msg);
      setAnnouncement(msg);
      await invalidateAll();
    },
  });

  const approveMut = useMutation({
    mutationFn: async (args: { runId: string; fingerprint: string; acceptFlags: boolean }) => {
      await client.hr.payroll.runs.approve({
        runId: args.runId,
        fingerprint: args.fingerprint,
        acceptFlags: args.acceptFlags,
      });
      return args.runId;
    },
    onMutate: () => {
      if (userStep === null) setUserStep(activeStep);
      setApproveConflictError(false);
      return { token: scopeTokenRef.current, month: effectiveMonth };
    },
    onSuccess: async (approvedRunId, _vars, ctx) => {
      const sameScope = ctx?.token === scopeTokenRef.current;
      if (!sameScope) {
        await invalidateAll();
        return;
      }
      setStepUpOpen(false);
      toast(t('step3.approvedToast', { month: ctx.month }));
      if (autoPublish && (publishReceipts || sendEmails || effectiveNotifyChat)) {
        try {
          await publishMut.mutateAsync(approvedRunId);
        } catch {
          // Approve already succeeded and froze the run: always notify and surface inline idempotent retry.
          toast(t('step3.publishPartialErrorTitle'), 'error');
          if (ctx?.token === scopeTokenRef.current) {
            setRetryPublishRunId(approvedRunId);
          }
          await invalidateAll();
        }
      } else {
        await invalidateAll();
      }
    },
    onError: async (err, _vars, ctx) => {
      if (ctx?.token !== scopeTokenRef.current) return;
      if (isStepUpRequired(err)) {
        stepUpCancelledRef.current = false;
        setStepUpOpen(true);
        return;
      }
      if (isConflictStatusError(err)) {
        setAcceptFlags(false);
        setApproveConflictError(true);
        await invalidateAll();
        return;
      }
      if (
        err &&
        typeof err === 'object' &&
        (err as { code?: unknown }).code === 'HR_PAYROLL_SCHEDULED_PAY_CHANGES_DUE'
      ) {
        setAcceptFlags(false);
        await invalidateAll();
      }
    },
  });

  const anyMutationPending =
    openDraftMut.isPending ||
    syncAllMut.isPending ||
    briefMut.isPending ||
    quickAdjustMut.isPending ||
    approveMut.isPending ||
    publishMut.isPending;

  useEffect(() => {
    onPendingChange?.(anyMutationPending);
    return () => {
      onPendingChange?.(false);
    };
  }, [anyMutationPending, onPendingChange]);

  // Computed Step 2 lists & counts
  const sortedChecks = useMemo(
    () =>
      [...(data?.variance.checks ?? [])].sort(
        (a, b) => CHECK_ORDER[a.code] - CHECK_ORDER[b.code],
      ),
    [data?.variance.checks],
  );

  const allVarianceRows = data?.variance.rows ?? [];
  const varianceCounts = useMemo(() => {
    let outliers = 0;
    let flagged = 0;
    let joinersLeavers = 0;
    for (const row of allVarianceRows) {
      if (isGuidedVarianceOutlier(row)) outliers += 1;
      if (row.flags.length > 0 || row.reasons.includes('refused_line')) flagged += 1;
      if (row.reasons.includes('new_hire') || row.reasons.includes('leaver')) joinersLeavers += 1;
    }
    return {
      all: allVarianceRows.length,
      outliers,
      flagged,
      joinersLeavers,
    };
  }, [allVarianceRows]);

  const filteredVarianceRows = useMemo(
    () => filterGuidedVarianceRows(allVarianceRows, varianceFilter, deferredVarianceSearch),
    [allVarianceRows, deferredVarianceSearch, varianceFilter],
  );

  const resetScopeTransientState = () => {
    scopeTokenRef.current += 1;
    quickInitKeyRef.current = null;
    setUserStep(null);
    setSyncResult(null);
    setSyncConflictError(false);
    setBrief(null);
    editingLineIdRef.current = null;
    setEditingLineId(null);
    setQuickForm(null);
    setQuickInitial(null);
    setQuickInvalid(false);
    setAcceptFlags(false);
    stepUpCancelledRef.current = true;
    setStepUpOpen(false);
    setApproveConflictError(false);
    setRetryPublishRunId(null);
    setPublishResult(null);
    openDraftMut.reset();
    syncAllMut.reset();
    briefMut.reset();
    quickAdjustMut.reset();
    approveMut.reset();
    publishMut.reset();
  };

  const handleMonthChange = (rawMonth: string) => {
    if (anyMutationPending) return;
    if (!isPlausibleMonth(rawMonth)) {
      setMonthDraft(rawMonth);
      return;
    }
    setMonthDraft(null);
    if (data?.legalEntityId) {
      setSelectedLegalEntityId(data.legalEntityId);
    }
    setSelectedMonth(rawMonth);
    setSelectedRunId(null);
    resetScopeTransientState();
    onScopeChange?.(null);
  };

  const handleEntityChange = (nextEntityId: string) => {
    if (anyMutationPending) return;
    setMonthDraft(null);
    if (data?.month) {
      setSelectedMonth(data.month);
    }
    setSelectedLegalEntityId(nextEntityId);
    setSelectedRunId(null);
    resetScopeTransientState();
    onScopeChange?.(null);
  };

  const handleApproveClick = () => {
    if (!activeRunId || !runMeta?.fingerprint || approveMut.isPending || publishMut.isPending) return;
    approveMut.mutate({
      runId: activeRunId,
      fingerprint: runMeta.fingerprint,
      acceptFlags,
    });
  };

  const employeesMissingHref = buildEmployeesMissingDocsHref(orgSlug);
  const scheduledPayChangesHref = buildScheduledPayChangesHref(orgSlug);

  // Scoped transient results: only render if matching the currently active run
  const visibleSyncResult =
    syncResult !== null && (!activeRunId || syncResult.runId === activeRunId) ? syncResult : null;
  const visibleBrief =
    brief !== null && (!activeRunId || brief.runId === activeRunId) ? brief : null;
  const activeRetryPublishRunId =
    retryPublishRunId !== null && (!activeRunId || retryPublishRunId === activeRunId)
      ? retryPublishRunId
      : null;
  const visiblePublishResult =
    publishResult !== null && (!activeRunId || publishResult.runId === activeRunId)
      ? publishResult
      : null;

  // Combined VN Employee SI + PIT KPI figure via exact decimal math
  const combinedVnDeductionsCurrent = data
    ? toMoney(
        money(data.variance.totals.employeeInsurance.current).plus(money(data.variance.totals.pit.current)),
      )
    : '0';
  const combinedVnDeductionsDelta = data
    ? toMoney(
        money(data.variance.totals.employeeInsurance.deltaAmount).plus(
          money(data.variance.totals.pit.deltaAmount),
        ),
      )
    : '0';
  const combinedVnDeductionsBaseline = data
    ? money(data.variance.totals.employeeInsurance.baseline).plus(
        money(data.variance.totals.pit.baseline),
      )
    : money('0');
  const combinedVnDeductionsPct = combinedVnDeductionsBaseline.isZero()
    ? null
    : money(combinedVnDeductionsDelta).div(combinedVnDeductionsBaseline).mul(100).toFixed(1);

  const hasStaleRefreshError = stateOverride === undefined && Boolean(data) && Boolean(stateQ.error);
  const anyChannelSelected = publishReceipts || sendEmails || effectiveNotifyChat;
  const approveDisabled =
    !data?.finalize.canApprove ||
    (data.finalize.requiresFlagAck && !acceptFlags) ||
    !runMeta?.fingerprint ||
    hasStaleRefreshError ||
    approveMut.isPending ||
    publishMut.isPending;

  const steps: ReadonlyArray<{ num: HrGuidedPayrollStep; title: string; hint: string }> = [
    { num: 1, title: t('stepper.step1Title'), hint: t('stepper.step1Hint') },
    { num: 2, title: t('stepper.step2Title'), hint: t('stepper.step2Hint') },
    { num: 3, title: t('stepper.step3Title'), hint: t('stepper.step3Hint') },
  ];

  const isLoadingBody = !data && stateQ.isPending && errorOverride === undefined;
  const isErrorBody = !data && Boolean(activeError);

  return (
    <Card
      padding="md"
      className="mb-6 block space-y-5"
      aria-labelledby={`${uid}-wizard-title`}
      data-testid="hr-guided-payroll-wizard"
    >
      <p className="sr-only" aria-live="polite" data-testid="hr-guided-live-region">
        {announcement}
      </p>

      {/* Wizard Header (always mounted so period/entity controls never lose focus or disappear on error) */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={`${uid}-wizard-title`} className="text-lg font-semibold text-foreground">
              {t('title')}
            </h2>
            {runMeta && (
              <Badge
                variant={
                  runMeta.status === 'approved' || runMeta.status === 'paid' || runMeta.status === 'closed'
                    ? 'brand'
                    : runMeta.status === 'draft'
                      ? 'secondary'
                      : 'outline'
                }
                data-testid="hr-guided-run-status-badge"
              >
                {t(`runStatus.${runMeta.status}`)}
              </Badge>
            )}
            {isGlobal && (
              <Badge variant="outline" data-testid="hr-guided-global-badge">
                {t('globalModeBadge')}
              </Badge>
            )}
            {runMeta && (
              <Badge variant="outline" data-testid="hr-guided-currency-badge">
                {t('currencyBadge', { currency: runCurrency, decimals: String(minorUnits) })}
              </Badge>
            )}
            {runMeta && runMeta.headcount > 0 && (
              <Badge variant="secondary" data-testid="hr-guided-headcount-badge">
                {t('headcountBadge', { count: String(runMeta.headcount) })}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {isGlobal ? t('subtitleGlobal') : t('subtitleVn')}
          </p>
        </div>

        {onSwitchToAdvanced && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={anyMutationPending}
            onClick={() => onSwitchToAdvanced({ runId: activeRunId })}
            data-testid="hr-guided-open-advanced-btn"
          >
            {t('openAdvancedBtn')}
          </Button>
        )}
      </div>

      {/* Period & Legal Entity Bar (always mounted; disabled while any mutation is in flight) */}
      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/20 p-3">
        <div className="space-y-1">
          <Label htmlFor={`${uid}-month`} className="text-xs text-muted-foreground">
            {t('monthLabel')}
          </Label>
          <Input
            id={`${uid}-month`}
            type="month"
            value={monthDraft ?? (selectedRunId && data ? data.month : selectedMonth)}
            disabled={anyMutationPending}
            onChange={(e) => handleMonthChange(e.target.value)}
            onBlur={() => setMonthDraft(null)}
            className={cn(PHONE_TARGET, 'w-44')}
            data-testid="hr-guided-month-input"
          />
        </div>
        {legalEntities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor={`${uid}-entity`} className="text-xs text-muted-foreground">
              {t('legalEntityLabel')}
            </Label>
            <NativeSelect
              id={`${uid}-entity`}
              value={data?.legalEntityId ?? selectedLegalEntityId}
              disabled={anyMutationPending}
              onChange={(e) => handleEntityChange(e.target.value)}
              className={PHONE_SELECT}
              data-testid="hr-guided-entity-select"
            >
              {legalEntities.map((le) => (
                <NativeSelectOption key={le.id} value={le.id}>
                  {le.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {data && (
          <div className="ml-auto text-xs text-muted-foreground" data-testid="hr-guided-employer-name">
            {data.employerName}
          </div>
        )}
      </div>

      {isLoadingBody ? (
        <div className="space-y-4" data-testid="hr-guided-payroll-loading">
          <div className="grid gap-3 sm:grid-cols-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
          <Skeleton className="h-32 w-full" />
        </div>
      ) : isErrorBody ? (
        <div data-testid="hr-guided-payroll-error">
          <LoadError
            error={activeError}
            refetch={() => void stateQ.refetch()}
            isFetching={stateQ.isFetching}
          />
        </div>
      ) : data && runMeta ? (
        <>
          {hasStaleRefreshError && (
            <div data-testid="hr-guided-refresh-error">
              <LoadError
                error={stateQ.error}
                refetch={() => void stateQ.refetch()}
                isFetching={stateQ.isFetching}
              />
            </div>
          )}

          {/* Accessible 3-Step Horizontal Stepper */}
      <nav aria-label={t('stepper.ariaLabel')} data-testid="hr-guided-stepper">
        <ol role="tablist" className="grid gap-2 sm:grid-cols-3">
          {steps.map((s) => {
            const isCurrent = activeStep === s.num;
            const isRecommended = data.recommendedStep === s.num;
            return (
              <li key={s.num} role="presentation" className="min-w-0">
                <button
                  ref={(el) => {
                    stepTabRefs.current[s.num] = el;
                  }}
                  type="button"
                  role="tab"
                  id={`${uid}-step-tab-${s.num}`}
                  aria-selected={isCurrent}
                  aria-current={isCurrent ? 'step' : undefined}
                  aria-controls={`${uid}-step-panel-${s.num}`}
                  tabIndex={isCurrent ? 0 : -1}
                  onClick={() => navigateStep(s.num)}
                  onKeyDown={(e) => handleStepKeyDown(e, s.num)}
                  className={cn(
                    PHONE_TARGET,
                    'flex w-full flex-col items-start gap-0.5 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isCurrent
                      ? 'border-primary bg-primary/10 text-foreground'
                      : 'border-border bg-card text-muted-foreground hover:bg-muted/40 hover:text-foreground',
                  )}
                  data-testid={`hr-guided-step-tab-${s.num}`}
                >
                  <span className="flex w-full items-center justify-between gap-2 text-xs font-medium">
                    <span>{t('stepper.stepLabel', { step: String(s.num) })}</span>
                    {isRecommended && (
                      <Badge variant="brand" className="text-xs">
                        {t('stepper.recommendedBadge')}
                      </Badge>
                    )}
                  </span>
                  <span className="text-sm font-semibold text-foreground">{s.title}</span>
                  <span className="text-xs text-muted-foreground">{s.hint}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      {/* ===================================================================
          STEP 1: PREPARE & SYNC
         =================================================================== */}
      {activeStep === 1 && (
        <section
          id={`${uid}-step-panel-1`}
          role="tabpanel"
          aria-labelledby={`${uid}-step-tab-1`}
          className="space-y-4"
          data-testid="hr-guided-step1-panel"
        >
          <h3
            ref={stepHeadingRef}
            tabIndex={-1}
            className="text-base font-semibold text-foreground outline-none"
          >
            {t('step1.heading')}
          </h3>

          {/* Missing run callout (informational container without role="alert" so nested ErrorText is valid) */}
          {runMeta.status === 'missing' && (
            <div
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
              data-testid="hr-guided-missing-run-callout"
            >
              <h4 className="text-sm font-semibold text-foreground">
                {t('step1.missingRunTitle', { month: data.month })}
              </h4>
              <p className="text-sm text-muted-foreground">{t('step1.missingRunHint')}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={openDraftMut.isPending}
                  disabled={openDraftMut.isPending || syncAllMut.isPending}
                  onClick={() => openDraftMut.mutate()}
                  data-testid="hr-guided-open-draft-btn"
                >
                  {t('step1.openDraftBtn')}
                </Button>
              </div>
              {openDraftMut.error && <ErrorText>{errorMessage(openDraftMut.error)}</ErrorText>}
            </div>
          )}

          {/* Due Scheduled Pay Changes Blocker Callout */}
          {data.inputs.sources.scheduledPayChangesDue > 0 && (
            <Alert variant="destructive" data-testid="hr-guided-scheduled-pay-changes-due">
              <AlertTitle>
                {t('step1.scheduledPayChangesDueTitle', {
                  count: String(data.inputs.sources.scheduledPayChangesDue),
                })}
              </AlertTitle>
              <AlertDescription className="space-y-3">
                <p className="text-xs">
                  {t('step1.scheduledPayChangesDueHint', {
                    count: String(data.inputs.sources.scheduledPayChangesDue),
                    month: data.month,
                  })}
                </p>
                <a
                  href={scheduledPayChangesHref}
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                  data-testid="hr-guided-scheduled-pay-changes-link"
                >
                  {t('step1.scheduledPayChangesDueActionLink')}
                </a>
              </AlertDescription>
            </Alert>
          )}

          {/* Stage 41 Onboarding Payroll Blockers Callout */}
          {data.inputs.onboardingBlockersTotal > 0 && (
            <div
              className="space-y-3 rounded-lg border border-warning/40 bg-warning/10 p-4"
              data-testid="hr-guided-onboarding-blockers"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <h4 className="text-sm font-semibold text-foreground">
                    {t('step1.blockersTitle', { count: String(data.inputs.onboardingBlockersTotal) })}
                  </h4>
                  <p className="text-xs text-muted-foreground">{t('step1.blockersHint')}</p>
                </div>
                <a
                  href={employeesMissingHref}
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                  data-testid="hr-guided-blockers-employees-link"
                >
                  {t('step1.blockersActionLink')}
                </a>
              </div>

              <ul className="space-y-2" data-testid="hr-guided-onboarding-blockers-list">
                {data.inputs.onboardingBlockers.map((blocker) => {
                  const visibleMissing = isGlobal
                    ? blocker.payrollBlockingMissing.filter((k) => k !== 'insuranceNumber')
                    : blocker.payrollBlockingMissing;
                  if (visibleMissing.length === 0) return null;
                  return (
                    <li
                      key={blocker.employeeId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm"
                    >
                      <span className="font-medium text-foreground">{blocker.displayName}</span>
                      <div className="flex flex-wrap gap-1.5">
                        {visibleMissing.map((fieldKey) => (
                          <Badge key={fieldKey} variant="warning">
                            {isGlobal
                              ? t(`step1.blockerFieldsGlobal.${fieldKey}`)
                              : t(`step1.blockerFieldsVn.${fieldKey}`)}
                          </Badge>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>

              {data.inputs.onboardingBlockersTruncated && (
                <p className="text-xs text-muted-foreground">
                  {t('step1.blockersTruncated', {
                    shown: String(data.inputs.onboardingBlockers.length),
                    total: String(data.inputs.onboardingBlockersTotal),
                  })}
                </p>
              )}
            </div>
          )}

          {/* Source Readiness Summary Grid */}
          <div className="space-y-2">
            <h4 className="text-sm font-medium text-foreground">{t('step1.sourcesHeading')}</h4>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="hr-guided-sources-grid">
              {/* Timesheet */}
              <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-timesheet">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t('step1.sourceTimesheet')}</span>
                  <Badge
                    variant={
                      data.inputs.sources.timesheetStatus === 'published' ||
                      data.inputs.sources.timesheetStatus === 'locked'
                        ? 'success'
                        : 'secondary'
                    }
                  >
                    {t(`step1.timesheetStatus.${data.inputs.sources.timesheetStatus}`)}
                  </Badge>
                </div>
              </div>

              {/* Leave */}
              <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-leave">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t('step1.sourceLeave')}</span>
                  <Badge variant={data.inputs.sources.leavePending > 0 ? 'warning' : 'success'}>
                    {t('step1.sourceLeaveSummary', {
                      approved: String(data.inputs.sources.leaveApproved),
                      pending: String(data.inputs.sources.leavePending),
                    })}
                  </Badge>
                </div>
              </div>

              {/* Overtime */}
              <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-overtime">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">{t('step1.sourceOvertime')}</span>
                  <Badge variant={data.inputs.sources.overtimePending > 0 ? 'warning' : 'success'}>
                    {t('step1.sourceOvertimeSummary', {
                      approved: String(data.inputs.sources.overtimeApproved),
                      pending: String(data.inputs.sources.overtimePending),
                    })}
                  </Badge>
                </div>
              </div>

              {/* Expenses, Advances & Recurring Allowances */}
              <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-adjustments">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('step1.sourceExpensesAdjustments')}
                  </span>
                  <Badge variant={data.inputs.sources.stage6bPendingSync > 0 ? 'warning' : 'secondary'}>
                    {t('step1.sourceExpensesSummary', {
                      pendingSync: String(data.inputs.sources.stage6bPendingSync),
                      allowances: String(data.inputs.sources.stage8cAllowances),
                    })}
                  </Badge>
                </div>
              </div>

              {/* Due Scheduled Pay Changes */}
              <div
                className="space-y-2 rounded-lg border border-border bg-card p-3"
                data-testid="hr-guided-source-scheduled-pay-changes"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('step1.sourceScheduledPayChanges')}
                  </span>
                  <Badge variant={data.inputs.sources.scheduledPayChangesDue > 0 ? 'destructive' : 'success'}>
                    {data.inputs.sources.scheduledPayChangesDue > 0
                      ? t('step1.scheduledPayChangesDueBadge', {
                          count: String(data.inputs.sources.scheduledPayChangesDue),
                        })
                      : t('step1.scheduledPayChangesClear')}
                  </Badge>
                </div>
                {data.inputs.sources.scheduledPayChangesDue > 0 && (
                  <a
                    href={scheduledPayChangesHref}
                    className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                    data-testid="hr-guided-source-scheduled-pay-changes-link"
                  >
                    {t('step1.scheduledPayChangesDueActionLink')}
                  </a>
                )}
              </div>

              {/* VN-only: Attendance Pay */}
              {!isGlobal && (
                <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-attendance-pay">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">{t('step1.sourceAttendancePay')}</span>
                    <Badge variant={data.inputs.sources.attendancePayReady ? 'success' : 'secondary'}>
                      {data.inputs.sources.attendancePayReady
                        ? t('step1.attendancePayReady')
                        : t('step1.attendancePayEmpty')}
                    </Badge>
                  </div>
                </div>
              )}

              {/* VN or VND: Sales Commissions */}
              {(!isGlobal || runCurrency === 'VND') && (
                <div className="space-y-1 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-commissions">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">{t('step1.sourceCommissions')}</span>
                    <Badge variant={data.inputs.sources.unsyncedCommissions > 0 ? 'warning' : 'success'}>
                      {data.inputs.sources.unsyncedCommissions > 0
                        ? t('step1.commissionsPending', { count: String(data.inputs.sources.unsyncedCommissions) })
                        : t('step1.commissionsClear')}
                    </Badge>
                  </div>
                </div>
              )}

              {/* Global-only: Voluntary Deduction Rules */}
              {isGlobal && (
                <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="hr-guided-source-global-deductions">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('step1.sourceGlobalDeductions')}
                    </span>
                    <Badge variant="secondary">
                      {t('step1.globalDeductionsSummary', {
                        count: String(data.inputs.sources.globalDeductionRulesCount),
                      })}
                    </Badge>
                  </div>
                  {isOwnerOrAdmin && onOpenDeductionRules && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      onClick={() =>
                        onOpenDeductionRules({
                          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
                          currency: runCurrency,
                        })
                      }
                      data-testid="hr-guided-manage-deduction-rules-btn"
                    >
                      {t('step1.manageDeductionRulesBtn')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Frozen notice or Sync All CTA */}
          {isFinalized && (
            <Notice data-testid="hr-guided-sync-frozen-notice">{t('step1.syncAllFrozenHint')}</Notice>
          )}

          {syncConflictError && (
            <Alert variant="destructive" data-testid="hr-guided-sync-conflict-alert">
              <AlertDescription>{t('step1.syncAllFrozenError')}</AlertDescription>
            </Alert>
          )}

          {syncAllMut.error && !syncConflictError && (
            <ErrorText>{errorMessage(syncAllMut.error)}</ErrorText>
          )}

          {visibleSyncResult && (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-sm"
              data-testid="hr-guided-sync-result"
            >
              <p className="font-medium text-foreground">
                {t('step1.syncResultTitle', { updated: String(visibleSyncResult.totalUpdatedLines) })}
              </p>
              {visibleSyncResult.openedRun && (
                <p className="text-xs text-muted-foreground">
                  {t('step1.syncOpenedRunNote', { month: visibleSyncResult.month })}
                </p>
              )}
              {visibleSyncResult.totalSkippedManualOverrides > 0 && (
                <p className="text-xs text-warning" data-testid="hr-guided-sync-overrides-note">
                  {t('step1.syncManualOverridesNote', {
                    count: String(visibleSyncResult.totalSkippedManualOverrides),
                  })}
                </p>
              )}
              <div className="flex flex-wrap gap-1.5">
                {visibleSyncResult.sources
                  .filter((src) => !(isGlobal && src.source === 'attendance_pay'))
                  .map((src) => (
                    <Badge key={src.source} variant={syncStatusVariant(src.status)}>
                      {t(`step1.syncSources.${src.source}`)}:{' '}
                      {src.status === 'synced'
                        ? t('step1.syncStatuses.synced', { count: String(src.updatedLines) })
                        : t(`step1.syncStatuses.${src.status}`)}
                    </Badge>
                  ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <Button
              type="button"
              className={PHONE_TARGET}
              loading={syncAllMut.isPending}
              disabled={isFinalized || syncAllMut.isPending || openDraftMut.isPending}
              onClick={() => syncAllMut.mutate()}
              data-testid="hr-guided-sync-all-btn"
            >
              {t('step1.syncAllBtn')}
            </Button>

            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => navigateStep(2)}
              data-testid="hr-guided-next-step2"
            >
              {t('step1.nextStepBtn')}
            </Button>
          </div>
        </section>
      )}

      {/* ===================================================================
          STEP 2: REVIEW & LY RISK CHECKS
         =================================================================== */}
      {activeStep === 2 && (
        <section
          id={`${uid}-step-panel-2`}
          role="tabpanel"
          aria-labelledby={`${uid}-step-tab-2`}
          className="space-y-5"
          data-testid="hr-guided-step2-panel"
        >
          <h3
            ref={stepHeadingRef}
            tabIndex={-1}
            className="text-base font-semibold text-foreground outline-none"
          >
            {t('step2.heading')}
          </h3>

          {!data.variance.hasRun ? (
            <div className="space-y-3" data-testid="hr-guided-step2-no-run">
              <Empty
                title={t('step2.noRunTitle', { month: data.month })}
                hint={t('step2.noRunHint')}
              />
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => navigateStep(1)}
              >
                {t('step2.backToStep1Btn')}
              </Button>
            </div>
          ) : (
            <>
              {/* Baseline & Headcount Strip */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span data-testid="hr-guided-baseline-label">
                  {data.variance.baselineMonth
                    ? t('step2.baselineCompared', { month: data.variance.baselineMonth })
                    : t('step2.baselineNone')}
                </span>
                <span data-testid="hr-guided-headcount-summary">
                  {t('step2.headcountSummary', {
                    current: String(data.variance.headcount.current),
                    joiners: String(data.variance.headcount.joiners),
                    leavers: String(data.variance.headcount.leavers),
                    flagged: String(data.variance.headcount.flaggedCount),
                  })}
                </span>
              </div>

              {/* 4-Card KPI Strip with Exact Decimal MoM Deltas */}
              <StatStrip columns={4} data-testid="hr-guided-kpi-strip">
                <StatCard
                  density="compact"
                  label={t('step2.kpiGross')}
                  value={<MoneyText>{hrMoney.format(data.variance.totals.gross.current)}</MoneyText>}
                  hint={
                    <span className={deltaToneClass(data.variance.totals.gross.deltaAmount)}>
                      {hrMoney.formatSigned(data.variance.totals.gross.deltaAmount)}
                      {data.variance.totals.gross.deltaPercent !== null
                        ? ` (${formatGuidedSignedPercent(data.variance.totals.gross.deltaPercent)})`
                        : ''}
                    </span>
                  }
                />
                <StatCard
                  density="compact"
                  label={isGlobal ? t('step2.kpiDeductionsGlobal') : t('step2.kpiDeductionsVn')}
                  value={
                    <MoneyText>
                      {hrMoney.format(
                        isGlobal ? data.variance.totals.pit.current : combinedVnDeductionsCurrent,
                      )}
                    </MoneyText>
                  }
                  hint={
                    <span
                      className={deltaToneClass(
                        isGlobal ? data.variance.totals.pit.deltaAmount : combinedVnDeductionsDelta,
                      )}
                    >
                      {hrMoney.formatSigned(
                        isGlobal ? data.variance.totals.pit.deltaAmount : combinedVnDeductionsDelta,
                      )}
                      {(isGlobal ? data.variance.totals.pit.deltaPercent : combinedVnDeductionsPct) !== null
                        ? ` (${formatGuidedSignedPercent(
                            isGlobal ? data.variance.totals.pit.deltaPercent : combinedVnDeductionsPct,
                          )})`
                        : ''}
                    </span>
                  }
                />
                <StatCard
                  density="compact"
                  label={t('step2.kpiNet')}
                  value={<MoneyText>{hrMoney.format(data.variance.totals.net.current)}</MoneyText>}
                  hint={
                    <span className={deltaToneClass(data.variance.totals.net.deltaAmount)}>
                      {hrMoney.formatSigned(data.variance.totals.net.deltaAmount)}
                      {data.variance.totals.net.deltaPercent !== null
                        ? ` (${formatGuidedSignedPercent(data.variance.totals.net.deltaPercent)})`
                        : ''}
                    </span>
                  }
                />
                <StatCard
                  density="compact"
                  label={t('step2.kpiEmployerCost')}
                  value={<MoneyText>{hrMoney.format(data.variance.totals.employerCost.current)}</MoneyText>}
                  hint={
                    <span className={deltaToneClass(data.variance.totals.employerCost.deltaAmount)}>
                      {hrMoney.formatSigned(data.variance.totals.employerCost.deltaAmount)}
                      {data.variance.totals.employerCost.deltaPercent !== null
                        ? ` (${formatGuidedSignedPercent(data.variance.totals.employerCost.deltaPercent)})`
                        : ''}
                    </span>
                  }
                />
              </StatStrip>

              {/* Ly 4 Deterministic Risk Checks (llmCost: 0) + Optional Metered Risk Brief (#1210 compliant) */}
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
                data-testid="hr-guided-ly-checks-section"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-sm font-semibold text-foreground">{t('step2.lySectionTitle')}</h4>
                      <Badge variant="secondary" data-testid="hr-guided-ly-deterministic-badge">
                        {t('step2.lyDeterministicBadge')}
                      </Badge>
                      {aiStatus?.aiStopped && (
                        <Badge variant="outline" data-testid="hr-guided-ly-ai-off-badge">
                          {t('step2.lyAiOffBadge')}
                        </Badge>
                      )}
                      {!aiStatus?.aiStopped && aiStatus?.aiBudgetSpent && (
                        <Badge variant="warning" data-testid="hr-guided-ly-ai-budget-badge">
                          {t('step2.lyAiBudgetBadge')}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{t('step2.lySectionHint')}</p>
                  </div>

                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    loading={briefMut.isPending}
                    disabled={briefMut.isPending}
                    onClick={() => briefMut.mutate()}
                    data-testid="hr-guided-generate-brief-btn"
                  >
                    {brief ? t('step2.refreshBriefBtn') : t('step2.generateBriefBtn')}
                  </Button>
                </div>

                {/* 4 Deterministic Checks Grid (Always Rendered Immediately Even With AI Off) */}
                <div className="grid gap-2.5 sm:grid-cols-2" data-testid="hr-guided-ly-checks-grid">
                  {sortedChecks.map((check) => {
                    const summaryText = locale === 'vi' ? check.summaryVi : check.summaryEn;
                    const statusLabel =
                      check.count === 0
                        ? t('step2.checkStatus.clear')
                        : t(`step2.checkStatus.${check.severity}`, { count: String(check.count) });
                    return (
                      <div
                        key={check.code}
                        className="space-y-1.5 rounded-md border border-border bg-card p-3"
                        data-testid={`hr-guided-check-${check.code}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-xs font-semibold text-foreground">
                            {t(`step2.checks.${check.code}`)}
                          </span>
                          <Badge variant={checkBadgeVariant(check)}>{statusLabel}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{summaryText}</p>
                        {check.aliases.length > 0 && (
                          <p
                            className="text-xs text-subtle-foreground"
                            data-testid={`hr-guided-check-aliases-${check.code}`}
                          >
                            {t('step2.checkAliasesLabel', { aliases: check.aliases.join(', ') })}
                          </p>
                        )}
                        {check.code === 'guided_unsynced_inputs' &&
                          data.inputs.sources.scheduledPayChangesDue > 0 && (
                            <div className="pt-1">
                              <a
                                href={scheduledPayChangesHref}
                                className={buttonVariants({
                                  variant: 'outline',
                                  size: 'sm',
                                  className: PHONE_TARGET,
                                })}
                                data-testid="hr-guided-check-scheduled-pay-changes-link"
                              >
                                {t('step1.scheduledPayChangesDueActionLink')}
                              </a>
                            </div>
                          )}
                      </div>
                    );
                  })}
                </div>

                {briefMut.error && <ErrorText>{errorMessage(briefMut.error)}</ErrorText>}

                {/* Optional Metered Pre-Approval Brief Result */}
                {visibleBrief && (
                  <div
                    className="space-y-2 rounded-md border border-border bg-card p-3 text-sm"
                    data-testid="hr-guided-brief-card"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={visibleBrief.ai.ok ? 'proposal' : 'secondary'}
                        data-testid="hr-guided-brief-mode-badge"
                      >
                        {visibleBrief.ai.ok
                          ? t('step2.briefDraftBadge')
                          : t(`step2.briefAiReasons.${visibleBrief.ai.reason}`)}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {t('step2.briefHumanApprovalNote')}
                      </span>
                    </div>
                    <p className="text-sm text-foreground" data-testid="hr-guided-brief-summary">
                      {visibleBrief.summary}
                    </p>
                    {visibleBrief.highlights.length > 0 && (
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-foreground">{t('step2.briefHighlightsTitle')}</p>
                        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                          {visibleBrief.highlights.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {visibleBrief.nextActions.length > 0 && (
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-foreground">{t('step2.briefNextActionsTitle')}</p>
                        <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                          {visibleBrief.nextActions.map((act, idx) => (
                            <li key={idx}>{act}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Searchable & Filterable Per-Employee Variance Table */}
              <div className="space-y-3" data-testid="hr-guided-variance-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-foreground">{t('step2.varianceHeading')}</h4>
                  <Input
                    type="search"
                    value={varianceSearch}
                    onChange={(e) => setVarianceSearch(e.target.value)}
                    placeholder={t('step2.searchPlaceholder')}
                    aria-label={t('step2.searchAriaLabel')}
                    className={cn(PHONE_TARGET, 'w-60 max-w-full')}
                    data-testid="hr-guided-variance-search"
                  />
                </div>

                {/* Filter Chips */}
                <div className="flex flex-wrap gap-2" role="group" aria-label={t('step2.varianceHeading')}>
                  {(
                    [
                      { key: 'all', label: t('step2.filterAll', { count: String(varianceCounts.all) }) },
                      {
                        key: 'outliers',
                        label: t('step2.filterOutliers', { count: String(varianceCounts.outliers) }),
                      },
                      {
                        key: 'flagged',
                        label: t('step2.filterFlagged', { count: String(varianceCounts.flagged) }),
                      },
                      {
                        key: 'joiners_leavers',
                        label: t('step2.filterJoinersLeavers', {
                          count: String(varianceCounts.joinersLeavers),
                        }),
                      },
                    ] as const
                  ).map((chip) => (
                    <Button
                      key={chip.key}
                      type="button"
                      size="sm"
                      variant={varianceFilter === chip.key ? 'default' : 'outline'}
                      aria-pressed={varianceFilter === chip.key}
                      className={PHONE_TARGET}
                      onClick={() => setVarianceFilter(chip.key)}
                      data-testid={`hr-guided-filter-${chip.key}`}
                    >
                      {chip.label}
                    </Button>
                  ))}
                </div>

                {data.variance.truncated && (
                  <p className="text-xs text-muted-foreground" data-testid="hr-guided-variance-truncated">
                    {t('step2.truncatedNotice', {
                      shown: String(data.variance.rows.length),
                      total: String(data.variance.totalRowCount),
                    })}
                  </p>
                )}

                {filteredVarianceRows.length === 0 ? (
                  <Empty title={t('step2.emptyFiltered')} compact />
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-border">
                    <Table data-testid="hr-guided-variance-table">
                      <TableHeader>
                        <TableRow>
                          <TableHead>{t('step2.colEmployee')}</TableHead>
                          <TableHead className={NUM}>{t('step2.colPriorNet')}</TableHead>
                          <TableHead className={NUM}>{t('step2.colCurrentNet')}</TableHead>
                          <TableHead className={NUM}>{t('step2.colDelta')}</TableHead>
                          <TableHead className="text-right">{t('step2.colActions')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredVarianceRows.flatMap((row) => {
                          const isEditingThis = editingLineId !== null && editingLineId === row.lineId;
                          const nonZeroComponents = COMPONENT_KEYS.filter(
                            (k) => !money(row.componentDeltas[k]).isZero(),
                          );
                          const rowNodes = [
                            <TableRow
                              key={row.lineId ?? row.employeeId}
                              data-testid={`hr-guided-variance-row-${row.employeeId}`}
                            >
                              <TableCell className="min-w-[200px]">
                                <div className="font-medium text-foreground">{row.employeeName}</div>
                                {(row.reasons.length > 0 || row.flags.length > 0) && (
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {row.reasons.map((reason) => (
                                      <Badge key={reason} variant={REASON_BADGE_VARIANT[reason]}>
                                        {t(`step2.reasonLabels.${reason}`)}
                                      </Badge>
                                    ))}
                                    {row.flags.map((flag) => (
                                      <Badge key={flag} variant="destructive">
                                        {tPayroll(`flag.${flag}`)}
                                      </Badge>
                                    ))}
                                  </div>
                                )}
                                {nonZeroComponents.length > 0 && (
                                  <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                    {nonZeroComponents.map((k) => (
                                      <span key={k}>
                                        {isGlobal
                                          ? t(`step2.componentLabelsGlobal.${k}`)
                                          : t(`step2.componentLabelsVn.${k}`)}
                                        :{' '}
                                        <span className={deltaToneClass(row.componentDeltas[k])}>
                                          {hrMoney.formatSigned(row.componentDeltas[k])}
                                        </span>
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className={NUM}>
                                <MoneyText>{hrMoney.format(row.priorNet)}</MoneyText>
                              </TableCell>
                              <TableCell className={NUM}>
                                <MoneyText>{hrMoney.format(row.currentNet)}</MoneyText>
                              </TableCell>
                              <TableCell className={cn(NUM, deltaToneClass(row.deltaNet))}>
                                <div>
                                  <MoneyText>{hrMoney.formatSigned(row.deltaNet)}</MoneyText>
                                </div>
                                {row.deltaPercent !== null && (
                                  <div className="text-xs">
                                    {formatGuidedSignedPercent(row.deltaPercent)}
                                  </div>
                                )}
                              </TableCell>
                              <TableCell className="text-right">
                                {row.editable && row.lineId && isDraft ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className={PHONE_TARGET}
                                    disabled={quickAdjustMut.isPending}
                                    aria-expanded={isEditingThis}
                                    onClick={() => {
                                      if (quickAdjustMut.isPending) return;
                                      quickInitKeyRef.current = null;
                                      setQuickForm(null);
                                      setQuickInitial(null);
                                      setQuickInvalid(false);
                                      quickAdjustMut.reset();
                                      if (isEditingThis) {
                                        editingLineIdRef.current = null;
                                        setEditingLineId(null);
                                      } else {
                                        editingLineIdRef.current = row.lineId;
                                        setEditingLineId(row.lineId);
                                      }
                                    }}
                                    data-testid={`hr-guided-quick-adjust-btn-${row.employeeId}`}
                                  >
                                    {isEditingThis ? t('step2.closeAdjustBtn') : t('step2.quickAdjustBtn')}
                                  </Button>
                                ) : onSwitchToAdvanced ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className={PHONE_TARGET}
                                    onClick={() => onSwitchToAdvanced({ runId: activeRunId })}
                                  >
                                    {t('step2.openFullSheetBtn')}
                                  </Button>
                                ) : null}
                              </TableCell>
                            </TableRow>,
                          ];

                          if (isEditingThis && row.lineId) {
                            const sheetLine = sheetData?.lines.find((l) => l.id === row.lineId);
                            rowNodes.push(
                              <TableRow
                                key={`${row.lineId}-quick-adjust`}
                                data-testid="hr-guided-quick-adjust-row"
                              >
                                <TableCell colSpan={5} className="bg-muted/20 p-4">
                                  <div className="space-y-3" data-testid="hr-guided-quick-adjust-form">
                                    <div>
                                      <p className="text-sm font-semibold text-foreground">
                                        {t('step2.quickAdjustTitle', { name: row.employeeName })}
                                      </p>
                                      <p className="text-xs text-muted-foreground">
                                        {t('step2.quickAdjustHint')}
                                      </p>
                                    </div>

                                    {sheetLoading ? (
                                      <p className="text-xs text-muted-foreground" data-testid="hr-guided-qa-loading">
                                        {t('step2.quickAdjustLoading')}
                                      </p>
                                    ) : sheetLoadError ? (
                                      <ErrorText>{errorMessage(sheetLoadError)}</ErrorText>
                                    ) : quickForm && sheetLine ? (
                                      <form
                                        className="space-y-3"
                                        onSubmit={(e) => {
                                          e.preventDefault();
                                          if (!quickInitial || !row.lineId) return;
                                          const payload = buildQuickAdjustInputsPayload(
                                            sheetLine.inputs as Record<string, unknown>,
                                            quickForm,
                                            quickInitial,
                                            runCurrency,
                                            locale,
                                          );
                                          if (!payload) {
                                            setQuickInvalid(true);
                                            return;
                                          }
                                          setQuickInvalid(false);
                                          quickAdjustMut.mutate({
                                            lineId: row.lineId,
                                            employeeName: row.employeeName,
                                            inputs: payload,
                                          });
                                        }}
                                      >
                                        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
                                          <div className="space-y-1">
                                            <Label htmlFor={`${uid}-qa-bonus`}>{t('step2.quickAdjustBonus')}</Label>
                                            <Input
                                              id={`${uid}-qa-bonus`}
                                              inputMode="decimal"
                                              className={PHONE_TARGET}
                                              value={quickForm.bonus}
                                              onChange={(e) =>
                                                setQuickForm({
                                                  ...quickForm,
                                                  bonus: sanitizeHrMoneyInput(e.target.value),
                                                })
                                              }
                                              data-testid="hr-guided-qa-bonus"
                                            />
                                          </div>
                                          <div className="space-y-1">
                                            <Label htmlFor={`${uid}-qa-unpaid`}>
                                              {t('step2.quickAdjustUnpaidDays')}
                                            </Label>
                                            <Input
                                              id={`${uid}-qa-unpaid`}
                                              inputMode="decimal"
                                              className={PHONE_TARGET}
                                              value={quickForm.unpaidLeaveDays}
                                              onChange={(e) =>
                                                setQuickForm({
                                                  ...quickForm,
                                                  unpaidLeaveDays: normalizeQuickNumericInput(e.target.value),
                                                })
                                              }
                                              data-testid="hr-guided-qa-unpaid"
                                            />
                                          </div>
                                          <div className="space-y-1">
                                            <Label htmlFor={`${uid}-qa-advance`}>
                                              {t('step2.quickAdjustAdvance')}
                                            </Label>
                                            <Input
                                              id={`${uid}-qa-advance`}
                                              inputMode="decimal"
                                              className={PHONE_TARGET}
                                              value={quickForm.advance}
                                              onChange={(e) =>
                                                setQuickForm({
                                                  ...quickForm,
                                                  advance: sanitizeHrMoneyInput(e.target.value),
                                                })
                                              }
                                              data-testid="hr-guided-qa-advance"
                                            />
                                          </div>
                                          <div className="space-y-1">
                                            <Label htmlFor={`${uid}-qa-retro`}>
                                              {t('step2.quickAdjustRetroPay')}
                                            </Label>
                                            <Input
                                              id={`${uid}-qa-retro`}
                                              inputMode="decimal"
                                              className={PHONE_TARGET}
                                              value={quickForm.retroPay}
                                              onChange={(e) =>
                                                setQuickForm({
                                                  ...quickForm,
                                                  retroPay: sanitizeHrMoneyInput(e.target.value),
                                                })
                                              }
                                              data-testid="hr-guided-qa-retro"
                                            />
                                          </div>
                                          <div className="space-y-1">
                                            <Label htmlFor={`${uid}-qa-offset`}>
                                              {t('step2.quickAdjustOffset')}
                                            </Label>
                                            <Input
                                              id={`${uid}-qa-offset`}
                                              inputMode="decimal"
                                              className={PHONE_TARGET}
                                              value={quickForm.offsetDeduction}
                                              onChange={(e) =>
                                                setQuickForm({
                                                  ...quickForm,
                                                  offsetDeduction: sanitizeHrMoneyInput(e.target.value),
                                                })
                                              }
                                              data-testid="hr-guided-qa-offset"
                                            />
                                          </div>
                                        </div>

                                        {quickInvalid && (
                                          <ErrorText>
                                            {t('step2.quickAdjustInvalid', { currency: runCurrency })}
                                          </ErrorText>
                                        )}
                                        {quickAdjustMut.error && (
                                          <ErrorText>{errorMessage(quickAdjustMut.error)}</ErrorText>
                                        )}

                                        <div className="flex flex-wrap items-center gap-2">
                                          <Button
                                            type="submit"
                                            size="sm"
                                            className={PHONE_TARGET}
                                            loading={quickAdjustMut.isPending}
                                            disabled={quickAdjustMut.isPending}
                                            data-testid="hr-guided-qa-save-btn"
                                          >
                                            {t('step2.quickAdjustSaveBtn')}
                                          </Button>
                                          <Button
                                            type="button"
                                            variant="ghost"
                                            size="sm"
                                            className={PHONE_TARGET}
                                            disabled={quickAdjustMut.isPending}
                                            onClick={() => {
                                              if (quickAdjustMut.isPending) return;
                                              quickInitKeyRef.current = null;
                                              editingLineIdRef.current = null;
                                              setEditingLineId(null);
                                              setQuickForm(null);
                                              setQuickInitial(null);
                                              setQuickInvalid(false);
                                            }}
                                          >
                                            {t('step2.closeAdjustBtn')}
                                          </Button>
                                          {onSwitchToAdvanced && (
                                            <Button
                                              type="button"
                                              variant="outline"
                                              size="sm"
                                              className={PHONE_TARGET}
                                              disabled={anyMutationPending}
                                              onClick={() => onSwitchToAdvanced({ runId: activeRunId })}
                                            >
                                              {t('step2.openFullSheetBtn')}
                                            </Button>
                                          )}
                                        </div>
                                      </form>
                                    ) : null}
                                  </div>
                                </TableCell>
                              </TableRow>,
                            );
                          }

                          return rowNodes;
                        })}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => navigateStep(1)}
                  data-testid="hr-guided-back-step1"
                >
                  {t('step2.backToStep1Btn')}
                </Button>
                <Button
                  type="button"
                  className={PHONE_TARGET}
                  onClick={() => navigateStep(3)}
                  data-testid="hr-guided-next-step3"
                >
                  {t('step2.nextStepBtn')}
                </Button>
              </div>
            </>
          )}
        </section>
      )}

      {/* ===================================================================
          STEP 3: APPROVE, PUBLISH & PAY
         =================================================================== */}
      {activeStep === 3 && (
        <section
          id={`${uid}-step-panel-3`}
          role="tabpanel"
          aria-labelledby={`${uid}-step-tab-3`}
          className="space-y-5"
          data-testid="hr-guided-step3-panel"
        >
          <h3
            ref={stepHeadingRef}
            tabIndex={-1}
            className="text-base font-semibold text-foreground outline-none"
          >
            {t('step3.heading')}
          </h3>

          {!activeRunId ? (
            <div className="space-y-3" data-testid="hr-guided-step3-no-run">
              <Empty
                title={t('step3.noRunTitle')}
                hint={t('step3.noRunHint', { month: data.month })}
              />
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => navigateStep(1)}
              >
                {t('step2.backToStep1Btn')}
              </Button>
            </div>
          ) : (
            <>
              {/* Final Summary Strip */}
              <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-foreground">
                    {t('step3.summaryHeading', { month: data.month })}
                  </h4>
                  {runMeta.approvedAt && (
                    <span className="text-xs text-muted-foreground" data-testid="hr-guided-approved-at">
                      {t('step3.approvedAtLabel', { time: f.dateTime(runMeta.approvedAt) })}
                    </span>
                  )}
                </div>

                <StatStrip columns={3}>
                  <StatCard
                    density="compact"
                    label={t('step2.kpiGross')}
                    value={<MoneyText>{hrMoney.format(data.variance.totals.gross.current)}</MoneyText>}
                  />
                  <StatCard
                    density="compact"
                    label={t('step2.kpiNet')}
                    value={<MoneyText>{hrMoney.format(data.variance.totals.net.current)}</MoneyText>}
                  />
                  <StatCard
                    density="compact"
                    label={t('step2.kpiEmployerCost')}
                    value={<MoneyText>{hrMoney.format(data.variance.totals.employerCost.current)}</MoneyText>}
                  />
                </StatStrip>

                {/* Pre-Approval Blockers Alert */}
                {isDraft && !data.finalize.canApprove && (
                  <Alert variant="destructive" data-testid="hr-guided-approval-blockers">
                    <AlertTitle>{t('step3.blockersAlertTitle')}</AlertTitle>
                    <AlertDescription>
                      <ul className="list-disc space-y-1 pl-5 text-xs">
                        {runMeta.obstacles.map((obs) => {
                          if (obs === 'refused_lines') {
                            return (
                              <li key={obs}>
                                {t('step3.obstacleLabels.refused_lines', {
                                  count: String(data.finalize.refusedCount),
                                })}
                              </li>
                            );
                          }
                          if (obs === 'rules_commentary') {
                            return (
                              <li key={obs}>
                                {t('step3.obstacleLabels.rules_commentary', {
                                  count: String(data.finalize.blockingRulesCount),
                                })}
                              </li>
                            );
                          }
                          if (obs === 'stale_lines') {
                            return (
                              <li key={obs}>
                                {t('step3.obstacleLabels.stale_lines', {
                                  count: String(data.finalize.staleCount),
                                })}
                              </li>
                            );
                          }
                          if (obs === 'scheduled_pay_changes_due') {
                            return (
                              <li key={obs} className="space-y-1.5">
                                <span className="block">
                                  {t('step3.obstacleLabels.scheduled_pay_changes_due', {
                                    count: String(data.inputs.sources.scheduledPayChangesDue),
                                  })}
                                </span>
                                <a
                                  href={scheduledPayChangesHref}
                                  className={buttonVariants({
                                    variant: 'outline',
                                    size: 'sm',
                                    className: PHONE_TARGET,
                                  })}
                                  data-testid="hr-guided-obstacle-scheduled-pay-changes-link"
                                >
                                  {t('step1.scheduledPayChangesDueActionLink')}
                                </a>
                              </li>
                            );
                          }
                          return <li key={obs}>{t(`step3.obstacleLabels.${obs}`)}</li>;
                        })}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}

                {/* Flag Acknowledgement Checkbox */}
                {isDraft && data.finalize.requiresFlagAck && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                    <Checkbox
                      checked={acceptFlags}
                      onCheckedChange={(checked) => setAcceptFlags(Boolean(checked))}
                      data-testid="hr-guided-accept-flags"
                    />
                    <span>
                      {t('step3.acceptFlagsLabel')}
                    </span>
                  </label>
                )}
              </div>

              {/* Payslip Delivery Channels + Approve & Publish */}
              <div
                className="space-y-3 rounded-lg border border-border bg-card p-4"
                data-testid="hr-guided-publish-card"
              >
                <h4 className="text-sm font-semibold text-foreground">{t('step3.publishHeading')}</h4>

                {isDraft && (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
                    <Checkbox
                      checked={autoPublish}
                      onCheckedChange={(checked) => setAutoPublish(Boolean(checked))}
                      data-testid="hr-guided-auto-publish-toggle"
                    />
                    <span>{t('step3.autoPublishLabel')}</span>
                  </label>
                )}

                {(!isDraft || autoPublish) && (
                  <div className="space-y-2 pl-1">
                    {/* Receipt-only In-App */}
                    <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
                      <Checkbox
                        className="mt-0.5"
                        checked={publishReceipts}
                        onCheckedChange={(checked) => setPublishReceipts(Boolean(checked))}
                        data-testid="hr-guided-channel-receipts"
                      />
                      <span className="space-y-0.5">
                        <span className="block text-foreground">{t('step3.channelReceiptsLabel')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {t('step3.channelReceiptsStats', {
                            published: String(data.finalize.payslips.receipts.publishedCount),
                            eligible: String(data.finalize.payslips.receipts.eligibleCount),
                            viewed: String(data.finalize.payslips.receipts.viewedCount),
                            confirmed: String(data.finalize.payslips.receipts.confirmedCount),
                            disputed: String(data.finalize.payslips.receipts.disputedCount),
                          })}
                        </span>
                      </span>
                    </label>

                    {/* Link-only Email */}
                    <label className="flex min-h-11 cursor-pointer items-start gap-2 text-sm">
                      <Checkbox
                        className="mt-0.5"
                        checked={sendEmails}
                        onCheckedChange={(checked) => setSendEmails(Boolean(checked))}
                        data-testid="hr-guided-channel-email"
                      />
                      <span className="space-y-0.5">
                        <span className="block text-foreground">{t('step3.channelEmailLabel')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {t('step3.channelEmailStats', {
                            ready: String(data.finalize.payslips.email.readyToSend),
                            sent: String(data.finalize.payslips.email.sent),
                            skipped: String(data.finalize.payslips.email.skippedNoEmail),
                            failed: String(data.finalize.payslips.email.failed),
                          })}
                        </span>
                      </span>
                    </label>

                    {/* Opted-in Telegram Chat */}
                    <label
                      className={cn(
                        'flex min-h-11 items-start gap-2 text-sm',
                        data.finalize.payslips.chat.enabledChannelsCount > 0
                          ? 'cursor-pointer'
                          : 'cursor-not-allowed opacity-60',
                      )}
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={effectiveNotifyChat}
                        disabled={data.finalize.payslips.chat.enabledChannelsCount === 0}
                        onCheckedChange={(checked) => setNotifyChat(Boolean(checked))}
                        data-testid="hr-guided-channel-chat"
                      />
                      <span className="space-y-0.5">
                        <span className="block text-foreground">{t('step3.channelChatLabel')}</span>
                        <span className="block text-xs text-muted-foreground">
                          {data.finalize.payslips.chat.enabledChannelsCount > 0
                            ? t('step3.channelChatStats', {
                                optedIn: String(data.finalize.payslips.chat.optedInCount),
                                notified: String(data.finalize.payslips.chat.notifiedCount),
                              })
                            : t('step3.channelChatUnavailable')}
                        </span>
                      </span>
                    </label>
                  </div>
                )}

                {/* Approve Conflict Notice */}
                {approveConflictError && (
                  <Alert variant="destructive" data-testid="hr-guided-approve-conflict-alert">
                    <AlertDescription>{t('step3.approveConflictError')}</AlertDescription>
                  </Alert>
                )}

                {/* Non-step-up Approve Error */}
                {approveMut.error && !isStepUpRequired(approveMut.error) && !approveConflictError && (
                  <ErrorText>{errorMessage(approveMut.error)}</ErrorText>
                )}

                {/* Inline MFA Step-Up Prompt */}
                {stepUpOpen && (
                  <div className="pt-2" data-testid="hr-guided-step-up">
                    <StepUpPrompt
                      action={t('step3.approveStepUpAction', { month: data.month })}
                      onVerified={() => {
                        if (stepUpCancelledRef.current) return;
                        setStepUpOpen(false);
                        handleApproveClick();
                      }}
                      onCancel={() => {
                        stepUpCancelledRef.current = true;
                        setStepUpOpen(false);
                        approveMut.reset();
                      }}
                    />
                  </div>
                )}

                {/* Partial Failure Recovery: Approved OK, Publish Failed -> Idempotent Retry Publish ONLY */}
                {activeRetryPublishRunId !== null && (
                  <Alert variant="destructive" data-testid="hr-guided-publish-retry-alert">
                    <AlertTitle>{t('step3.publishPartialErrorTitle')}</AlertTitle>
                    <AlertDescription className="space-y-3">
                      <p>{t('step3.publishPartialErrorHint')}</p>
                      {publishMut.error && <p className="text-xs">{errorMessage(publishMut.error)}</p>}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={publishMut.isPending}
                        disabled={publishMut.isPending || approveMut.isPending || !anyChannelSelected}
                        onClick={() => publishMut.mutate(activeRetryPublishRunId)}
                        data-testid="hr-guided-retry-publish-btn"
                      >
                        {t('step3.retryPublishBtn')}
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}

                {/* Publish Error when triggered directly on an approved run */}
                {activeRetryPublishRunId === null && publishMut.error && (
                  <ErrorText>{errorMessage(publishMut.error)}</ErrorText>
                )}

                {/* Zero-PII Publish Counter Summary */}
                {visiblePublishResult && (
                  <div className="space-y-2" data-testid="hr-guided-publish-result">
                    <Notice>
                      {t('step3.publishResultSummary', {
                        receipts: String(visiblePublishResult.receiptsPublished),
                        receiptsExisting: String(visiblePublishResult.receiptsAlreadyPublished),
                        emails: String(visiblePublishResult.emailsQueued),
                        chat: String(visiblePublishResult.chatQueued),
                      })}
                    </Notice>
                    {visiblePublishResult.emailsSkippedFailed +
                      visiblePublishResult.emailsSuppressed +
                      visiblePublishResult.emailsSkippedNoEmail >
                      0 && (
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
                        data-testid="hr-guided-publish-skipped-emails"
                      >
                        <span className="text-foreground">
                          {t('step3.publishSkippedEmailsNote', {
                            failed: String(visiblePublishResult.emailsSkippedFailed),
                            suppressed: String(visiblePublishResult.emailsSuppressed),
                            noEmail: String(visiblePublishResult.emailsSkippedNoEmail),
                          })}
                        </span>
                        {onSwitchToAdvanced && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={PHONE_TARGET}
                            onClick={() =>
                              onSwitchToAdvanced({
                                runId: visiblePublishResult.runId,
                                anchor: 'hr-payroll-payslips',
                              })
                            }
                            data-testid="hr-guided-open-email-panel-btn"
                          >
                            {t('step3.openEmailPanelBtn')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Primary Step 3 CTA */}
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  {isDraft && activeRetryPublishRunId === null && (
                    <Button
                      type="button"
                      className={PHONE_TARGET}
                      loading={approveMut.isPending || publishMut.isPending}
                      disabled={approveDisabled}
                      onClick={handleApproveClick}
                      data-testid="hr-guided-approve-btn"
                    >
                      {autoPublish && anyChannelSelected
                        ? t('step3.approveAndPublishBtn')
                        : t('step3.approveOnlyBtn')}
                    </Button>
                  )}

                  {isFinalized && activeRetryPublishRunId === null && (
                    <Button
                      type="button"
                      className={PHONE_TARGET}
                      loading={publishMut.isPending || approveMut.isPending}
                      disabled={publishMut.isPending || approveMut.isPending || !anyChannelSelected}
                      onClick={() => publishMut.mutate(activeRunId)}
                      data-testid="hr-guided-publish-now-btn"
                    >
                      {t('step3.publishNowBtn')}
                    </Button>
                  )}
                </div>
              </div>

              {/* Post-Approval Payout & Accounting Handoff Bar (VN vs Global) */}
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
                data-testid="hr-guided-payout-handoff"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <h4 className="text-sm font-semibold text-foreground">{t('step3.handoffHeading')}</h4>
                    <p className="text-xs text-muted-foreground">
                      {isGlobal ? t('step3.handoffSubtitleGlobal') : t('step3.handoffSubtitleVn')}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge variant="secondary" data-testid="hr-guided-payout-readiness">
                      {t('step3.payoutReadinessSummary', {
                        bankReady: String(data.finalize.payout.bankReadyCount),
                        payable: String(data.finalize.payout.payableCount),
                      })}
                    </Badge>
                    {data.finalize.payout.financeInstalled && (
                      <Badge
                        variant={data.finalize.payout.glPosted ? 'success' : 'outline'}
                        data-testid="hr-guided-gl-status-badge"
                      >
                        {data.finalize.payout.glPosted
                          ? t('step3.glPostedBadge')
                          : t('step3.glPendingBadge')}
                      </Badge>
                    )}
                  </div>
                </div>

                {data.finalize.payout.missingBankCount > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
                    <span className="text-foreground">
                      {t('step3.payoutMissingBankWarning', {
                        count: String(data.finalize.payout.missingBankCount),
                      })}
                    </span>
                    <a
                      href={employeesMissingHref}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                      data-testid="hr-guided-payout-fix-bank-link"
                    >
                      {t('step3.payoutFixBankLink')}
                    </a>
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {!isGlobal ? (
                    <>
                      {data.finalize.payout.showVietQr && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          disabled={runMeta.status !== 'approved'}
                          onClick={() =>
                            onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-payroll-vietqr' })
                          }
                          data-testid="hr-guided-handoff-vietqr"
                        >
                          {t('step3.actionVietQr')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={runMeta.status !== 'approved'}
                        onClick={() =>
                          onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-payroll-bank-export' })
                        }
                        data-testid="hr-guided-handoff-bank-export"
                      >
                        {t('step3.actionBankExport')}
                      </Button>
                      {data.finalize.payout.financeInstalled && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          disabled={!isFinalized}
                          onClick={() =>
                            onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-payroll-settlement' })
                          }
                          data-testid="hr-guided-handoff-settlement"
                        >
                          {t('step3.actionFinanceSettlement')}
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={!isFinalized}
                        onClick={() =>
                          onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-global-payroll-close' })
                        }
                        data-testid="hr-guided-handoff-global-csv"
                      >
                        {t('step3.actionGlobalCsv')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() =>
                          onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-global-payroll-close' })
                        }
                        data-testid="hr-guided-handoff-global-pdf"
                      >
                        {t('step3.actionGlobalPdf')}
                      </Button>
                      {data.finalize.payout.financeInstalled && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={PHONE_TARGET}
                          disabled={!isFinalized}
                          onClick={() =>
                            onSwitchToAdvanced?.({ runId: activeRunId, anchor: 'hr-global-payroll-close' })
                          }
                          data-testid="hr-guided-handoff-global-gl"
                        >
                          {t('step3.actionGlobalGl')}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                <Button
                  type="button"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => navigateStep(2)}
                  data-testid="hr-guided-back-step2"
                >
                  {t('step3.backToStep2Btn')}
                </Button>
              </div>
            </>
          )}
        </section>
      )}
        </>
      ) : null}
    </Card>
  );
}
