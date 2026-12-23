// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39C Slice 3 (#10857, docs/plan/payroll.md section 40):
// Sales Commission Workbench for /hr/employees (Owner/Admin full workbench) and /hr/my (L1 department manager).
// Includes VN SME presets, Plans CRUD drawer, CRM/Finance 131 attribution preview/generate with apps_off manual
// batch fallback, human-approved clawbacks with Art. 102 0-VND floor & carryover, single-shot draft payroll sync,
// formula-safe XLSX export, and Ly deterministic 3-check badges + optional metered brief (#1210 Vy-only compliant).
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_COMMISSION_LINE_KIND_VALUES,
  HR_COMMISSION_LINE_STATUS_VALUES,
  HR_COMMISSION_PRESET_KIND_VALUES,
  HR_COMMISSION_RECOGNITION_BASIS_VALUES,
  HR_COMMISSION_REVENUE_BASIS_VALUES,
  vietnamToday,
  type HrCommissionBriefResult,
  type HrCommissionClawbackCandidate,
  type HrCommissionClawbackCreateResult,
  type HrCommissionClawbackScanResult,
  type HrCommissionLineKindValue,
  type HrCommissionLineStatusValue,
  type HrCommissionPlanListResult,
  type HrCommissionPlanView,
  type HrCommissionPresetKindValue,
  type HrCommissionPresetView,
  type HrCommissionRecognitionBasisValue,
  type HrCommissionRevenueBasisValue,
  type HrCommissionSettlementStateValue,
  type HrCommissionStatementGenerateResult,
  type HrCommissionStatementLineView,
  type HrCommissionStatementListResult,
  type HrCommissionStatementPreviewResult,
  type HrCommissionSyncPayrollResult,
  type HrCommissionTier,
  type HrDepartmentView,
  type HrEmployeeSummary,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { money, toMoney, VN_SME_COMMISSION_PRESETS } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText, LoadError, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useHrCurrency } from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NON_NEGATIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;
const RATE_PCT_RE = /^(?:100(?:\.0{1,3})?|\d{1,2}(?:\.\d{1,3})?)$/;
const ATTAINMENT_PCT_RE = /^\d{1,5}(\.\d{1,2})?$/;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';

const UNPAID_RISK_STATES = new Set<HrCommissionSettlementStateValue>([
  'unpaid',
  'overdue',
  'not_invoiced',
  'partly_paid',
]);

const LINE_STATUS_BADGE: Record<
  HrCommissionLineStatusValue,
  'secondary' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const LINE_KIND_BADGE: Record<HrCommissionLineKindValue, 'outline' | 'warning' | 'secondary'> = {
  commission: 'outline',
  clawback: 'warning',
  adjustment: 'secondary',
};

const SETTLEMENT_BADGE: Record<
  HrCommissionSettlementStateValue,
  'success' | 'warning' | 'destructive' | 'secondary' | 'outline'
> = {
  paid: 'success',
  partly_paid: 'warning',
  unpaid: 'warning',
  overdue: 'destructive',
  not_invoiced: 'warning',
  confirmed_order: 'secondary',
  cancelled: 'destructive',
  manual: 'outline',
};

const invalidateHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  const code =
    typeof err.code === 'string'
      ? err.code
      : typeof err.data?.code === 'string'
        ? err.data.code
        : '';
  return (
    err.status === 403 ||
    code === 'FORBIDDEN' ||
    code === 'HR_COMMISSION_DEPARTMENT_FORBIDDEN'
  );
}

/** Extracts domain error code from an oRPC or kernel error payload. */
export function extractCommissionErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as { code?: unknown; data?: { code?: unknown }; message?: unknown };
  if (typeof err.code === 'string' && err.code) return err.code;
  if (typeof err.data?.code === 'string' && err.data.code) return err.data.code;
  if (typeof err.message === 'string' && err.message.includes('HR_COMMISSION_LATER_LINE_EXISTS')) {
    return 'HR_COMMISSION_LATER_LINE_EXISTS';
  }
  return null;
}

export type CommissionKnownErrorKey =
  | 'selfApprovalBlocked'
  | 'runNotDraft'
  | 'laterLineExists'
  | 'departmentForbidden'
  | 'duplicateLine'
  | 'planScopeConflict'
  | 'planInvalidRule'
  | 'planDatesInvalid'
  | 'clawbackSourceInvalid'
  | 'employeeInactive'
  | 'attributionTruncated';

/** Maps backend Stage 39C domain error codes to localized message keys. */
export function commissionErrorKey(code: string | null): CommissionKnownErrorKey | null {
  switch (code) {
    case 'HR_SELF_APPROVAL_BLOCKED':
      return 'selfApprovalBlocked';
    case 'HR_RUN_NOT_DRAFT':
      return 'runNotDraft';
    case 'HR_COMMISSION_LATER_LINE_EXISTS':
      return 'laterLineExists';
    case 'HR_COMMISSION_DEPARTMENT_FORBIDDEN':
      return 'departmentForbidden';
    case 'HR_COMMISSION_DUPLICATE_LINE':
      return 'duplicateLine';
    case 'HR_COMMISSION_PLAN_SCOPE_CONFLICT':
      return 'planScopeConflict';
    case 'HR_COMMISSION_PLAN_INVALID_RULE':
      return 'planInvalidRule';
    case 'HR_COMMISSION_PLAN_DATES_INVALID':
      return 'planDatesInvalid';
    case 'HR_COMMISSION_CLAWBACK_SOURCE_INVALID':
      return 'clawbackSourceInvalid';
    case 'HR_COMMISSION_EMPLOYEE_INACTIVE':
      return 'employeeInactive';
    case 'HR_COMMISSION_ATTRIBUTION_TRUNCATED':
      return 'attributionTruncated';
    default:
      return null;
  }
}

/**
 * Normalizes percentage inputs (rates, splits, refund ratios, attainment thresholds) without treating dots as thousands separators.
 * Ensures 3-decimal backend/preset percentages such as "3.000" or "2.000" stay canonical in Vietnamese locale.
 */
export function normalizeCommissionPctInput(raw: string): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';
  if (compact.includes('.') && compact.includes(',')) return '';
  const canonical = compact.replace(',', '.');
  if (!/^\d{1,5}(?:\.\d{1,3})?$/.test(canonical)) return '';
  return canonical;
}

/** Normalizes localized VND money strings (Vietnamese or English grouping) to canonical dot-decimal format. */
export function normalizeCommissionDecimalInput(
  raw: string,
  locale: 'vi' | 'en' = 'vi',
  allowNegative = false,
): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact) return '';
  const negative = compact.startsWith('-');
  if (negative && !allowNegative) return '';
  const body = negative ? compact.slice(1) : compact;
  if (!body || !/^[\d.,]+$/.test(body)) return '';

  // Allow plain canonical dot-decimal input (e.g. "3.5" or "15000000.50") in either locale when unambiguous.
  if (/^\d+\.\d{1,3}$/.test(body) && !(locale === 'vi' && /^\d{1,3}\.\d{3}$/.test(body))) {
    return `${negative ? '-' : ''}${body}`;
  }

  const groupSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const decParts = body.split(decSep);
  if (decParts.length > 2) return '';

  const integerPart = decParts[0] ?? '';
  const decimalPart = decParts[1];
  if (!integerPart) return '';

  if (integerPart.includes(groupSep)) {
    const groups = integerPart.split(groupSep);
    const first = groups[0] ?? '';
    if (first.length === 0 || first.length > 3 || !/^\d+$/.test(first)) return '';
    for (let i = 1; i < groups.length; i += 1) {
      const grp = groups[i] ?? '';
      if (grp.length !== 3 || !/^\d{3}$/.test(grp)) return '';
    }
  }

  const cleanInteger = integerPart.replaceAll(groupSep, '');
  if (!/^\d+$/.test(cleanInteger)) return '';
  if (decimalPart !== undefined) {
    if (decimalPart.length === 0 || !/^\d{1,3}$/.test(decimalPart)) return '';
    return `${negative ? '-' : ''}${cleanInteger}.${decimalPart}`;
  }
  return `${negative ? '-' : ''}${cleanInteger}`;
}

export interface CommissionApproveGuardContext {
  currentUserId: string | null;
  currentEmployeeId: string | null;
  isSoleOwnerOpc: boolean;
  payrollMonthLocked: boolean;
}

export interface CommissionApproveGuardResult {
  allowed: boolean;
  reason: 'ok' | 'sole_owner_opc' | 'not_draft' | 'payroll_locked' | 'self_approval_blocked';
}

/**
 * Evaluates client-side approval guardrails (mirroring backend anti-self-approval + sole-owner OPC exception).
 * Backend enforcement remains authoritative.
 */
export function canApproveCommissionLine(
  line: Pick<HrCommissionStatementLineView, 'status' | 'employeeId' | 'createdBy'>,
  ctx: CommissionApproveGuardContext,
): CommissionApproveGuardResult {
  if (line.status !== 'draft') {
    return { allowed: false, reason: 'not_draft' };
  }
  if (ctx.payrollMonthLocked) {
    return { allowed: false, reason: 'payroll_locked' };
  }
  const isSelfEmployee = ctx.currentEmployeeId !== null && line.employeeId === ctx.currentEmployeeId;
  const isCreator = ctx.currentUserId !== null && line.createdBy === ctx.currentUserId;
  if (isSelfEmployee || isCreator) {
    if (ctx.isSoleOwnerOpc) {
      return { allowed: true, reason: 'sole_owner_opc' };
    }
    return { allowed: false, reason: 'self_approval_blocked' };
  }
  return { allowed: true, reason: 'ok' };
}

export interface CommissionRejectGuardContext {
  currentEmployeeId: string | null;
  isSoleOwnerOpc: boolean;
  payrollMonthLocked: boolean;
}

export interface CommissionRejectGuardResult {
  allowed: boolean;
  reason: 'ok' | 'sole_owner_opc' | 'not_draft' | 'payroll_locked' | 'self_rejection_blocked';
}

/**
 * Mirrors backend `commissionStatementReject`: blocks beneficiary self-rejection (unless
 * sole-owner OPC), while allowing non-beneficiary draft creators to reject as well as cancel.
 */
export function canRejectCommissionLine(
  line: Pick<HrCommissionStatementLineView, 'status' | 'employeeId'>,
  ctx: CommissionRejectGuardContext,
): CommissionRejectGuardResult {
  if (line.status !== 'draft') {
    return { allowed: false, reason: 'not_draft' };
  }
  if (ctx.payrollMonthLocked) {
    return { allowed: false, reason: 'payroll_locked' };
  }
  const isSelfEmployee = ctx.currentEmployeeId !== null && line.employeeId === ctx.currentEmployeeId;
  if (isSelfEmployee) {
    if (ctx.isSoleOwnerOpc) {
      return { allowed: true, reason: 'sole_owner_opc' };
    }
    return { allowed: false, reason: 'self_rejection_blocked' };
  }
  return { allowed: true, reason: 'ok' };
}

export interface DeterministicCommissionFlags {
  unpaidOrderRiskCount: number;
  clawbackOrDuplicateCount: number;
  marginSpikeFlagged: boolean;
  commissionMarginPct: string;
  unpaidLineIds: ReadonlySet<string>;
  clawbackOrDuplicateLineIds: ReadonlySet<string>;
}

/**
 * Computes Ly's 3 zero-LLM deterministic checks locally from statement lines using decimal.js.
 * Keeps checks visible immediately even when AI is off or before requesting a narrative brief.
 */
export function computeDeterministicCommissionFlags(
  items: readonly HrCommissionStatementLineView[],
): DeterministicCommissionFlags {
  const unpaidLineIds = new Set<string>();
  const clawbackOrDuplicateLineIds = new Set<string>();
  const empOrderBuckets = new Map<string, string[]>();
  const orderSplitBuckets = new Map<string, { ids: string[]; totalSplit: ReturnType<typeof money> }>();

  let totalPositiveCommission = money('0');
  let totalEligibleRevenue = money('0');

  for (const line of items) {
    const active = line.status === 'draft' || line.status === 'approved';
    if (!active) continue;

    let amount = money('0');
    let revenue = money('0');
    let split = money('0');
    try {
      amount = money(line.commissionAmountVnd);
      revenue = money(line.eligibleRevenueVnd);
      split = money(line.splitPct);
    } catch {
      continue;
    }

    if (line.lineKind === 'commission' && amount.greaterThan(0)) {
      totalPositiveCommission = totalPositiveCommission.plus(amount);
      if (revenue.greaterThan(0)) {
        totalEligibleRevenue = totalEligibleRevenue.plus(revenue);
      }
      if (UNPAID_RISK_STATES.has(line.settlementState)) {
        unpaidLineIds.add(line.id);
      }
      if (line.sourceOrderId) {
        const empKey = `${line.employeeId}:${line.sourceOrderId}`;
        const empList = empOrderBuckets.get(empKey) ?? [];
        empList.push(line.id);
        empOrderBuckets.set(empKey, empList);

        const orderBucket = orderSplitBuckets.get(line.sourceOrderId) ?? {
          ids: [],
          totalSplit: money('0'),
        };
        orderBucket.ids.push(line.id);
        orderBucket.totalSplit = orderBucket.totalSplit.plus(split);
        orderSplitBuckets.set(line.sourceOrderId, orderBucket);
      }
    }

    if (line.settlementState === 'cancelled' || (line.lineKind === 'clawback' && line.status === 'draft')) {
      clawbackOrDuplicateLineIds.add(line.id);
    }
  }

  for (const ids of empOrderBuckets.values()) {
    if (ids.length > 1) {
      for (const id of ids) clawbackOrDuplicateLineIds.add(id);
    }
  }

  for (const bucket of orderSplitBuckets.values()) {
    if (bucket.totalSplit.greaterThan(money('100'))) {
      for (const id of bucket.ids) clawbackOrDuplicateLineIds.add(id);
    }
  }

  let marginSpikeFlagged = false;
  let commissionMarginPct = '0';
  if (totalEligibleRevenue.greaterThan(0) && totalPositiveCommission.greaterThan(0)) {
    const pct = totalPositiveCommission.mul(100).div(totalEligibleRevenue);
    commissionMarginPct = pct.toFixed(1);
    marginSpikeFlagged = pct.greaterThan(money('25'));
  }

  return {
    unpaidOrderRiskCount: unpaidLineIds.size,
    clawbackOrDuplicateCount: clawbackOrDuplicateLineIds.size,
    marginSpikeFlagged,
    commissionMarginPct,
    unpaidLineIds,
    clawbackOrDuplicateLineIds,
  };
}

/**
 * Ensures scanned clawback candidates are only submitted into the exact payroll period
 * for which the scan ran, preventing candidates from month A from being drafted into month B.
 */
export function isClawbackScanValidForPeriod(
  scanMonth: string | null,
  activeMonth: string,
): boolean {
  const trimmed = activeMonth.trim();
  if (!MONTH_RE.test(trimmed)) return false;
  return scanMonth !== null && scanMonth === trimmed;
}

interface ClawbackDraftItemInput {
  sourceLineId: string;
  refundRatioPct: string;
  note: string | null;
}

type ClawbackDraftParseResult =
  | { ok: true; items: ClawbackDraftItemInput[] }
  | { ok: false; errorCode: 'invalidRefundRatio'; invalidSourceLineId: string };

/**
 * Validates every selected clawback candidate's refund ratio strictly against (0, 100].
 * Never silently falls back to the scan suggestion when a user types an invalid ratio.
 */
export function parseClawbackDraftItems(
  candidates: readonly HrCommissionClawbackCandidate[],
  selected: Readonly<Record<string, boolean>>,
  ratios: Readonly<Record<string, string>>,
  notes: Readonly<Record<string, string>>,
): ClawbackDraftParseResult {
  const items: ClawbackDraftItemInput[] = [];
  for (const c of candidates) {
    if (c.hasExistingClawback || !selected[c.sourceLineId]) continue;
    const rawRatio = ratios[c.sourceLineId] ?? c.suggestedRefundRatioPct;
    const normalized = normalizeCommissionPctInput(rawRatio);
    if (!normalized || !RATE_PCT_RE.test(normalized) || money(normalized).lessThanOrEqualTo(0)) {
      return { ok: false, errorCode: 'invalidRefundRatio', invalidSourceLineId: c.sourceLineId };
    }
    items.push({
      sourceLineId: c.sourceLineId,
      refundRatioPct: normalized,
      note: notes[c.sourceLineId]?.trim() || null,
    });
  }
  return { ok: true, items };
}

function downloadBase64Xlsx(filename: string, mimeType: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

interface TierDraftRow {
  min: string;
  max: string;
  ratePct: string;
}

type PlanScopeKind = 'org' | 'department' | 'employee';

interface PlanFormDraft {
  planId: string | null;
  name: string;
  presetKind: HrCommissionPresetKindValue;
  recognitionBasis: HrCommissionRecognitionBasisValue;
  revenueBasis: HrCommissionRevenueBasisValue;
  flatRatePct: string;
  tiers: TierDraftRow[];
  defaultClawbackEnabled: boolean;
  scopeKind: PlanScopeKind;
  departmentId: string;
  employeeId: string;
  isDefault: boolean;
  effectiveFrom: string;
  effectiveTo: string;
  note: string;
}

function tierToDraftRow(tier: HrCommissionTier): TierDraftRow {
  if ('minVnd' in tier) {
    return { min: tier.minVnd, max: tier.maxVnd ?? '', ratePct: tier.ratePct };
  }
  return { min: tier.minAttainmentPct, max: tier.maxAttainmentPct ?? '', ratePct: tier.ratePct };
}

function defaultTiersForPresetKind(
  kind: HrCommissionPresetKindValue,
  currency = 'VND',
): TierDraftRow[] {
  if (kind === 'progressive_tiers') {
    if (currency !== 'VND') {
      return [{ min: '0', max: '', ratePct: '2' }];
    }
    return [
      { min: '0', max: '100000000', ratePct: '2' },
      { min: '100000000', max: '300000000', ratePct: '3.5' },
      { min: '300000000', max: '', ratePct: '5' },
    ];
  }
  if (kind === 'quota_attainment') {
    return [
      { min: '0', max: '80', ratePct: '1' },
      { min: '80', max: '100', ratePct: '3' },
      { min: '100', max: '', ratePct: '5' },
    ];
  }
  return [];
}

function createInitialPlanDraft(): PlanFormDraft {
  return {
    planId: null,
    name: '',
    presetKind: 'flat_rate',
    recognitionBasis: 'collected_131',
    revenueBasis: 'subtotal_ex_vat',
    flatRatePct: '3',
    tiers: [],
    defaultClawbackEnabled: true,
    scopeKind: 'org',
    departmentId: '',
    employeeId: '',
    isDefault: true,
    effectiveFrom: '',
    effectiveTo: '',
    note: '',
  };
}

function planToDraft(plan: HrCommissionPlanView): PlanFormDraft {
  const scopeKind: PlanScopeKind = plan.employeeId
    ? 'employee'
    : plan.departmentId
      ? 'department'
      : 'org';
  return {
    planId: plan.id,
    name: plan.name,
    presetKind: plan.presetKind,
    recognitionBasis: plan.recognitionBasis,
    revenueBasis: plan.revenueBasis,
    flatRatePct: plan.flatRatePct ?? '3',
    tiers: plan.tiers.map(tierToDraftRow),
    defaultClawbackEnabled: plan.defaultClawbackEnabled,
    scopeKind,
    departmentId: plan.departmentId ?? '',
    employeeId: plan.employeeId ?? '',
    isDefault: plan.isDefault,
    effectiveFrom: plan.effectiveFrom ?? '',
    effectiveTo: plan.effectiveTo ?? '',
    note: plan.note ?? '',
  };
}

function presetToDraft(preset: HrCommissionPresetView, locale: 'vi' | 'en'): PlanFormDraft {
  return {
    planId: null,
    name: locale === 'en' ? preset.nameEn : preset.nameVi,
    presetKind: preset.presetKind,
    recognitionBasis: preset.recognitionBasis,
    revenueBasis: preset.revenueBasis,
    flatRatePct: preset.flatRatePct ?? '3',
    tiers: preset.tiers.map(tierToDraftRow),
    defaultClawbackEnabled: preset.defaultClawbackEnabled,
    scopeKind: 'org',
    departmentId: '',
    employeeId: '',
    isDefault: true,
    effectiveFrom: '',
    effectiveTo: '',
    note: '',
  };
}

export interface HrSalesCommissionWorkbenchProps {
  /**
   * 'admin': mounted on /hr/employees Approvals tab (Owner/Admin full workbench).
   * 'department_self': mounted on /hr/my for L1 department managers (department-scoped review only, zero salary/plan/sync queries).
   */
  mode?: 'admin' | 'department_self' | undefined;
  /** Available legal entities (admin mode). */
  entities?: readonly LegalEntity[] | undefined;
  /** Active departments for scoping & filtering (admin mode). */
  departments?: readonly HrDepartmentView[] | undefined;
  /** Employees list for scoping & manual entry (admin mode). */
  employees?: readonly HrEmployeeSummary[] | undefined;
  /** Optional current actor userId for anti-self-approval UI guardrails. */
  currentUserId?: string | null | undefined;
  /** Optional linked employeeId of the current actor for anti-self-approval UI guardrails. */
  currentEmployeeId?: string | null | undefined;
  /** True when the org has no other owner/admin or department manager reviewer (1-person OPC exception). */
  isSoleOwnerOpc?: boolean | undefined;
  /** Optional initial period month YYYY-MM. */
  initialMonth?: string | undefined;
  /** When true in department_self mode, scrolls and focuses the workbench once loaded. */
  scrollOnReady?: boolean | undefined;
  /** Optional initial drawer/panel states for testing. */
  initialPlanDrawerOpen?: boolean | undefined;
  initialManualFormOpen?: boolean | undefined;
  initialClawbackPanelOpen?: boolean | undefined;
  /** Optional data overrides for SSR/unit testing. */
  listOverride?: HrCommissionStatementListResult | undefined;
  plansOverride?: HrCommissionPlanListResult | undefined;
  previewOverride?: HrCommissionStatementPreviewResult | null | undefined;
  clawbackScanOverride?: HrCommissionClawbackScanResult | null | undefined;
  briefOverride?: HrCommissionBriefResult | null | undefined;
  lockedRunMonthsOverride?: ReadonlySet<string> | undefined;
}

export function HrSalesCommissionWorkbench({
  mode = 'admin',
  entities = [],
  departments = [],
  employees = [],
  currentUserId = null,
  currentEmployeeId = null,
  isSoleOwnerOpc = false,
  initialMonth,
  scrollOnReady = false,
  initialPlanDrawerOpen = false,
  initialManualFormOpen = false,
  initialClawbackPanelOpen = false,
  listOverride,
  plansOverride,
  previewOverride = null,
  clawbackScanOverride = null,
  briefOverride = null,
  lockedRunMonthsOverride,
}: HrSalesCommissionWorkbenchProps = {}) {
  const t = useTranslations('hrEmployees.stage39cCommissions');
  const f = useFormat();
  const commOrgCurrency = useHrCurrency();
  const isVndOrg = commOrgCurrency === 'VND';
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const isAdmin = mode === 'admin';

  const defaultMonth = initialMonth ?? vietnamToday().slice(0, 7);
  const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';

  const [selectedEntityId, setSelectedEntityId] = useState<string>(defaultEntityId);
  const effectiveLegalEntityId =
    isAdmin && selectedEntityId && entities.some((e) => e.id === selectedEntityId)
      ? selectedEntityId
      : isAdmin
        ? defaultEntityId
        : '';

  // Filters
  const [periodMonth, setPeriodMonth] = useState<string>(defaultMonth);
  const [statusFilter, setStatusFilter] = useState<string>(mode === 'department_self' ? 'draft' : '');
  const [lineKindFilter, setLineKindFilter] = useState<string>('');
  const [departmentFilter, setDepartmentFilter] = useState<string>('');
  const [employeeFilter, setEmployeeFilter] = useState<string>('');

  // Panels & drawers
  const [planDrawerOpen, setPlanDrawerOpen] = useState<boolean>(initialPlanDrawerOpen);
  const [includeArchivedPlans, setIncludeArchivedPlans] = useState<boolean>(false);
  const [manualFormOpen, setManualFormOpen] = useState<boolean>(initialManualFormOpen);
  const [clawbackPanelOpen, setClawbackPanelOpen] = useState<boolean>(initialClawbackPanelOpen);
  const [syncConfirmOpen, setSyncConfirmOpen] = useState<boolean>(false);

  // Plan form state
  const [planDraft, setPlanDraft] = useState<PlanFormDraft>(createInitialPlanDraft);
  const [planFormError, setPlanFormError] = useState<string | null>(null);
  const [planSavedNotice, setPlanSavedNotice] = useState<boolean>(false);

  // Attribution controls & results
  const [attrPlanId, setAttrPlanId] = useState<string>('');
  const [attrBasisOverride, setAttrBasisOverride] = useState<string>('');
  const [previewResult, setPreviewResult] = useState<HrCommissionStatementPreviewResult | null>(
    previewOverride,
  );
  const [generateResult, setGenerateResult] = useState<HrCommissionStatementGenerateResult | null>(
    null,
  );

  // Manual batch entry / split / adjustment form
  const [manualEmployeeId, setManualEmployeeId] = useState<string>('');
  const [manualPlanId, setManualPlanId] = useState<string>('');
  const [manualLineKind, setManualLineKind] = useState<HrCommissionLineKindValue>('commission');
  const [manualOrderNumber, setManualOrderNumber] = useState<string>('');
  const [manualOrderDate, setManualOrderDate] = useState<string>('');
  const [manualGrossRevenue, setManualGrossRevenue] = useState<string>('');
  const [manualSplitPct, setManualSplitPct] = useState<string>('100');
  const [manualPriorRevenue, setManualPriorRevenue] = useState<string>('');
  const [manualQuotaTarget, setManualQuotaTarget] = useState<string>('');
  const [manualCommissionAmount, setManualCommissionAmount] = useState<string>('');
  const [manualClawbackOfLineId, setManualClawbackOfLineId] = useState<string>('');
  const [manualRefundRatioPct, setManualRefundRatioPct] = useState<string>('100');
  const [manualNote, setManualNote] = useState<string>('');
  const [manualFormError, setManualFormError] = useState<string | null>(null);
  const [manualSavedNotice, setManualSavedNotice] = useState<boolean>(false);

  // Clawback scan & draft proposal selection
  const [clawbackScanResult, setClawbackScanResult] =
    useState<HrCommissionClawbackScanResult | null>(clawbackScanOverride);
  const [clawbackScanMonth, setClawbackScanMonth] = useState<string | null>(
    clawbackScanOverride ? defaultMonth : null,
  );
  const [selectedClawbacks, setSelectedClawbacks] = useState<Record<string, boolean>>({});
  const [clawbackRatios, setClawbackRatios] = useState<Record<string, string>>({});
  const [clawbackNotes, setClawbackNotes] = useState<Record<string, string>>({});
  const [clawbackFormError, setClawbackFormError] = useState<string | null>(null);
  const [clawbackCreateResult, setClawbackCreateResult] =
    useState<HrCommissionClawbackCreateResult | null>(null);

  // Per-row decision notes, sync/export/brief state, and inspected original line drawer
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [highlightedLineId, setHighlightedLineId] = useState<string | null>(null);
  const [inspectedOriginTarget, setInspectedOriginTarget] = useState<{
    originalLineId: string;
    clawbackLineId: string;
    employeeId: string;
    legalEntityId: string;
  } | null>(null);
  const [syncResult, setSyncResult] = useState<HrCommissionSyncPayrollResult | null>(null);
  const [exportNotice, setExportNotice] = useState<{
    filename: string;
    lineCount: number;
    employeeCount: number;
    payableCommissionVnd: string;
  } | null>(null);
  const [lyBrief, setLyBrief] = useState<HrCommissionBriefResult | null>(briefOverride);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  const prevEntityRef = useRef<string>(effectiveLegalEntityId);
  const prevMonthRef = useRef<string>(periodMonth);
  const prevDepartmentRef = useRef<string>(departmentFilter);
  const prevAttrScopeRef = useRef<string>(`${attrPlanId}|${attrBasisOverride}`);
  const scrolledOnReadyRef = useRef<boolean>(false);
  const lastFocusedOriginKeyRef = useRef<string | null>(null);

  // Reset transient state cleanly when switching legal entity.
  useEffect(() => {
    if (prevEntityRef.current === effectiveLegalEntityId) return;
    prevEntityRef.current = effectiveLegalEntityId;
    setDepartmentFilter('');
    setEmployeeFilter('');
    setAttrPlanId('');
    setPlanDraft(createInitialPlanDraft());
    setPlanFormError(null);
    setManualEmployeeId('');
    setManualPlanId('');
    setManualClawbackOfLineId('');
    setManualFormError(null);
    setHighlightedLineId(null);
    setInspectedOriginTarget(null);
    setPreviewResult(null);
    setGenerateResult(null);
    setClawbackScanResult(null);
    setClawbackScanMonth(null);
    setSelectedClawbacks({});
    setClawbackRatios({});
    setClawbackNotes({});
    setClawbackFormError(null);
    setClawbackCreateResult(null);
    setSyncConfirmOpen(false);
    setSyncResult(null);
    setExportNotice(null);
    setLyBrief(null);
    setDecisionNotes({});
    setPlanSavedNotice(false);
    setManualSavedNotice(false);
    setActionFeedback(null);
  }, [effectiveLegalEntityId]);

  // Clear period-scoped results and open sync confirmation when periodMonth changes.
  useEffect(() => {
    if (prevMonthRef.current === periodMonth) return;
    prevMonthRef.current = periodMonth;
    setSyncConfirmOpen(false);
    setSyncResult(null);
    setPreviewResult(null);
    setGenerateResult(null);
    setClawbackScanResult(null);
    setClawbackScanMonth(null);
    setSelectedClawbacks({});
    setClawbackRatios({});
    setClawbackNotes({});
    setClawbackFormError(null);
    setClawbackCreateResult(null);
    setExportNotice(null);
    setLyBrief(null);
  }, [periodMonth]);

  // Clear department-scoped brief when department filter changes.
  useEffect(() => {
    if (prevDepartmentRef.current === departmentFilter) return;
    prevDepartmentRef.current = departmentFilter;
    setLyBrief(null);
  }, [departmentFilter]);

  // Close open payroll sync confirmation whenever any sub-entity filter changes so users
  // never confirm an entity-wide sync while looking at filtered totals.
  useEffect(() => {
    setSyncConfirmOpen(false);
  }, [departmentFilter, employeeFilter, statusFilter, lineKindFilter]);

  // Clear attribution preview/generate output when the selected plan or recognition basis changes.
  useEffect(() => {
    const nextAttrScope = `${attrPlanId}|${attrBasisOverride}`;
    if (prevAttrScopeRef.current === nextAttrScope) return;
    prevAttrScopeRef.current = nextAttrScope;
    setPreviewResult(null);
    setGenerateResult(null);
  }, [attrPlanId, attrBasisOverride]);

  const trimmedMonth = periodMonth.trim();
  const validMonth = MONTH_RE.test(trimmedMonth);
  const hasSubEntityFilters =
    departmentFilter !== '' || employeeFilter !== '' || statusFilter !== '' || lineKindFilter !== '';

  const scopedDepartments = useMemo(() => {
    if (!effectiveLegalEntityId) return departments;
    return departments.filter((d) => d.legalEntityId === effectiveLegalEntityId);
  }, [departments, effectiveLegalEntityId]);

  const scopedEmployees = useMemo(() => {
    const active = employees.filter((e) => e.status === 'active');
    if (!effectiveLegalEntityId) return active;
    return active.filter((e) => e.legalEntityId === effectiveLegalEntityId);
  }, [employees, effectiveLegalEntityId]);

  const statementListQuery = useQuery({
    ...orpc.hr.commission.statement.list.queryOptions({
      input: {
        ...(isAdmin && effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        ...(validMonth ? { periodMonth: trimmedMonth } : {}),
        ...(isAdmin && departmentFilter ? { departmentId: departmentFilter } : {}),
        ...(isAdmin && employeeFilter ? { employeeId: employeeFilter } : {}),
        ...(statusFilter ? { status: statusFilter as HrCommissionLineStatusValue } : {}),
        ...(lineKindFilter ? { lineKind: lineKindFilter as HrCommissionLineKindValue } : {}),
        limit: 200,
      },
    }),
    enabled: listOverride === undefined && (trimmedMonth === '' || validMonth),
    placeholderData: keepPreviousData,
    ...(mode === 'department_self' ? { retry: false } : {}),
    ...ONCE,
  });

  // Plans query runs strictly in admin mode; never called in department_self mode.
  const plansQuery = useQuery({
    ...orpc.hr.commission.plan.list.queryOptions({
      input: {
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        includeInactive: includeArchivedPlans,
      },
    }),
    enabled: isAdmin && plansOverride === undefined,
    ...ONCE,
  });

  // Payroll runs query runs strictly in admin mode to detect frozen months; NEVER called in department_self mode.
  const runsQuery = useQuery({
    ...orpc.hr.payroll.runs.list.queryOptions({
      input: {
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        limit: 120,
      },
    }),
    enabled: isAdmin && lockedRunMonthsOverride === undefined && listOverride === undefined,
    ...ONCE,
  });

  const listData = listOverride ?? statementListQuery.data;
  const isStaleListData = listOverride === undefined && statementListQuery.isPlaceholderData;
  const plansData = plansOverride ?? plansQuery.data;

  const lockedRunMonths = useMemo<ReadonlySet<string>>(() => {
    if (lockedRunMonthsOverride) return lockedRunMonthsOverride;
    return new Set(
      (runsQuery.data ?? [])
        .filter((r) => r.status !== 'draft')
        .map((r) => `${r.legalEntityId}:${r.month}`),
    );
  }, [lockedRunMonthsOverride, runsQuery.data]);

  const activeLegalEntityIdForLock = effectiveLegalEntityId || listData?.legalEntityId || '';
  const activePeriodLocked =
    validMonth &&
    activeLegalEntityIdForLock !== '' &&
    lockedRunMonths.has(`${activeLegalEntityIdForLock}:${trimmedMonth}`);

  const periodScopeKey = `${effectiveLegalEntityId}|${trimmedMonth}`;
  const periodScopeKeyRef = useRef<string>(periodScopeKey);
  periodScopeKeyRef.current = periodScopeKey;

  const attributionScopeKey = `${effectiveLegalEntityId}|${trimmedMonth}|${attrPlanId}|${attrBasisOverride}`;
  const attributionScopeKeyRef = useRef<string>(attributionScopeKey);
  attributionScopeKeyRef.current = attributionScopeKey;

  const briefScopeKey = `${activeLegalEntityIdForLock}|${validMonth ? trimmedMonth : ''}|${departmentFilter}|${locale}`;
  const briefScopeKeyRef = useRef<string>(briefScopeKey);
  briefScopeKeyRef.current = briefScopeKey;

  useEffect(() => {
    if (!scrollOnReady || mode !== 'department_self' || !listData || scrolledOnReadyRef.current) return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-department-commission-workbench');
    if (!el) return;
    scrolledOnReadyRef.current = true;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    }
    if (typeof el.focus === 'function') {
      el.focus({ preventScroll: true });
    }
  }, [scrollOnReady, mode, listData]);

  const presets: readonly HrCommissionPresetView[] =
    plansData?.presets ??
    VN_SME_COMMISSION_PRESETS.map((p) => ({
      code: p.code,
      nameVi: p.nameVi,
      nameEn: p.nameEn,
      presetKind: p.presetKind,
      recognitionBasis: p.recognitionBasis,
      revenueBasis: p.revenueBasis,
      flatRatePct: p.flatRatePct,
      tiers: [...p.tiers],
      defaultClawbackEnabled: p.defaultClawbackEnabled,
    }));

  const activePlans = useMemo(
    () => (plansData?.items ?? []).filter((p) => p.active),
    [plansData?.items],
  );

  const items = listData?.items ?? [];
  const lineById = useMemo(() => new Map(items.map((l) => [l.id, l])), [items]);

  const deterministicFlags = useMemo(() => computeDeterministicCommissionFlags(items), [items]);

  const targetManualEmployeeId = manualEmployeeId || scopedEmployees[0]?.id || '';

  // Dedicated all-period query of approved commission lines for the selected employee when recording
  // a manual clawback, so cross-month clawbacks (e.g. refunding a prior month's order in apps_off mode)
  // are never hidden by the table's active periodMonth or status filter.
  const manualClawbackSourcesQuery = useQuery({
    ...orpc.hr.commission.statement.list.queryOptions({
      input: {
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        employeeId: targetManualEmployeeId,
        status: 'approved',
        lineKind: 'commission',
        limit: 200,
      },
    }),
    enabled:
      isAdmin &&
      listOverride === undefined &&
      manualFormOpen &&
      manualLineKind === 'clawback' &&
      targetManualEmployeeId !== '',
    ...ONCE,
  });

  const inspectedOriginFromTable = inspectedOriginTarget
    ? (lineById.get(inspectedOriginTarget.originalLineId) ?? null)
    : null;

  // Fetch the referenced original line in isolation without modifying active table filters when
  // a clawback points to an approved commission line from an earlier month or filtered-out view.
  const inspectedOriginQuery = useQuery({
    ...orpc.hr.commission.statement.list.queryOptions({
      input: {
        ...(isAdmin && (inspectedOriginTarget?.legalEntityId || effectiveLegalEntityId)
          ? { legalEntityId: inspectedOriginTarget?.legalEntityId || effectiveLegalEntityId }
          : {}),
        ...(inspectedOriginTarget ? { employeeId: inspectedOriginTarget.employeeId } : {}),
        status: 'approved',
        lineKind: 'commission',
        limit: 500,
      },
    }),
    enabled:
      inspectedOriginTarget !== null &&
      inspectedOriginFromTable === null &&
      listOverride === undefined,
    ...ONCE,
  });

  const inspectedOriginLine = useMemo<HrCommissionStatementLineView | null>(() => {
    if (!inspectedOriginTarget) return null;
    if (inspectedOriginFromTable) return inspectedOriginFromTable;
    return (
      inspectedOriginQuery.data?.items.find((l) => l.id === inspectedOriginTarget.originalLineId) ??
      null
    );
  }, [inspectedOriginFromTable, inspectedOriginQuery.data?.items, inspectedOriginTarget]);

  const manualClawbackSourcesLoading =
    listOverride === undefined &&
    manualFormOpen &&
    manualLineKind === 'clawback' &&
    targetManualEmployeeId !== '' &&
    manualClawbackSourcesQuery.isLoading;

  const manualClawbackSourcesError =
    listOverride === undefined &&
    manualFormOpen &&
    manualLineKind === 'clawback' &&
    targetManualEmployeeId !== ''
      ? manualClawbackSourcesQuery.error
      : null;

  const approvedPositiveLinesForManualEmployee = useMemo(() => {
    if (!targetManualEmployeeId) return [];
    const sourcePool =
      listOverride !== undefined ? items : (manualClawbackSourcesQuery.data?.items ?? []);
    return sourcePool.filter(
      (l) =>
        l.employeeId === targetManualEmployeeId &&
        l.status === 'approved' &&
        l.lineKind === 'commission' &&
        money(l.commissionAmountVnd).greaterThan(0),
    );
  }, [items, listOverride, manualClawbackSourcesQuery.data?.items, targetManualEmployeeId]);

  const linkedUserByEmployeeId = useMemo(
    () => new Map(employees.map((e) => [e.id, e.linkedUserId])),
    [employees],
  );

  const renderDomainError = (err: unknown): string => {
    const key = commissionErrorKey(extractCommissionErrorCode(err));
    if (key) return t(`errors.${key}`);
    return errorMessage(err);
  };

  // Mutations
  const savePlanMut = useMutation({
    mutationFn: () => {
      const normalizedFlat =
        planDraft.presetKind === 'flat_rate'
          ? normalizeCommissionPctInput(planDraft.flatRatePct)
          : null;
      const tiers: HrCommissionTier[] =
        planDraft.presetKind === 'flat_rate'
          ? []
          : planDraft.tiers.map((row) => {
              const rateVal = normalizeCommissionPctInput(row.ratePct);
              if (planDraft.presetKind === 'progressive_tiers') {
                const minVal = normalizeCommissionDecimalInput(row.min, locale);
                const maxVal = row.max.trim()
                  ? normalizeCommissionDecimalInput(row.max, locale)
                  : null;
                return { minVnd: minVal, maxVnd: maxVal, ratePct: rateVal };
              }
              const minPct = normalizeCommissionPctInput(row.min);
              const maxPct = row.max.trim() ? normalizeCommissionPctInput(row.max) : null;
              return { minAttainmentPct: minPct, maxAttainmentPct: maxPct, ratePct: rateVal };
            });

      return client.hr.commission.plan.upsert({
        ...(planDraft.planId ? { planId: planDraft.planId } : {}),
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        name: planDraft.name.trim(),
        presetKind: planDraft.presetKind,
        recognitionBasis: planDraft.recognitionBasis,
        revenueBasis: planDraft.revenueBasis,
        flatRatePct: normalizedFlat,
        tiers,
        defaultClawbackEnabled: planDraft.defaultClawbackEnabled,
        departmentId:
          planDraft.scopeKind === 'department' && planDraft.departmentId
            ? planDraft.departmentId
            : null,
        employeeId:
          planDraft.scopeKind === 'employee' && planDraft.employeeId ? planDraft.employeeId : null,
        isDefault: planDraft.scopeKind === 'org' ? planDraft.isDefault : false,
        effectiveFrom: planDraft.effectiveFrom.trim() || null,
        effectiveTo: planDraft.effectiveTo.trim() || null,
        note: planDraft.note.trim() || null,
      });
    },
    onSuccess: async () => {
      setPlanFormError(null);
      setPlanSavedNotice(true);
      setPlanDraft(createInitialPlanDraft());
      await invalidateHr();
    },
  });

  const archivePlanMut = useMutation({
    mutationFn: (planId: string) => client.hr.commission.plan.archive({ planId }),
    onSuccess: async () => {
      setPlanSavedNotice(false);
      await invalidateHr();
    },
  });

  const previewMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = attributionScopeKeyRef.current;
      const result = await client.hr.commission.statement.preview({
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        periodMonth: trimmedMonth,
        ...(attrPlanId ? { planId: attrPlanId } : {}),
        ...(attrBasisOverride
          ? { recognitionBasisOverride: attrBasisOverride as HrCommissionRecognitionBasisValue }
          : {}),
        limit: 500,
      });
      return { result, scopeAtRequest };
    },
    onSuccess: ({ result, scopeAtRequest }) => {
      if (scopeAtRequest !== attributionScopeKeyRef.current) return;
      setPreviewResult(result);
      setGenerateResult(null);
    },
  });

  const generateMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = attributionScopeKeyRef.current;
      const result = await client.hr.commission.statement.generate({
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        periodMonth: trimmedMonth,
        ...(attrPlanId ? { planId: attrPlanId } : {}),
        ...(attrBasisOverride
          ? { recognitionBasisOverride: attrBasisOverride as HrCommissionRecognitionBasisValue }
          : {}),
      });
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ result, scopeAtRequest }) => {
      if (scopeAtRequest === attributionScopeKeyRef.current) {
        setGenerateResult(result);
        setPreviewResult(null);
      }
      await invalidateHr();
    },
  });

  type ManualCreateInput = Parameters<typeof client.hr.commission.statement.createManual>[0];

  const createManualMut = useMutation({
    mutationFn: async (payload: ManualCreateInput) => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.statement.createManual(payload);
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setManualFormError(null);
        setManualSavedNotice(true);
        setManualOrderNumber('');
        setManualGrossRevenue('');
        setManualCommissionAmount('');
        setManualNote('');
      }
      await invalidateHr();
    },
  });

  const scanClawbacksMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const monthAtRequest = validMonth ? trimmedMonth : null;
      const result = await client.hr.commission.clawback.scan({
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        ...(monthAtRequest ? { periodMonth: monthAtRequest } : {}),
        lookbackMonths: 6,
      });
      return { result, scopeAtRequest, monthAtRequest };
    },
    onSuccess: ({ result, scopeAtRequest, monthAtRequest }) => {
      if (scopeAtRequest !== periodScopeKeyRef.current) return;
      setClawbackScanResult(result);
      setClawbackScanMonth(monthAtRequest);
      setClawbackPanelOpen(true);
      setClawbackFormError(null);
      setClawbackCreateResult(null);
      const nextSelected: Record<string, boolean> = {};
      const nextRatios: Record<string, string> = {};
      for (const c of result.candidates) {
        if (!c.hasExistingClawback) {
          nextSelected[c.sourceLineId] = true;
        }
        nextRatios[c.sourceLineId] = c.suggestedRefundRatioPct;
      }
      setSelectedClawbacks(nextSelected);
      setClawbackRatios(nextRatios);
      setClawbackNotes({});
    },
    onError: () => {
      setClawbackPanelOpen(true);
    },
  });

  const createClawbacksMut = useMutation({
    mutationFn: async (itemsToCreate: ClawbackDraftItemInput[]) => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const CHUNK_SIZE = 100;
      let createdCount = 0;
      let skippedDuplicateCount = 0;
      const createdLineIds: string[] = [];
      let totalClawback = money('0');
      let lastLegalEntityId = effectiveLegalEntityId;
      for (let i = 0; i < itemsToCreate.length; i += CHUNK_SIZE) {
        const chunk = itemsToCreate.slice(i, i + CHUNK_SIZE);
        const batchRes = await client.hr.commission.clawback.create({
          ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
          periodMonth: trimmedMonth,
          items: chunk,
        });
        lastLegalEntityId = batchRes.legalEntityId;
        createdCount += batchRes.createdCount;
        skippedDuplicateCount += batchRes.skippedDuplicateCount;
        createdLineIds.push(...batchRes.createdLineIds);
        totalClawback = totalClawback.plus(money(batchRes.totalClawbackVnd));
      }
      const result: HrCommissionClawbackCreateResult = {
        legalEntityId: lastLegalEntityId,
        periodMonth: trimmedMonth,
        createdCount,
        skippedDuplicateCount,
        createdLineIds,
        totalClawbackVnd: toMoney(totalClawback),
      };
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ result, scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setClawbackFormError(null);
        setClawbackCreateResult(result);
        setSelectedClawbacks({});
      }
      await invalidateHr();
    },
  });

  const approveMut = useMutation({
    mutationFn: async ({ lineId, decisionNote }: { lineId: string; decisionNote?: string }) => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.statement.approve({
        lineId,
        ...(decisionNote ? { decisionNote } : {}),
      });
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ result, scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setActionFeedback(
          result.selfApproved ? t('approvedSoleOwnerNotice') : t('approvedNotice'),
        );
      }
      await invalidateHr();
    },
  });

  const rejectMut = useMutation({
    mutationFn: async ({ lineId, decisionNote }: { lineId: string; decisionNote: string }) => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.statement.reject({ lineId, decisionNote });
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setActionFeedback(t('rejectedNotice'));
      }
      await invalidateHr();
    },
  });

  const cancelMut = useMutation({
    mutationFn: async (lineId: string) => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.statement.cancel({ lineId });
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setActionFeedback(t('cancelledNotice'));
      }
      await invalidateHr();
    },
  });

  const syncPayrollMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.syncPayroll({
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        periodMonth: trimmedMonth,
      });
      return { result, scopeAtRequest };
    },
    onSuccess: async ({ result, scopeAtRequest }) => {
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setSyncResult(result);
        setSyncConfirmOpen(false);
      }
      await invalidateHr();
    },
  });

  const exportXlsxMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = periodScopeKeyRef.current;
      const result = await client.hr.commission.exportXlsx({
        ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        ...(validMonth ? { periodMonth: trimmedMonth } : {}),
        ...(departmentFilter ? { departmentId: departmentFilter } : {}),
        ...(employeeFilter ? { employeeId: employeeFilter } : {}),
        ...(statusFilter ? { status: statusFilter as HrCommissionLineStatusValue } : {}),
        ...(lineKindFilter ? { lineKind: lineKindFilter as HrCommissionLineKindValue } : {}),
        lang: locale,
      });
      return { result, scopeAtRequest };
    },
    onSuccess: ({ result, scopeAtRequest }) => {
      downloadBase64Xlsx(result.filename, result.mimeType, result.base64);
      if (scopeAtRequest === periodScopeKeyRef.current) {
        setExportNotice({
          filename: result.filename,
          lineCount: result.lineCount,
          employeeCount: result.employeeCount,
          payableCommissionVnd: result.payableCommissionVnd,
        });
      }
    },
  });

  const lyBriefMut = useMutation({
    mutationFn: async () => {
      const scopeAtRequest = briefScopeKeyRef.current;
      const result = await client.hr.commission.brief({
        ...(isAdmin && effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
        periodMonth: trimmedMonth,
        ...(isAdmin && departmentFilter ? { departmentId: departmentFilter } : {}),
        lang: locale,
      });
      return { result, scopeAtRequest };
    },
    onSuccess: ({ result, scopeAtRequest }) => {
      if (scopeAtRequest !== briefScopeKeyRef.current) return;
      setLyBrief(result);
    },
  });

  const handlePlanSubmit = (e: FormEvent) => {
    e.preventDefault();
    setPlanFormError(null);
    setPlanSavedNotice(false);

    if (!planDraft.name.trim()) {
      setPlanFormError(t('planValidation.nameRequired'));
      return;
    }
    if (planDraft.scopeKind === 'department' && !planDraft.departmentId) {
      setPlanFormError(t('planValidation.departmentRequired'));
      return;
    }
    if (planDraft.scopeKind === 'employee' && !planDraft.employeeId) {
      setPlanFormError(t('planValidation.employeeRequired'));
      return;
    }
    if (
      (planDraft.effectiveFrom.trim() && !DATE_RE.test(planDraft.effectiveFrom.trim())) ||
      (planDraft.effectiveTo.trim() && !DATE_RE.test(planDraft.effectiveTo.trim()))
    ) {
      setPlanFormError(t('planValidation.invalidDates'));
      return;
    }
    if (
      planDraft.effectiveFrom.trim() &&
      planDraft.effectiveTo.trim() &&
      planDraft.effectiveTo.trim() < planDraft.effectiveFrom.trim()
    ) {
      setPlanFormError(t('errors.planDatesInvalid'));
      return;
    }
    if (planDraft.presetKind === 'flat_rate') {
      const rate = normalizeCommissionPctInput(planDraft.flatRatePct);
      if (!rate || !RATE_PCT_RE.test(rate)) {
        setPlanFormError(t('planValidation.invalidRate'));
        return;
      }
    } else {
      if (planDraft.tiers.length === 0) {
        setPlanFormError(t('planValidation.tiersRequired'));
        return;
      }
      for (const tier of planDraft.tiers) {
        const minVal =
          planDraft.presetKind === 'progressive_tiers'
            ? normalizeCommissionDecimalInput(tier.min, locale)
            : normalizeCommissionPctInput(tier.min);
        const maxVal = tier.max.trim()
          ? planDraft.presetKind === 'progressive_tiers'
            ? normalizeCommissionDecimalInput(tier.max, locale)
            : normalizeCommissionPctInput(tier.max)
          : null;
        const rateVal = normalizeCommissionPctInput(tier.ratePct);
        const minOk =
          planDraft.presetKind === 'progressive_tiers'
            ? NON_NEGATIVE_MONEY_RE.test(minVal)
            : ATTAINMENT_PCT_RE.test(minVal);
        const maxOk =
          maxVal === null ||
          (planDraft.presetKind === 'progressive_tiers'
            ? NON_NEGATIVE_MONEY_RE.test(maxVal)
            : ATTAINMENT_PCT_RE.test(maxVal));
        if (!minOk || !maxOk || !RATE_PCT_RE.test(rateVal)) {
          setPlanFormError(t('planValidation.invalidTier'));
          return;
        }
      }
    }

    savePlanMut.mutate();
  };

  const handleManualSubmit = (e: FormEvent) => {
    e.preventDefault();
    setManualFormError(null);
    setManualSavedNotice(false);

    if (!validMonth) {
      setManualFormError(t('manualValidation.monthRequired'));
      return;
    }
    const targetEmpId = manualEmployeeId || scopedEmployees[0]?.id || '';
    if (!targetEmpId) {
      setManualFormError(t('manualValidation.employeeRequired'));
      return;
    }
    const splitVal = normalizeCommissionPctInput(manualSplitPct || '100');
    if (!splitVal || !RATE_PCT_RE.test(splitVal) || money(splitVal).lessThanOrEqualTo(0)) {
      setManualFormError(t('manualValidation.invalidSplit'));
      return;
    }

    let grossRev: string | undefined;
    let priorRev: string | undefined;
    let quotaVal: string | null = null;
    let refundVal: string | undefined;
    let adjustmentAmt: string | undefined;

    if (manualLineKind === 'commission') {
      if (!manualGrossRevenue.trim()) {
        setManualFormError(t('manualValidation.grossRevenueRequired'));
        return;
      }
      const cleanedGross = normalizeCommissionDecimalInput(manualGrossRevenue, locale);
      if (!cleanedGross || !NON_NEGATIVE_MONEY_RE.test(cleanedGross)) {
        setManualFormError(t('manualValidation.invalidAmount'));
        return;
      }
      grossRev = cleanedGross;
      if (manualPriorRevenue.trim()) {
        const cleanedPrior = normalizeCommissionDecimalInput(manualPriorRevenue, locale);
        if (!cleanedPrior || !NON_NEGATIVE_MONEY_RE.test(cleanedPrior)) {
          setManualFormError(t('manualValidation.invalidAmount'));
          return;
        }
        priorRev = cleanedPrior;
      }
      if (manualQuotaTarget.trim()) {
        const cleanedQuota = normalizeCommissionDecimalInput(manualQuotaTarget, locale);
        if (!cleanedQuota || !NON_NEGATIVE_MONEY_RE.test(cleanedQuota)) {
          setManualFormError(t('manualValidation.invalidAmount'));
          return;
        }
        quotaVal = cleanedQuota;
      }
    } else if (manualLineKind === 'clawback') {
      if (!manualClawbackOfLineId) {
        setManualFormError(t('manualValidation.originalLineRequired'));
        return;
      }
      const ratioVal = normalizeCommissionPctInput(manualRefundRatioPct || '100');
      if (!ratioVal || !RATE_PCT_RE.test(ratioVal) || money(ratioVal).lessThanOrEqualTo(0)) {
        setManualFormError(t('manualValidation.invalidRefundRatio'));
        return;
      }
      refundVal = ratioVal;
    } else {
      // Backend enforces adjustment commissionAmountVnd >= 0 (modules/hr/src/sales-commission.ts:1476);
      // downward deductions must use lineKind === 'clawback' (not negative adjustments).
      const cleaned = normalizeCommissionDecimalInput(manualCommissionAmount, locale, false);
      if (!cleaned || !NON_NEGATIVE_MONEY_RE.test(cleaned)) {
        setManualFormError(t('manualValidation.invalidAmount'));
        return;
      }
      adjustmentAmt = cleaned;
    }
    if (manualOrderDate.trim() && !DATE_RE.test(manualOrderDate.trim())) {
      setManualFormError(t('manualValidation.invalidDate'));
      return;
    }

    createManualMut.mutate({
      ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
      periodMonth: trimmedMonth,
      employeeId: targetEmpId,
      planId: manualPlanId || null,
      lineKind: manualLineKind,
      sourceOrderNumber: manualOrderNumber.trim() || null,
      orderDate: manualOrderDate.trim() || null,
      ...(manualLineKind === 'commission' && grossRev ? { grossRevenueVnd: grossRev } : {}),
      splitPct: splitVal,
      ...(manualLineKind === 'commission' && priorRev ? { priorCumulativeRevenueVnd: priorRev } : {}),
      ...(manualLineKind === 'commission' ? { quotaTargetVnd: quotaVal } : {}),
      ...(manualLineKind === 'clawback' && refundVal
        ? {
            clawbackOfLineId: manualClawbackOfLineId || null,
            refundRatioPct: refundVal,
          }
        : {}),
      ...(adjustmentAmt !== undefined ? { commissionAmountVnd: adjustmentAmt } : {}),
      note: manualNote.trim() || null,
    });
  };

  const handleCreateSelectedClawbacks = () => {
    if (!clawbackScanResult || isStaleListData || !isClawbackScanValidForPeriod(clawbackScanMonth, trimmedMonth)) {
      return;
    }
    setClawbackFormError(null);
    const parsed = parseClawbackDraftItems(
      clawbackScanResult.candidates,
      selectedClawbacks,
      clawbackRatios,
      clawbackNotes,
    );
    if (!parsed.ok) {
      setClawbackFormError(t('manualValidation.invalidRefundRatio'));
      return;
    }
    if (parsed.items.length === 0) return;
    createClawbacksMut.mutate(parsed.items);
  };

  const focusLineElement = (lineId: string): boolean => {
    if (typeof document === 'undefined') return false;
    const rowEl = document.getElementById(`hr-commission-line-${lineId}`);
    if (!rowEl) return false;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof rowEl.scrollIntoView === 'function') {
      rowEl.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
    }
    if (typeof rowEl.focus === 'function') {
      rowEl.focus({ preventScroll: true });
    }
    return true;
  };

  useEffect(() => {
    if (!inspectedOriginTarget) {
      lastFocusedOriginKeyRef.current = null;
      return;
    }
    const focusKey = `${inspectedOriginTarget.clawbackLineId}:${inspectedOriginTarget.originalLineId}`;
    if (lastFocusedOriginKeyRef.current === focusKey) return;
    lastFocusedOriginKeyRef.current = focusKey;
    if (inspectedOriginFromTable) return;
    if (typeof document === 'undefined') return;
    const drawerEl = document.getElementById('hr-commission-origin-detail-drawer');
    if (!drawerEl) return;
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof drawerEl.scrollIntoView === 'function') {
      drawerEl.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
    }
    if (typeof drawerEl.focus === 'function') {
      drawerEl.focus({ preventScroll: true });
    }
  }, [inspectedOriginTarget, inspectedOriginFromTable]);

  const inspectOriginalLine = (clawbackLine: HrCommissionStatementLineView) => {
    if (!clawbackLine.clawbackOfLineId) return;
    if (inspectedOriginTarget?.clawbackLineId === clawbackLine.id) {
      setInspectedOriginTarget(null);
      setHighlightedLineId(null);
      return;
    }
    const originalLineId = clawbackLine.clawbackOfLineId;
    setHighlightedLineId(originalLineId);
    if (lineById.has(originalLineId)) {
      focusLineElement(originalLineId);
    }
    setInspectedOriginTarget({
      originalLineId,
      clawbackLineId: clawbackLine.id,
      employeeId: clawbackLine.employeeId,
      legalEntityId: clawbackLine.legalEntityId,
    });
  };

  // In department_self mode, silently hide if caller is not a department manager (403)
  // or during initial load before any data resolves (never unmount on partial month input).
  if (mode === 'department_self' && listOverride === undefined) {
    if (statementListQuery.isError && isForbiddenQueryError(statementListQuery.error)) {
      return null;
    }
    if (!listData && statementListQuery.isLoading) {
      return null;
    }
  }

  const summary = isStaleListData ? undefined : listData?.summary;
  const hasCarryover =
    summary !== undefined &&
    (summary.art102FloorApplied || money(summary.carryoverClawbackVnd).greaterThan(0));
  const rowBusy = isStaleListData || approveMut.isPending || rejectMut.isPending || cancelMut.isPending;

  const selectedClawbackCount = (clawbackScanResult?.candidates ?? []).filter(
    (c) => !c.hasExistingClawback && selectedClawbacks[c.sourceLineId],
  ).length;

  const lyBriefMatchesActiveMonth =
    lyBrief !== null && validMonth && lyBrief.periodMonth === trimmedMonth;
  const lyBriefMarginSpikeWarn =
    lyBriefMatchesActiveMonth &&
    lyBrief.checks.some(
      (c) => c.code === 'commission_pool_margin_spike' && c.severity === 'warn',
    );
  const showMarginSpikeWarning =
    validMonth &&
    (lyBriefMatchesActiveMonth ? lyBriefMarginSpikeWarn : deterministicFlags.marginSpikeFlagged);

  const fallbackSource = previewResult ?? generateResult;
  const showAppsOffBanner =
    fallbackSource !== null &&
    (fallbackSource.crmUnavailable ||
      fallbackSource.financeUnavailable ||
      fallbackSource.fallbackMode !== 'live');

  return (
    <Card
      id={isAdmin ? 'hr-sales-commission-workbench' : 'hr-department-commission-workbench'}
      tabIndex={-1}
      className="block space-y-4 p-4 outline-none"
      aria-label={isAdmin ? t('title') : t('departmentTitle')}
      data-testid={isAdmin ? 'hr-sales-commission-workbench' : 'hr-department-commission-workbench'}
    >
      {/* Header & Top Actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">
              {isAdmin ? t('title') : t('departmentTitle')}
            </h2>
            {!isAdmin && (
              <Badge variant="outline" data-testid="hr-commission-department-scope-badge">
                {t('departmentScopeBadge')}
              </Badge>
            )}
            {activePeriodLocked && (
              <Badge variant="warning" data-testid="hr-commission-period-locked-badge">
                {t('payrollFrozenBadge')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {isAdmin ? t('subtitle') : t('departmentSubtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && isVndOrg && (
            <>
              <Button
                type="button"
                size="sm"
                variant={planDrawerOpen ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-expanded={planDrawerOpen}
                onClick={() => setPlanDrawerOpen((v) => !v)}
                data-testid="hr-commission-plans-toggle"
              >
                {t('plansBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={manualFormOpen ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-expanded={manualFormOpen}
                onClick={() => setManualFormOpen((v) => !v)}
                data-testid="hr-commission-manual-toggle"
              >
                {t('manualEntryBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={scanClawbacksMut.isPending}
                disabled={scanClawbacksMut.isPending}
                onClick={() => scanClawbacksMut.mutate()}
                data-testid="hr-commission-clawback-scan-btn"
              >
                {t('scanClawbacksBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={exportXlsxMut.isPending}
                disabled={exportXlsxMut.isPending}
                onClick={() => exportXlsxMut.mutate()}
                data-testid="hr-commission-export-xlsx-btn"
              >
                {t('exportXlsxBtn')}
              </Button>
            </>
          )}
          {isVndOrg && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={lyBriefMut.isPending}
              disabled={!validMonth || lyBriefMut.isPending}
              aria-describedby={!validMonth ? 'hr-commission-ly-brief-month-hint' : undefined}
              onClick={() => {
                if (!validMonth) return;
                lyBriefMut.mutate();
              }}
              data-testid="hr-commission-ly-brief-btn"
            >
              {t('lyBriefBtn')}
            </Button>
          )}
        </div>
      </div>

      {isVndOrg && !validMonth && (
        <p
          id="hr-commission-ly-brief-month-hint"
          className="text-xs text-muted-foreground"
          data-testid="hr-commission-ly-brief-month-hint"
        >
          {t('lyBriefMonthRequiredHint')}
        </p>
      )}

      {!isVndOrg && (
        <div
          role="status"
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
          data-testid="hr-commission-vnd-only-notice"
        >
          {t('vndOnlyNotice', { currency: commOrgCurrency })}
        </div>
      )}

      {/* Filters Row */}
      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/20 p-3">
        {isAdmin && entities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="hr-comm-entity" className="text-xs text-muted-foreground">
              {t('legalEntityLabel')}
            </Label>
            <NativeSelect
              id="hr-comm-entity"
              className={PHONE_SELECT_TARGET}
              value={effectiveLegalEntityId}
              onChange={(e) => setSelectedEntityId(e.target.value)}
              data-testid="hr-commission-entity-select"
            >
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        <div className="space-y-1">
          <Label htmlFor="hr-comm-month" className="text-xs text-muted-foreground">
            {t('monthLabel')}
          </Label>
          <Input
            id="hr-comm-month"
            value={periodMonth}
            onChange={(e) => setPeriodMonth(e.target.value)}
            placeholder="YYYY-MM"
            className={`w-32 ${PHONE_TARGET}`}
            data-testid="hr-commission-month-input"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor="hr-comm-status" className="text-xs text-muted-foreground">
            {t('statusLabel')}
          </Label>
          <NativeSelect
            id="hr-comm-status"
            className={PHONE_SELECT_TARGET}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            data-testid="hr-commission-status-filter"
          >
            <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
            {HR_COMMISSION_LINE_STATUS_VALUES.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {t(`statuses.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor="hr-comm-kind" className="text-xs text-muted-foreground">
            {t('lineKindLabel')}
          </Label>
          <NativeSelect
            id="hr-comm-kind"
            className={PHONE_SELECT_TARGET}
            value={lineKindFilter}
            onChange={(e) => setLineKindFilter(e.target.value)}
            data-testid="hr-commission-kind-filter"
          >
            <NativeSelectOption value="">{t('allKinds')}</NativeSelectOption>
            {HR_COMMISSION_LINE_KIND_VALUES.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`lineKinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {isAdmin && scopedDepartments.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-comm-dept" className="text-xs text-muted-foreground">
              {t('departmentLabel')}
            </Label>
            <NativeSelect
              id="hr-comm-dept"
              className={PHONE_SELECT_TARGET}
              value={departmentFilter}
              onChange={(e) => setDepartmentFilter(e.target.value)}
              data-testid="hr-commission-department-filter"
            >
              <NativeSelectOption value="">{t('allDepartments')}</NativeSelectOption>
              {scopedDepartments.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        {isAdmin && scopedEmployees.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-comm-emp" className="text-xs text-muted-foreground">
              {t('employeeLabel')}
            </Label>
            <NativeSelect
              id="hr-comm-emp"
              className={PHONE_SELECT_TARGET}
              value={employeeFilter}
              onChange={(e) => setEmployeeFilter(e.target.value)}
              data-testid="hr-commission-employee-filter"
            >
              <NativeSelectOption value="">{t('allEmployees')}</NativeSelectOption>
              {scopedEmployees.map((emp) => (
                <NativeSelectOption key={emp.id} value={emp.id}>
                  {emp.displayName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {/* CRM + Finance 131 Attribution Bar (Owner/Admin only, VND-only engine) */}
      {isAdmin && isVndOrg && (
        <div
          className="flex flex-wrap items-end justify-between gap-3 rounded-lg border border-border bg-muted/10 p-3"
          data-testid="hr-commission-attribution-bar"
        >
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="hr-comm-attr-plan" className="text-xs text-muted-foreground">
                {t('attributionPlanLabel')}
              </Label>
              <NativeSelect
                id="hr-comm-attr-plan"
                className={PHONE_SELECT_TARGET}
                value={attrPlanId}
                onChange={(e) => setAttrPlanId(e.target.value)}
                data-testid="hr-commission-attr-plan-select"
              >
                <NativeSelectOption value="">{t('attributionPlanAuto')}</NativeSelectOption>
                {activePlans.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-comm-attr-basis" className="text-xs text-muted-foreground">
                {t('attributionBasisLabel')}
              </Label>
              <NativeSelect
                id="hr-comm-attr-basis"
                className={PHONE_SELECT_TARGET}
                value={attrBasisOverride}
                onChange={(e) => setAttrBasisOverride(e.target.value)}
                data-testid="hr-commission-attr-basis-select"
              >
                <NativeSelectOption value="">{t('attributionBasisPlanDefault')}</NativeSelectOption>
                {HR_COMMISSION_RECOGNITION_BASIS_VALUES.map((b) => (
                  <NativeSelectOption key={b} value={b}>
                    {t(`recognitionBases.${b}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={previewMut.isPending}
              disabled={!validMonth || previewMut.isPending || generateMut.isPending}
              onClick={() => previewMut.mutate()}
              data-testid="hr-commission-preview-btn"
            >
              {t('previewAttributionBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={generateMut.isPending}
              disabled={
                !validMonth ||
                activePeriodLocked ||
                isStaleListData ||
                generateMut.isPending ||
                previewMut.isPending
              }
              onClick={() => generateMut.mutate()}
              data-testid="hr-commission-generate-btn"
            >
              {t('generateDraftsBtn')}
            </Button>
          </div>
        </div>
      )}

      {/* Apps-Off Fallback Banner */}
      {isAdmin && showAppsOffBanner && fallbackSource && (
        <div
          role="status"
          className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
          data-testid="hr-commission-apps-off-banner"
        >
          <p className="font-medium text-warning">
            {fallbackSource.fallbackMode === 'manual_batch_only'
              ? t('appsOffManualOnlyTitle')
              : t('appsOffConfirmedOnlyTitle')}
          </p>
          <p>
            {fallbackSource.fallbackMode === 'manual_batch_only'
              ? t('appsOffManualOnlyHint')
              : t('appsOffConfirmedOnlyHint')}
          </p>
          <div className="flex flex-wrap gap-2">
            {fallbackSource.fallbackSuggestions.includes('confirmed_order') && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => {
                  setAttrBasisOverride('confirmed_order');
                }}
                data-testid="hr-commission-fallback-confirmed-btn"
              >
                {t('useConfirmedOrderBtn')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setManualFormOpen(true)}
              data-testid="hr-commission-fallback-manual-btn"
            >
              {t('openManualFallbackBtn')}
            </Button>
          </div>
        </div>
      )}

      {previewMut.error && <ErrorText>{renderDomainError(previewMut.error)}</ErrorText>}
      {generateMut.error && <ErrorText>{renderDomainError(generateMut.error)}</ErrorText>}

      {/* Attribution Generate Confirmation */}
      {isAdmin && generateResult && (
        <div
          role="status"
          className="rounded-md border border-border bg-muted/30 p-3 text-xs text-foreground"
          data-testid="hr-commission-generate-result"
        >
          <p className="font-medium">
            {t('generateResultSummary', {
              created: String(generateResult.createdCount),
              duplicates: String(generateResult.skippedDuplicateCount),
              unmapped: String(generateResult.skippedUnmappedCount),
              ineligible: String(generateResult.skippedIneligibleCount),
              total: f.money(generateResult.totalCreatedCommissionVnd, 'VND'),
            })}
          </p>
          {generateResult.truncated && (
            <p className="mt-1 text-warning">{t('truncatedAttributionWarning')}</p>
          )}
        </div>
      )}

      {/* Attribution Preview Panel */}
      {isAdmin && previewResult && (
        <div
          className="space-y-2 rounded-lg border border-border bg-background p-3"
          data-testid="hr-commission-preview-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-medium text-foreground">{t('previewTitle')}</h3>
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('previewCounts', {
                  eligible: String(previewResult.eligibleCount),
                  attributed: String(previewResult.alreadyAttributedCount),
                  unmapped: String(previewResult.skippedUnmappedCount),
                  ineligible: String(previewResult.skippedIneligibleCount),
                  total: f.money(previewResult.totalProjectedCommissionVnd, 'VND'),
                })}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setPreviewResult(null)}
            >
              {t('closePanelBtn')}
            </Button>
          </div>
          {previewResult.truncated && (
            <p className="text-xs text-warning">{t('truncatedAttributionWarning')}</p>
          )}
          {previewResult.lines.length === 0 ? (
            <Empty title={t('previewEmptyTitle')} hint={t('previewEmptyHint')} compact />
          ) : (
            <DataTable
              stacked
              head={[
                t('colOrderEmployee'),
                t('colSettlement'),
                t('colEligibleRevenue'),
                t('colRateAttainment'),
                t('colCommission'),
                t('colPreviewOutcome'),
              ]}
              numeric={[2, 3, 4]}
            >
              {previewResult.lines.map((line) => (
                <TableRow key={line.sourceOrderId} data-testid="hr-commission-preview-row">
                  <TableCell data-label={t('colOrderEmployee')}>
                    <div className="font-medium text-foreground">{line.sourceOrderNumber}</div>
                    <div className="text-xs text-muted-foreground">
                      {line.employeeName ?? t('unmappedEmployee')} · {f.date(line.orderDate)}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colSettlement')}>
                    <Badge variant={SETTLEMENT_BADGE[line.settlementState]}>
                      {t(`settlementStates.${line.settlementState}`)}
                    </Badge>
                  </TableCell>
                  <TableCell data-label={t('colEligibleRevenue')} className={NUM}>
                    <MoneyText>{f.money(line.eligibleRevenueVnd, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('colRateAttainment')} className={NUM}>
                    <div>{line.effectiveRatePct}%</div>
                    {line.quotaAttainmentPct !== null && (
                      <div className="text-xs text-muted-foreground">{line.quotaAttainmentPct}%</div>
                    )}
                  </TableCell>
                  <TableCell data-label={t('colCommission')} className={NUM}>
                    <MoneyText>{f.money(line.commissionAmountVnd, 'VND')}</MoneyText>
                  </TableCell>
                  <TableCell data-label={t('colPreviewOutcome')}>
                    {line.eligible ? (
                      <Badge variant="success">{t('previewEligibleBadge')}</Badge>
                    ) : (
                      <Badge variant="outline">
                        {line.skipReason
                          ? t(`skipReasons.${line.skipReason}`)
                          : t('previewSkippedBadge')}
                      </Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      )}

      {/* Commission Plans Drawer (Owner/Admin only) */}
      {isAdmin && planDrawerOpen && (
        <div
          className="space-y-4 rounded-lg border border-border bg-muted/10 p-4"
          data-testid="hr-commission-plans-drawer"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t('plansDrawerTitle')}</h3>
              <p className="text-xs text-muted-foreground">
                {plansData?.usingDefaults ? t('plansUsingDefaultsHint') : t('plansDrawerSubtitle')}
              </p>
            </div>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox
                checked={includeArchivedPlans}
                onCheckedChange={(checked) => setIncludeArchivedPlans(Boolean(checked))}
                data-testid="hr-commission-plans-show-archived"
              />
              {t('showArchivedPlans')}
            </label>
          </div>

          {/* 1-click VN SME Presets */}
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">{t('presetsLabel')}</p>
            <div className="flex flex-wrap gap-2" data-testid="hr-commission-presets-bar">
              {presets.map((preset) => (
                <Button
                  key={preset.code}
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setPlanDraft(presetToDraft(preset, locale));
                    setPlanFormError(null);
                    setPlanSavedNotice(false);
                  }}
                  data-testid={`hr-commission-preset-${preset.code}`}
                >
                  {locale === 'en' ? preset.nameEn : preset.nameVi}
                </Button>
              ))}
            </div>
          </div>

          {/* Existing Plans List */}
          {plansQuery.error && plansOverride === undefined && (
            <LoadError
              error={plansQuery.error}
              refetch={plansQuery.refetch}
              isFetching={plansQuery.isFetching}
            />
          )}
          {plansData && plansData.items.length > 0 && (
            <div className="space-y-2" data-testid="hr-commission-plans-list">
              {plansData.items.map((plan) => (
                <div
                  key={plan.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-3 text-xs"
                  data-testid="hr-commission-plan-row"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium text-foreground">{plan.name}</span>
                      <Badge variant="secondary">{t(`presetKinds.${plan.presetKind}`)}</Badge>
                      <Badge variant="outline">{t(`recognitionBases.${plan.recognitionBasis}`)}</Badge>
                      <Badge variant="outline">{t(`revenueBases.${plan.revenueBasis}`)}</Badge>
                      {plan.isDefault && <Badge variant="success">{t('defaultPlanBadge')}</Badge>}
                      {!plan.active && <Badge variant="outline">{t('archivedPlanBadge')}</Badge>}
                    </div>
                    <p className="text-muted-foreground">
                      {plan.employeeName
                        ? t('scopeEmployeeValue', { name: plan.employeeName })
                        : plan.departmentName
                          ? t('scopeDepartmentValue', { name: plan.departmentName })
                          : t('scopeOrgWide')}
                      {plan.presetKind === 'flat_rate' && plan.flatRatePct !== null
                        ? ` · ${plan.flatRatePct}%`
                        : plan.tiers.length > 0
                          ? ` · ${t('tierCountLabel', { count: String(plan.tiers.length) })}`
                          : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => {
                        setPlanDraft(planToDraft(plan));
                        setPlanFormError(null);
                        setPlanSavedNotice(false);
                      }}
                      data-testid="hr-commission-plan-edit-btn"
                    >
                      {t('editPlanBtn')}
                    </Button>
                    {plan.active && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={archivePlanMut.isPending && archivePlanMut.variables === plan.id}
                        disabled={archivePlanMut.isPending}
                        onClick={() => archivePlanMut.mutate(plan.id)}
                        data-testid="hr-commission-plan-archive-btn"
                      >
                        {t('archivePlanBtn')}
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Plan Upsert Form */}
          <form
            onSubmit={handlePlanSubmit}
            className="space-y-3 rounded-md border border-border bg-background p-3"
            data-testid="hr-commission-plan-form"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-sm font-medium text-foreground">
                {planDraft.planId ? t('editPlanTitle') : t('newPlanTitle')}
              </h4>
              {planDraft.planId && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => setPlanDraft(createInitialPlanDraft())}
                >
                  {t('resetPlanFormBtn')}
                </Button>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-name" className="text-xs">
                  {t('planNameLabel')}
                </Label>
                <Input
                  id="hr-comm-plan-name"
                  value={planDraft.name}
                  onChange={(e) => setPlanDraft((cur) => ({ ...cur, name: e.target.value }))}
                  placeholder={t('planNamePlaceholder')}
                  className={PHONE_TARGET}
                  data-testid="hr-commission-plan-name-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-kind" className="text-xs">
                  {t('planPresetKindLabel')}
                </Label>
                <NativeSelect
                  id="hr-comm-plan-kind"
                  className={PHONE_SELECT_TARGET}
                  value={planDraft.presetKind}
                  onChange={(e) => {
                    const nextKind = e.target.value as HrCommissionPresetKindValue;
                    setPlanDraft((cur) => ({
                      ...cur,
                      presetKind: nextKind,
                      tiers:
                        nextKind === 'flat_rate'
                          ? []
                          : cur.presetKind === nextKind && cur.tiers.length > 0
                            ? cur.tiers
                            : defaultTiersForPresetKind(nextKind, 'VND'),
                    }));
                  }}
                  data-testid="hr-commission-plan-kind-select"
                >
                  {HR_COMMISSION_PRESET_KIND_VALUES.map((pk) => (
                    <NativeSelectOption key={pk} value={pk}>
                      {t(`presetKinds.${pk}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-recognition" className="text-xs">
                  {t('planRecognitionLabel')}
                </Label>
                <NativeSelect
                  id="hr-comm-plan-recognition"
                  className={PHONE_SELECT_TARGET}
                  value={planDraft.recognitionBasis}
                  onChange={(e) =>
                    setPlanDraft((cur) => ({
                      ...cur,
                      recognitionBasis: e.target.value as HrCommissionRecognitionBasisValue,
                    }))
                  }
                  data-testid="hr-commission-plan-recognition-select"
                >
                  {HR_COMMISSION_RECOGNITION_BASIS_VALUES.map((rb) => (
                    <NativeSelectOption key={rb} value={rb}>
                      {t(`recognitionBases.${rb}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-revenue" className="text-xs">
                  {t('planRevenueBasisLabel')}
                </Label>
                <NativeSelect
                  id="hr-comm-plan-revenue"
                  className={PHONE_SELECT_TARGET}
                  value={planDraft.revenueBasis}
                  onChange={(e) =>
                    setPlanDraft((cur) => ({
                      ...cur,
                      revenueBasis: e.target.value as HrCommissionRevenueBasisValue,
                    }))
                  }
                  data-testid="hr-commission-plan-revenue-select"
                >
                  {HR_COMMISSION_REVENUE_BASIS_VALUES.map((rv) => (
                    <NativeSelectOption key={rv} value={rv}>
                      {t(`revenueBases.${rv}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              {planDraft.presetKind === 'flat_rate' && (
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-plan-flat-rate" className="text-xs">
                    {t('planFlatRateLabel')}
                  </Label>
                  <Input
                    id="hr-comm-plan-flat-rate"
                    value={planDraft.flatRatePct}
                    onChange={(e) =>
                      setPlanDraft((cur) => ({ ...cur, flatRatePct: e.target.value }))
                    }
                    placeholder="3"
                    className={PHONE_TARGET}
                    data-testid="hr-commission-plan-flat-rate-input"
                  />
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-scope" className="text-xs">
                  {t('planScopeLabel')}
                </Label>
                <NativeSelect
                  id="hr-comm-plan-scope"
                  className={PHONE_SELECT_TARGET}
                  value={planDraft.scopeKind}
                  onChange={(e) => {
                    const nextScope = e.target.value as PlanScopeKind;
                    setPlanDraft((cur) => ({
                      ...cur,
                      scopeKind: nextScope,
                      departmentId: nextScope === 'department' ? cur.departmentId : '',
                      employeeId: nextScope === 'employee' ? cur.employeeId : '',
                      isDefault: nextScope === 'org' ? cur.isDefault : false,
                    }));
                  }}
                  data-testid="hr-commission-plan-scope-select"
                >
                  <NativeSelectOption value="org">{t('scopeOrgWide')}</NativeSelectOption>
                  <NativeSelectOption value="department">{t('scopeDepartment')}</NativeSelectOption>
                  <NativeSelectOption value="employee">{t('scopeEmployee')}</NativeSelectOption>
                </NativeSelect>
              </div>

              {planDraft.scopeKind === 'department' && (
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-plan-dept" className="text-xs">
                    {t('departmentLabel')}
                  </Label>
                  <NativeSelect
                    id="hr-comm-plan-dept"
                    className={PHONE_SELECT_TARGET}
                    value={planDraft.departmentId}
                    onChange={(e) =>
                      setPlanDraft((cur) => ({ ...cur, departmentId: e.target.value }))
                    }
                    data-testid="hr-commission-plan-dept-select"
                  >
                    <NativeSelectOption value="">{t('selectDepartmentOption')}</NativeSelectOption>
                    {scopedDepartments.map((d) => (
                      <NativeSelectOption key={d.id} value={d.id}>
                        {d.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              {planDraft.scopeKind === 'employee' && (
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-plan-emp" className="text-xs">
                    {t('employeeLabel')}
                  </Label>
                  <NativeSelect
                    id="hr-comm-plan-emp"
                    className={PHONE_SELECT_TARGET}
                    value={planDraft.employeeId}
                    onChange={(e) =>
                      setPlanDraft((cur) => ({ ...cur, employeeId: e.target.value }))
                    }
                    data-testid="hr-commission-plan-emp-select"
                  >
                    <NativeSelectOption value="">{t('selectEmployeeOption')}</NativeSelectOption>
                    {scopedEmployees.map((emp) => (
                      <NativeSelectOption key={emp.id} value={emp.id}>
                        {emp.displayName}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-from" className="text-xs">
                  {t('effectiveFromLabel')}
                </Label>
                <Input
                  id="hr-comm-plan-from"
                  type="date"
                  value={planDraft.effectiveFrom}
                  onChange={(e) =>
                    setPlanDraft((cur) => ({ ...cur, effectiveFrom: e.target.value }))
                  }
                  className={PHONE_TARGET}
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="hr-comm-plan-to" className="text-xs">
                  {t('effectiveToLabel')}
                </Label>
                <Input
                  id="hr-comm-plan-to"
                  type="date"
                  value={planDraft.effectiveTo}
                  onChange={(e) =>
                    setPlanDraft((cur) => ({ ...cur, effectiveTo: e.target.value }))
                  }
                  className={PHONE_TARGET}
                />
              </div>
            </div>

            {/* Dynamic Tiers Editor */}
            {planDraft.presetKind !== 'flat_rate' && (
              <div className="space-y-2 rounded-md border border-border bg-muted/10 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {planDraft.presetKind === 'progressive_tiers'
                      ? t('progressiveTiersLabel')
                      : t('quotaTiersLabel')}
                  </span>
                  {planDraft.tiers.length < 10 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() =>
                        setPlanDraft((cur) => ({
                          ...cur,
                          tiers: [...cur.tiers, { min: '', max: '', ratePct: '3' }],
                        }))
                      }
                      data-testid="hr-commission-tier-add-btn"
                    >
                      {t('addTierBtn')}
                    </Button>
                  )}
                </div>
                {planDraft.tiers.map((tier, idx) => (
                  <div
                    key={idx}
                    className="grid grid-cols-1 items-end gap-2 sm:grid-cols-4"
                    data-testid="hr-commission-tier-row"
                  >
                    <div className="space-y-1">
                      <Label htmlFor={`hr-comm-tier-min-${idx}`} className="text-xs">
                        {planDraft.presetKind === 'progressive_tiers'
                          ? t('tierMinVndLabel')
                          : t('tierMinPctLabel')}
                      </Label>
                      <Input
                        id={`hr-comm-tier-min-${idx}`}
                        value={tier.min}
                        onChange={(e) =>
                          setPlanDraft((cur) => ({
                            ...cur,
                            tiers: cur.tiers.map((r, i) =>
                              i === idx ? { ...r, min: e.target.value } : r,
                            ),
                          }))
                        }
                        className={PHONE_TARGET}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`hr-comm-tier-max-${idx}`} className="text-xs">
                        {planDraft.presetKind === 'progressive_tiers'
                          ? t('tierMaxVndLabel')
                          : t('tierMaxPctLabel')}
                      </Label>
                      <Input
                        id={`hr-comm-tier-max-${idx}`}
                        value={tier.max}
                        placeholder={t('tierOpenEndedPlaceholder')}
                        onChange={(e) =>
                          setPlanDraft((cur) => ({
                            ...cur,
                            tiers: cur.tiers.map((r, i) =>
                              i === idx ? { ...r, max: e.target.value } : r,
                            ),
                          }))
                        }
                        className={PHONE_TARGET}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`hr-comm-tier-rate-${idx}`} className="text-xs">
                        {t('tierRatePctLabel')}
                      </Label>
                      <Input
                        id={`hr-comm-tier-rate-${idx}`}
                        value={tier.ratePct}
                        onChange={(e) =>
                          setPlanDraft((cur) => ({
                            ...cur,
                            tiers: cur.tiers.map((r, i) =>
                              i === idx ? { ...r, ratePct: e.target.value } : r,
                            ),
                          }))
                        }
                        className={PHONE_TARGET}
                      />
                    </div>
                    <div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        disabled={planDraft.tiers.length <= 1}
                        onClick={() =>
                          setPlanDraft((cur) => ({
                            ...cur,
                            tiers: cur.tiers.filter((_, i) => i !== idx),
                          }))
                        }
                      >
                        {t('removeTierBtn')}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4">
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={planDraft.defaultClawbackEnabled}
                  onCheckedChange={(checked) =>
                    setPlanDraft((cur) => ({ ...cur, defaultClawbackEnabled: Boolean(checked) }))
                  }
                />
                {t('defaultClawbackLabel')}
              </label>

              {planDraft.scopeKind === 'org' && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={planDraft.isDefault}
                    onCheckedChange={(checked) =>
                      setPlanDraft((cur) => ({ ...cur, isDefault: Boolean(checked) }))
                    }
                  />
                  {t('setAsOrgDefaultLabel')}
                </label>
              )}
            </div>

            {planFormError && <ErrorText>{planFormError}</ErrorText>}
            {savePlanMut.error && <ErrorText>{renderDomainError(savePlanMut.error)}</ErrorText>}
            {archivePlanMut.error && <ErrorText>{renderDomainError(archivePlanMut.error)}</ErrorText>}
            {planSavedNotice && (
              <p role="status" className="text-xs font-medium text-success">
                {t('planSavedNotice')}
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={savePlanMut.isPending}
                disabled={savePlanMut.isPending}
                data-testid="hr-commission-plan-save-btn"
              >
                {t('savePlanBtn')}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Standalone Manual Batch Entry / Split / Adjustment Form (Owner/Admin only) */}
      {isAdmin && manualFormOpen && (
        <form
          onSubmit={handleManualSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/10 p-4"
          data-testid="hr-commission-manual-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-foreground">{t('manualFormTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('manualFormSubtitle')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setManualFormOpen(false)}
            >
              {t('closePanelBtn')}
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="hr-comm-manual-emp" className="text-xs">
                {t('employeeLabel')}
              </Label>
              <NativeSelect
                id="hr-comm-manual-emp"
                className={PHONE_SELECT_TARGET}
                value={manualEmployeeId || scopedEmployees[0]?.id || ''}
                onChange={(e) => {
                  setManualEmployeeId(e.target.value);
                  setManualClawbackOfLineId('');
                }}
                data-testid="hr-commission-manual-emp-select"
              >
                <NativeSelectOption value="">{t('selectEmployeeOption')}</NativeSelectOption>
                {scopedEmployees.map((emp) => (
                  <NativeSelectOption key={emp.id} value={emp.id}>
                    {emp.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-comm-manual-kind" className="text-xs">
                {t('lineKindLabel')}
              </Label>
              <NativeSelect
                id="hr-comm-manual-kind"
                className={PHONE_SELECT_TARGET}
                value={manualLineKind}
                onChange={(e) => setManualLineKind(e.target.value as HrCommissionLineKindValue)}
                data-testid="hr-commission-manual-kind-select"
              >
                {HR_COMMISSION_LINE_KIND_VALUES.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`lineKinds.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-comm-manual-plan" className="text-xs">
                {t('planOptionalLabel')}
              </Label>
              <NativeSelect
                id="hr-comm-manual-plan"
                className={PHONE_SELECT_TARGET}
                value={manualPlanId}
                onChange={(e) => setManualPlanId(e.target.value)}
                data-testid="hr-commission-manual-plan-select"
              >
                <NativeSelectOption value="">{t('attributionPlanAuto')}</NativeSelectOption>
                {activePlans.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-comm-manual-order" className="text-xs">
                {t('manualOrderNumberLabel')}
              </Label>
              <Input
                id="hr-comm-manual-order"
                value={manualOrderNumber}
                onChange={(e) => setManualOrderNumber(e.target.value)}
                placeholder="SO-2026-001"
                className={PHONE_TARGET}
                data-testid="hr-commission-manual-order-input"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-comm-manual-date" className="text-xs">
                {t('manualOrderDateLabel')}
              </Label>
              <Input
                id="hr-comm-manual-date"
                type="date"
                value={manualOrderDate}
                onChange={(e) => setManualOrderDate(e.target.value)}
                className={PHONE_TARGET}
              />
            </div>

            {manualLineKind === 'commission' && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-gross" className="text-xs">
                    {t('manualGrossRevenueLabel', { currency: 'VND' })}
                  </Label>
                  <Input
                    id="hr-comm-manual-gross"
                    value={manualGrossRevenue}
                    onChange={(e) => setManualGrossRevenue(e.target.value)}
                    placeholder="50000000"
                    className={PHONE_TARGET}
                    data-testid="hr-commission-manual-gross-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-split" className="text-xs">
                    {t('manualSplitPctLabel')}
                  </Label>
                  <Input
                    id="hr-comm-manual-split"
                    value={manualSplitPct}
                    onChange={(e) => setManualSplitPct(e.target.value)}
                    placeholder="100"
                    className={PHONE_TARGET}
                    data-testid="hr-commission-manual-split-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-prior" className="text-xs">
                    {t('manualPriorRevenueLabel')}
                  </Label>
                  <Input
                    id="hr-comm-manual-prior"
                    value={manualPriorRevenue}
                    onChange={(e) => setManualPriorRevenue(e.target.value)}
                    placeholder="0"
                    className={PHONE_TARGET}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-quota" className="text-xs">
                    {t('manualQuotaTargetLabel')}
                  </Label>
                  <Input
                    id="hr-comm-manual-quota"
                    value={manualQuotaTarget}
                    onChange={(e) => setManualQuotaTarget(e.target.value)}
                    placeholder="100000000"
                    className={PHONE_TARGET}
                  />
                </div>
              </>
            )}

            {manualLineKind === 'clawback' && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-orig" className="text-xs">
                    {t('manualClawbackOriginalLabel')}
                  </Label>
                  {manualClawbackSourcesLoading ? (
                    <p
                      role="status"
                      className="text-xs text-muted-foreground"
                      data-testid="hr-commission-manual-original-loading"
                    >
                      {t('manualClawbackSourcesLoading')}
                    </p>
                  ) : manualClawbackSourcesError ? (
                    <div
                      className="space-y-1"
                      data-testid="hr-commission-manual-original-error"
                    >
                      <ErrorText>{renderDomainError(manualClawbackSourcesError)}</ErrorText>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={PHONE_TARGET}
                        disabled={manualClawbackSourcesQuery.isFetching}
                        onClick={() => {
                          void manualClawbackSourcesQuery.refetch();
                        }}
                        data-testid="hr-commission-manual-original-retry"
                      >
                        {t('retryBtn')}
                      </Button>
                    </div>
                  ) : (
                    <NativeSelect
                      id="hr-comm-manual-orig"
                      className={PHONE_SELECT_TARGET}
                      value={manualClawbackOfLineId}
                      onChange={(e) => setManualClawbackOfLineId(e.target.value)}
                      data-testid="hr-commission-manual-original-select"
                    >
                      <NativeSelectOption value="">{t('selectOriginalLineOption')}</NativeSelectOption>
                      {approvedPositiveLinesForManualEmployee.map((orig) => (
                        <NativeSelectOption key={orig.id} value={orig.id}>
                          {(orig.sourceOrderNumber ?? orig.periodMonth) +
                            ' - ' +
                            f.money(orig.commissionAmountVnd, 'VND')}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-comm-manual-refund" className="text-xs">
                    {t('manualRefundRatioLabel')}
                  </Label>
                  <Input
                    id="hr-comm-manual-refund"
                    value={manualRefundRatioPct}
                    onChange={(e) => setManualRefundRatioPct(e.target.value)}
                    placeholder="100"
                    className={PHONE_TARGET}
                  />
                </div>
              </>
            )}

            {manualLineKind === 'adjustment' && (
              <div className="space-y-1">
                <Label htmlFor="hr-comm-manual-amount" className="text-xs">
                  {t('manualAdjustmentAmountLabel', { currency: 'VND' })}
                </Label>
                <Input
                  id="hr-comm-manual-amount"
                  value={manualCommissionAmount}
                  onChange={(e) => setManualCommissionAmount(e.target.value)}
                  placeholder="500000"
                  className={PHONE_TARGET}
                  data-testid="hr-commission-manual-amount-input"
                />
              </div>
            )}

            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor="hr-comm-manual-note" className="text-xs">
                {t('noteLabel')}
              </Label>
              <Input
                id="hr-comm-manual-note"
                value={manualNote}
                onChange={(e) => setManualNote(e.target.value)}
                placeholder={t('manualNotePlaceholder')}
                className={PHONE_TARGET}
                data-testid="hr-commission-manual-note-input"
              />
            </div>
          </div>

          {manualFormError && <ErrorText>{manualFormError}</ErrorText>}
          {createManualMut.error && <ErrorText>{renderDomainError(createManualMut.error)}</ErrorText>}
          {manualSavedNotice && (
            <p role="status" className="text-xs font-medium text-success">
              {t('manualSavedNotice')}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={createManualMut.isPending}
              disabled={
                activePeriodLocked ||
                createManualMut.isPending ||
                (manualLineKind === 'clawback' &&
                  (manualClawbackSourcesLoading || Boolean(manualClawbackSourcesError)))
              }
              data-testid="hr-commission-manual-submit-btn"
            >
              {t('manualSubmitBtn')}
            </Button>
          </div>
        </form>
      )}

      {/* Human-Approved Clawbacks Review Panel (Owner/Admin only) */}
      {isAdmin && clawbackPanelOpen && (
        <div
          className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-4"
          data-testid="hr-commission-clawback-panel"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">{t('clawbackPanelTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('clawbackPanelSubtitle')}</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setClawbackPanelOpen(false)}
            >
              {t('closePanelBtn')}
            </Button>
          </div>

          {scanClawbacksMut.error && (
            <ErrorText>{renderDomainError(scanClawbacksMut.error)}</ErrorText>
          )}
          {clawbackFormError && (
            <ErrorText data-testid="hr-commission-clawback-form-error">
              {clawbackFormError}
            </ErrorText>
          )}
          {createClawbacksMut.error && (
            <ErrorText>{renderDomainError(createClawbacksMut.error)}</ErrorText>
          )}

          {clawbackCreateResult && (
            <p
              role="status"
              className="text-xs font-medium text-success"
              data-testid="hr-commission-clawback-created-notice"
            >
              {t('clawbackCreatedNotice', {
                created: String(clawbackCreateResult.createdCount),
                skipped: String(clawbackCreateResult.skippedDuplicateCount),
                total: f.money(clawbackCreateResult.totalClawbackVnd, 'VND'),
              })}
            </p>
          )}

          {clawbackScanResult && (
            <>
              {(clawbackScanResult.crmUnavailable || clawbackScanResult.financeUnavailable) && (
                <p className="text-xs text-warning">{t('clawbackScanAppsOffNote')}</p>
              )}
              {clawbackScanResult.candidates.length === 0 ? (
                <Empty
                  title={t('clawbackEmptyTitle')}
                  hint={t('clawbackEmptyHint', {
                    scanned: String(clawbackScanResult.scannedCount),
                  })}
                  compact
                />
              ) : (
                <div className="space-y-2">
                  {clawbackScanResult.candidates.map((cand: HrCommissionClawbackCandidate) => (
                    <div
                      key={cand.sourceLineId}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-background p-3 text-xs"
                      data-testid="hr-commission-clawback-candidate"
                    >
                      <div className="flex items-start gap-2.5">
                        <Checkbox
                          checked={Boolean(selectedClawbacks[cand.sourceLineId])}
                          disabled={cand.hasExistingClawback}
                          onCheckedChange={(checked) => {
                            setClawbackFormError(null);
                            setSelectedClawbacks((cur) => ({
                              ...cur,
                              [cand.sourceLineId]: Boolean(checked),
                            }));
                          }}
                          aria-label={cand.sourceOrderNumber ?? cand.sourceLineId}
                        />
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              {cand.sourceOrderNumber ?? cand.sourceOrderId}
                            </span>
                            <span className="text-muted-foreground">
                              {cand.employeeName ?? cand.employeeId}
                            </span>
                            <Badge variant="warning">
                              {t(`clawbackReasons.${cand.reason}`)}
                            </Badge>
                            {cand.hasExistingClawback && (
                              <Badge variant="outline">{t('clawbackAlreadyDraftedBadge')}</Badge>
                            )}
                          </div>
                          <p className="text-muted-foreground tabular-nums">
                            {t('clawbackCandidateDetail', {
                              period: cand.originalPeriodMonth,
                              original: f.money(cand.originalCommissionAmountVnd, 'VND'),
                              suggested: f.money(cand.suggestedClawbackAmountVnd, 'VND'),
                            })}
                          </p>
                        </div>
                      </div>

                      {!cand.hasExistingClawback && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            value={clawbackRatios[cand.sourceLineId] ?? cand.suggestedRefundRatioPct}
                            onChange={(e) => {
                              setClawbackFormError(null);
                              setClawbackRatios((cur) => ({
                                ...cur,
                                [cand.sourceLineId]: e.target.value,
                              }));
                            }}
                            aria-label={t('manualRefundRatioLabel')}
                            className={`w-20 ${PHONE_TARGET}`}
                          />
                          <Input
                            value={clawbackNotes[cand.sourceLineId] ?? ''}
                            onChange={(e) =>
                              setClawbackNotes((cur) => ({
                                ...cur,
                                [cand.sourceLineId]: e.target.value,
                              }))
                            }
                            placeholder={t('decisionNotePlaceholder')}
                            className={`w-44 ${PHONE_TARGET}`}
                          />
                        </div>
                      )}
                    </div>
                  ))}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <p className="text-xs text-muted-foreground">{t('clawbackHumanGateReminder')}</p>
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={createClawbacksMut.isPending}
                      disabled={
                        selectedClawbackCount === 0 ||
                        isStaleListData ||
                        !isClawbackScanValidForPeriod(clawbackScanMonth, trimmedMonth) ||
                        activePeriodLocked ||
                        createClawbacksMut.isPending
                      }
                      onClick={handleCreateSelectedClawbacks}
                      data-testid="hr-commission-clawback-create-btn"
                    >
                      {t('createClawbackDraftsBtn', { count: String(selectedClawbackCount) })}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Ly Deterministic 3-Check Inline Badges Strip (Zero LLM cost) */}
      <div
        className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
        data-testid="hr-commission-ly-checks-strip"
      >
        <span className="font-medium text-foreground">{t('lyChecksStripTitle')}</span>
        <Badge
          variant={deterministicFlags.unpaidOrderRiskCount > 0 ? 'warning' : 'outline'}
          data-testid="hr-commission-check-unpaid"
        >
          {t('checkUnpaidBadge', { count: String(deterministicFlags.unpaidOrderRiskCount) })}
        </Badge>
        <Badge
          variant={deterministicFlags.clawbackOrDuplicateCount > 0 ? 'warning' : 'outline'}
          data-testid="hr-commission-check-clawback"
        >
          {t('checkClawbackBadge', { count: String(deterministicFlags.clawbackOrDuplicateCount) })}
        </Badge>
        <Badge
          variant={showMarginSpikeWarning ? 'warning' : 'outline'}
          data-testid="hr-commission-check-margin"
        >
          {t('checkMarginBadge', { pct: deterministicFlags.commissionMarginPct })}
        </Badge>
      </div>

      {/* Optional Ly Commission Brief Card (tainted: true, humanApprovalRequired: true, AI-off safe) */}
      {lyBriefMut.error && <ErrorText>{renderDomainError(lyBriefMut.error)}</ErrorText>}
      {lyBrief && (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
          data-testid="hr-commission-ly-brief-card"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground">{t('lyBriefTitle')}</span>
              <Badge
                variant="secondary"
                className="tabular-nums"
                data-testid="hr-commission-ly-brief-period-badge"
              >
                {lyBrief.periodMonth}
              </Badge>
              <Badge variant="proposal" data-testid="hr-commission-ly-brief-tainted-badge">
                {t('lyBriefDraftBadge')}
              </Badge>
              <Badge variant="outline" data-testid="hr-commission-ly-brief-human-badge">
                {t('lyBriefHumanGateBadge')}
              </Badge>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setLyBrief(null)}
            >
              {t('closePanelBtn')}
            </Button>
          </div>

          <p className="text-sm text-foreground" data-testid="hr-commission-ly-brief-summary">
            {lyBrief.summary}
          </p>

          {!lyBrief.ai.ok && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="hr-commission-ly-brief-ai-fallback"
            >
              {t(`lyAiState.${lyBrief.ai.reason}`)}
            </p>
          )}

          {lyBrief.checks.length > 0 && (
            <ul className="space-y-1 text-muted-foreground" data-testid="hr-commission-ly-brief-checks">
              {lyBrief.checks.map((chk) => (
                <li key={chk.code} className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={chk.severity === 'warn' ? 'warning' : 'outline'}>
                    {chk.count}
                  </Badge>
                  <span>{locale === 'en' ? chk.summaryEn : chk.summaryVi}</span>
                </li>
              ))}
            </ul>
          )}

          {lyBrief.highlights.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-foreground">
              {lyBrief.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}

          {lyBrief.nextActions.length > 0 && (
            <div className="space-y-0.5">
              <p className="font-medium text-foreground">{t('lyBriefNextActionsLabel')}</p>
              <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                {lyBrief.nextActions.map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Summary Metrics & Single-Shot Draft Payroll Sync Bar */}
      {isStaleListData && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="hr-commission-loading-scope">
          {t('loading')}
        </p>
      )}
      {summary && (
        <div className="space-y-3">
          <dl
            className="grid grid-cols-2 gap-3 rounded-lg border border-border bg-muted/20 p-3 text-sm lg:grid-cols-5"
            data-testid="hr-commission-summary-strip"
          >
            <div>
              <dt className="text-xs text-muted-foreground">{t('summaryDraftApproved')}</dt>
              <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                {summary.draftCount} / {summary.approvedCount}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('summaryGross')}</dt>
              <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                <MoneyText>{f.money(summary.grossCommissionVnd, 'VND')}</MoneyText>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('summaryClawback')}</dt>
              <dd className="mt-0.5 font-semibold text-warning tabular-nums">
                <MoneyText>{f.money(summary.totalClawbackVnd, 'VND')}</MoneyText>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('summaryPayable')}</dt>
              <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                <MoneyText>{f.money(summary.payableCommissionVnd, 'VND')}</MoneyText>
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">{t('summaryCarryover')}</dt>
              <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                <MoneyText>{f.money(summary.carryoverClawbackVnd, 'VND')}</MoneyText>
              </dd>
            </div>
          </dl>

          {hasCarryover && (
            <div
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
              data-testid="hr-commission-art102-notice"
            >
              <p className="font-medium text-warning">{t('art102Title')}</p>
              <p className="mt-0.5 tabular-nums">
                {t('art102CarryoverDetail', {
                  carryover: f.money(summary.carryoverClawbackVnd, 'VND'),
                })}
              </p>
            </div>
          )}

          {/* Single-Shot Draft Payroll Sync Bar (Owner/Admin only) */}
          {isAdmin && (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/10 p-3"
              data-testid="hr-commission-payroll-sync-bar"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5 text-xs">
                  <p className="font-medium text-foreground">
                    {t('syncBarTitle', {
                      unsynced: String(summary.unsyncedApprovedCount),
                      synced: String(summary.syncedCount),
                    })}
                  </p>
                  <p className="text-muted-foreground">{t('syncTaxInsuranceHint')}</p>
                  {activePeriodLocked && (
                    <p className="font-medium text-warning" data-testid="hr-commission-sync-frozen-hint">
                      {t('syncFrozenHint')}
                    </p>
                  )}
                  {!activePeriodLocked && hasSubEntityFilters && (
                    <div
                      className="flex flex-wrap items-center gap-2 pt-0.5"
                      data-testid="hr-commission-sync-filters-hint"
                    >
                      <span className="font-medium text-warning">{t('syncClearFiltersHint')}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => {
                          setDepartmentFilter('');
                          setEmployeeFilter('');
                          setStatusFilter('');
                          setLineKindFilter('');
                          setSyncConfirmOpen(false);
                        }}
                        data-testid="hr-commission-clear-filters-sync-btn"
                      >
                        {t('clearFiltersForSyncBtn')}
                      </Button>
                    </div>
                  )}
                </div>

                {!syncConfirmOpen || hasSubEntityFilters ? (
                  <Button
                    type="button"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={
                      !isVndOrg ||
                      !validMonth ||
                      activePeriodLocked ||
                      isStaleListData ||
                      hasSubEntityFilters ||
                      summary.unsyncedApprovedCount === 0 ||
                      syncPayrollMut.isPending
                    }
                    onClick={() => setSyncConfirmOpen(true)}
                    data-testid="hr-commission-sync-payroll-btn"
                  >
                    {t('syncPayrollBtn')}
                  </Button>
                ) : (
                  <div
                    className="flex flex-wrap items-center gap-2"
                    data-testid="hr-commission-sync-confirm-box"
                  >
                    <span className="text-xs font-medium text-foreground tabular-nums">
                      {t('syncConfirmPrompt', {
                        count: String(summary.unsyncedApprovedCount),
                        payable: f.money(summary.payableCommissionVnd, 'VND'),
                      })}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={syncPayrollMut.isPending}
                      disabled={
                        !isVndOrg ||
                        !validMonth ||
                        activePeriodLocked ||
                        hasSubEntityFilters ||
                        isStaleListData ||
                        syncPayrollMut.isPending
                      }
                      onClick={() => syncPayrollMut.mutate()}
                      data-testid="hr-commission-sync-confirm-btn"
                    >
                      {t('confirmSyncBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setSyncConfirmOpen(false)}
                    >
                      {t('cancelConfirmBtn')}
                    </Button>
                  </div>
                )}
              </div>

              {syncPayrollMut.error && (
                <ErrorText>{renderDomainError(syncPayrollMut.error)}</ErrorText>
              )}

              {syncResult && (
                <div
                  role="status"
                  className="rounded-md border border-border bg-background p-2.5 text-xs text-foreground"
                  data-testid="hr-commission-sync-result"
                >
                  <p className="font-medium text-success">
                    {t('syncSuccessSummary', {
                      lines: String(syncResult.syncedLineCount),
                      employees: String(syncResult.updatedEmployeeCount),
                      payable: f.money(syncResult.totalPayableCommissionVnd, 'VND'),
                      carryover: f.money(syncResult.totalCarryoverClawbackVnd, 'VND'),
                    })}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Export XLSX & Row Action Notices */}
      {exportXlsxMut.error && <ErrorText>{renderDomainError(exportXlsxMut.error)}</ErrorText>}
      {exportNotice && (
        <p
          role="status"
          className="text-xs font-medium text-success"
          data-testid="hr-commission-export-notice"
        >
          {t('exportSuccessNotice', {
            filename: exportNotice.filename,
            lines: String(exportNotice.lineCount),
            employees: String(exportNotice.employeeCount),
            payable: f.money(exportNotice.payableCommissionVnd, 'VND'),
          })}
        </p>
      )}
      {actionFeedback && (
        <p role="status" className="text-xs font-medium text-success" data-testid="hr-commission-action-feedback">
          {actionFeedback}
        </p>
      )}
      {approveMut.error && <ErrorText>{renderDomainError(approveMut.error)}</ErrorText>}
      {rejectMut.error && <ErrorText>{renderDomainError(rejectMut.error)}</ErrorText>}
      {cancelMut.error && <ErrorText>{renderDomainError(cancelMut.error)}</ErrorText>}

      {/* Inline Cross-Month Original Commission Line Inspector (preserves active table filters) */}
      {inspectedOriginTarget && (
        <div
          id="hr-commission-origin-detail-drawer"
          role="region"
          aria-label={t('originDetailTitle')}
          tabIndex={-1}
          className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3 text-xs outline-none"
          data-testid="hr-commission-origin-detail-drawer"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">{t('originDetailTitle')}</h3>
              {inspectedOriginLine && (
                <Badge
                  variant="secondary"
                  className="tabular-nums"
                  data-testid="hr-commission-origin-detail-period"
                >
                  {t('originDetailPeriod', { period: inspectedOriginLine.periodMonth })}
                </Badge>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => {
                setInspectedOriginTarget(null);
                setHighlightedLineId(null);
              }}
              data-testid="hr-commission-origin-detail-close"
            >
              {t('closePanelBtn')}
            </Button>
          </div>

          {inspectedOriginLine === null && inspectedOriginQuery.isLoading ? (
            <p
              role="status"
              className="text-muted-foreground"
              data-testid="hr-commission-origin-detail-loading"
            >
              {t('originDetailLoading')}
            </p>
          ) : inspectedOriginLine === null && inspectedOriginQuery.error ? (
            <div data-testid="hr-commission-origin-detail-error">
              <LoadError
                error={inspectedOriginQuery.error}
                refetch={inspectedOriginQuery.refetch}
                isFetching={inspectedOriginQuery.isFetching}
              />
            </div>
          ) : inspectedOriginLine === null ? (
            <p
              className="text-muted-foreground"
              data-testid="hr-commission-origin-detail-not-found"
            >
              {t('originDetailNotFound', { ref: inspectedOriginTarget.originalLineId.slice(0, 8) })}
            </p>
          ) : (
            <div className="space-y-2" data-testid="hr-commission-origin-detail-body">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground">
                  {inspectedOriginLine.employeeName ?? inspectedOriginLine.employeeId}
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {[
                    inspectedOriginLine.sourceOrderNumber ??
                      t(`sourceKinds.${inspectedOriginLine.sourceKind}`),
                    inspectedOriginLine.departmentName,
                    inspectedOriginLine.orderDate ? f.date(inspectedOriginLine.orderDate) : null,
                    inspectedOriginLine.planName,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <Badge variant={LINE_STATUS_BADGE[inspectedOriginLine.status]}>
                  {t(`statuses.${inspectedOriginLine.status}`)}
                </Badge>
                <Badge variant={SETTLEMENT_BADGE[inspectedOriginLine.settlementState]}>
                  {t(`settlementStates.${inspectedOriginLine.settlementState}`)}
                </Badge>
                {inspectedOriginLine.payrollRunId !== null && (
                  <Badge variant="outline">{t('syncedBadge')}</Badge>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div>
                  <dt className="text-muted-foreground">{t('colEligibleRevenue')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    <MoneyText>{f.money(inspectedOriginLine.eligibleRevenueVnd, 'VND')}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('colRateAttainment')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    {inspectedOriginLine.effectiveRatePct}%
                    {inspectedOriginLine.quotaAttainmentPct !== null
                      ? ` · ${t('attainmentShort', { pct: inspectedOriginLine.quotaAttainmentPct })}`
                      : ''}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('colCommission')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums">
                    <MoneyText>{f.money(inspectedOriginLine.commissionAmountVnd, 'VND')}</MoneyText>
                  </dd>
                </div>
              </dl>
              {inspectedOriginLine.note && (
                <p className="text-muted-foreground">{inspectedOriginLine.note}</p>
              )}
              {inspectedOriginLine.decisionNote && (
                <p className="text-muted-foreground">
                  {t('decisionNotePrefix', { note: inspectedOriginLine.decisionNote })}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* Statement Lines Table */}
      {trimmedMonth !== '' && !validMonth ? (
        <p className="text-xs text-warning" role="status" data-testid="hr-commission-invalid-month-hint">
          {t('manualValidation.monthRequired')}
        </p>
      ) : (statementListQuery.isLoading && !listData && listOverride === undefined) || isStaleListData ? (
        <p className="text-xs text-muted-foreground">{t('loading')}</p>
      ) : statementListQuery.error && listOverride === undefined ? (
        <LoadError
          error={statementListQuery.error}
          refetch={statementListQuery.refetch}
          isFetching={statementListQuery.isFetching}
        />
      ) : items.length === 0 ? (
        <Empty
          title={t('emptyTitle')}
          hint={isAdmin ? t('emptyHintAdmin') : t('emptyHintDepartment')}
          compact
        />
      ) : (
        <DataTable
          stacked
          head={[
            t('colOrderEmployee'),
            t('colTypeState'),
            t('colEligibleRevenue'),
            t('colRateAttainment'),
            t('colCommission'),
            t('colStatus'),
            t('colActions'),
          ]}
          numeric={[2, 3, 4]}
        >
          {items.map((line) => {
            const lineLocked = lockedRunMonths.has(`${line.legalEntityId}:${line.periodMonth}`);
            const beneficiaryUserId = linkedUserByEmployeeId.get(line.employeeId) ?? null;
            const lineHasOtherDeptManager =
              line.departmentId !== null &&
              departments.some(
                (d) =>
                  d.id === line.departmentId &&
                  d.managerUserId !== null &&
                  d.managerUserId !== currentUserId &&
                  d.managerUserId !== beneficiaryUserId &&
                  d.managerUserId !== line.createdBy,
              );
            const lineHasOtherDeptManagerForReject =
              line.departmentId !== null &&
              departments.some(
                (d) =>
                  d.id === line.departmentId &&
                  d.managerUserId !== null &&
                  d.managerUserId !== currentUserId &&
                  d.managerUserId !== beneficiaryUserId,
              );
            const effectiveSoleOwnerForLine = isSoleOwnerOpc && !lineHasOtherDeptManager;
            const effectiveSoleOwnerForReject =
              isSoleOwnerOpc && !lineHasOtherDeptManagerForReject;
            const approveGuard = canApproveCommissionLine(line, {
              currentUserId,
              currentEmployeeId,
              isSoleOwnerOpc: effectiveSoleOwnerForLine,
              payrollMonthLocked: lineLocked,
            });
            const rejectGuard = canRejectCommissionLine(line, {
              currentEmployeeId,
              isSoleOwnerOpc: effectiveSoleOwnerForReject,
              payrollMonthLocked: lineLocked,
            });
            const noteText = decisionNotes[line.id] ?? '';
            const trimmedNote = noteText.trim();
            const isNegative = money(line.commissionAmountVnd).lessThan(0);
            const showSplit = !money(line.splitPct).equals(money('100'));
            const hasUnpaidRisk = deterministicFlags.unpaidLineIds.has(line.id);
            const hasClawbackOrDupRisk = deterministicFlags.clawbackOrDuplicateLineIds.has(line.id);
            const originalLine = line.clawbackOfLineId ? lineById.get(line.clawbackOfLineId) : null;
            const isSelfBeneficiary =
              currentEmployeeId !== null && line.employeeId === currentEmployeeId;
            const canCancel =
              isAdmin &&
              !lineLocked &&
              line.status === 'draft' &&
              line.payrollRunId === null &&
              (!isSelfBeneficiary || effectiveSoleOwnerForReject);

            return (
              <TableRow
                key={line.id}
                id={`hr-commission-line-${line.id}`}
                tabIndex={-1}
                {...(highlightedLineId === line.id ? { className: 'bg-warning/10' } : {})}
                data-testid="hr-commission-statement-row"
              >
                <TableCell data-label={t('colOrderEmployee')}>
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">
                      {line.employeeName ?? line.employeeId}
                    </div>
                    <div className="text-xs text-muted-foreground tabular-nums">
                      {[
                        line.sourceOrderNumber ?? t(`sourceKinds.${line.sourceKind}`),
                        line.departmentName,
                        line.orderDate ? f.date(line.orderDate) : line.periodMonth,
                        showSplit ? t('splitPctBadge', { pct: line.splitPct }) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                    {line.clawbackOfLineId && (
                      <div className="pt-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="link"
                          className={`${PHONE_TARGET} px-0 text-xs text-warning`}
                          aria-expanded={inspectedOriginTarget?.clawbackLineId === line.id}
                          aria-controls={
                            inspectedOriginTarget?.clawbackLineId === line.id
                              ? 'hr-commission-origin-detail-drawer'
                              : undefined
                          }
                          onClick={() => inspectOriginalLine(line)}
                          data-testid="hr-commission-clawback-origin-link"
                        >
                          {t('clawbackOriginLink', {
                            ref:
                              originalLine?.sourceOrderNumber ??
                              line.clawbackOfLineId.slice(0, 8),
                          })}
                        </Button>
                      </div>
                    )}
                    {line.note && <p className="text-xs text-muted-foreground">{line.note}</p>}
                    {line.decisionNote && (
                      <p className="text-xs text-muted-foreground">
                        {t('decisionNotePrefix', { note: line.decisionNote })}
                      </p>
                    )}
                  </div>
                </TableCell>

                <TableCell data-label={t('colTypeState')}>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={LINE_KIND_BADGE[line.lineKind]}>
                      {t(`lineKinds.${line.lineKind}`)}
                    </Badge>
                    <Badge variant={SETTLEMENT_BADGE[line.settlementState]}>
                      {t(`settlementStates.${line.settlementState}`)}
                    </Badge>
                    {hasUnpaidRisk && (
                      <Badge variant="warning" data-testid="hr-commission-row-unpaid-badge">
                        {t('rowUnpaidRiskBadge')}
                      </Badge>
                    )}
                    {hasClawbackOrDupRisk && (
                      <Badge variant="warning" data-testid="hr-commission-row-clawback-badge">
                        {t('rowClawbackRiskBadge')}
                      </Badge>
                    )}
                  </div>
                </TableCell>

                <TableCell data-label={t('colEligibleRevenue')} className={NUM}>
                  <MoneyText>{f.money(line.eligibleRevenueVnd, 'VND')}</MoneyText>
                </TableCell>

                <TableCell data-label={t('colRateAttainment')} className={NUM}>
                  <div>{line.effectiveRatePct}%</div>
                  {line.quotaAttainmentPct !== null && (
                    <div className="text-xs text-muted-foreground">
                      {t('attainmentShort', { pct: line.quotaAttainmentPct })}
                    </div>
                  )}
                </TableCell>

                <TableCell
                  data-label={t('colCommission')}
                  className={`${NUM} font-medium ${isNegative ? 'text-warning' : 'text-foreground'}`}
                >
                  <MoneyText>{f.money(line.commissionAmountVnd, 'VND')}</MoneyText>
                </TableCell>

                <TableCell data-label={t('colStatus')}>
                  <div className="flex flex-wrap items-center gap-1">
                    <Badge variant={LINE_STATUS_BADGE[line.status]}>
                      {t(`statuses.${line.status}`)}
                    </Badge>
                    {line.payrollRunId !== null && (
                      <Badge variant="outline" data-testid="hr-commission-row-synced-badge">
                        {t('syncedBadge')}
                      </Badge>
                    )}
                  </div>
                </TableCell>

                <TableCell data-label={t('colActions')}>
                  <div className="space-y-1.5">
                    {line.status === 'draft' && (
                      <>
                        <Input
                          value={noteText}
                          onChange={(e) =>
                            setDecisionNotes((cur) => ({ ...cur, [line.id]: e.target.value }))
                          }
                          placeholder={t('decisionNotePlaceholder')}
                          aria-label={t('decisionNotePlaceholder')}
                          className={`w-44 ${PHONE_TARGET}`}
                          data-testid="hr-commission-decision-note-input"
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            className={PHONE_TARGET}
                            loading={
                              approveMut.isPending && approveMut.variables?.lineId === line.id
                            }
                            disabled={!approveGuard.allowed || rowBusy}
                            onClick={() =>
                              approveMut.mutate({
                                lineId: line.id,
                                ...(trimmedNote ? { decisionNote: trimmedNote } : {}),
                              })
                            }
                            data-testid="hr-commission-approve-btn"
                          >
                            {t('approveBtn')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            loading={rejectMut.isPending && rejectMut.variables?.lineId === line.id}
                            disabled={!trimmedNote || !rejectGuard.allowed || rowBusy}
                            onClick={() =>
                              rejectMut.mutate({ lineId: line.id, decisionNote: trimmedNote })
                            }
                            data-testid="hr-commission-reject-btn"
                          >
                            {t('rejectBtn')}
                          </Button>
                          {canCancel && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={PHONE_TARGET}
                              loading={cancelMut.isPending && cancelMut.variables === line.id}
                              disabled={rowBusy}
                              onClick={() => cancelMut.mutate(line.id)}
                              data-testid="hr-commission-cancel-btn"
                            >
                              {t('cancelBtn')}
                            </Button>
                          )}
                        </div>
                        {approveGuard.reason === 'self_approval_blocked' && (
                          <p
                            className="text-xs text-warning"
                            data-testid="hr-commission-self-approval-blocked-hint"
                          >
                            {rejectGuard.allowed
                              ? t('creatorSelfApprovalBlockedHint')
                              : t('selfApprovalBlockedHint')}
                          </p>
                        )}
                        {approveGuard.reason === 'sole_owner_opc' && (
                          <p
                            className="text-xs text-muted-foreground"
                            data-testid="hr-commission-sole-owner-opc-hint"
                          >
                            {t('soleOwnerOpcHint')}
                          </p>
                        )}
                        {!trimmedNote && rejectGuard.allowed && (
                          <p className="text-xs text-muted-foreground">{t('rejectNoteRequiredHint')}</p>
                        )}
                      </>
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
