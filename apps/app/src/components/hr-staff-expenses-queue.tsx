// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39B Slice 3 (#10652): Staff daily operating expenses & branch petty-cash review queue,
// Ly deterministic inline badges + task-framed brief (strictly #1210 compliant, zero "Hoi Ly" buttons),
// owner/admin soft-cap policy drawer, single-shot mutual-exclusion payout settlement, and XLSX export.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_STAFF_EXPENSE_CATEGORY_VALUES,
  HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
  HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  HR_STAFF_EXPENSE_STATUS_VALUES,
  HR_STAFF_EXPENSE_VOUCHER_TYPES,
  type HrStaffExpenseBriefResult,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseListResult,
  type HrStaffExpensePolicyListResult,
  type HrStaffExpenseSettlePayrollResult,
  type HrStaffExpenseSettleVoucherResult,
  type HrStaffExpenseStatusValue,
  type HrStaffExpenseView,
  type HrStaffExpenseVoucherType,
  type HrWorkLocationView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, LoadError } from './ui.tsx';
import { normalizeStaffExpenseAmount } from './hr-self-staff-expenses-card.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ACCOUNT_CODE_RE = /^[0-9]{3,8}$/;
const POSITIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;
const NON_NEGATIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;

const EXPENSE_STATUS_BADGE: Record<
  HrStaffExpenseStatusValue,
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  submitted: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
};

const invalidateHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

const normalizeMoneyString = (raw: string, locale: 'vi' | 'en' = 'vi') =>
  normalizeStaffExpenseAmount(raw, locale);

function isPositiveMoney(raw: string, locale: 'vi' | 'en' = 'vi'): boolean {
  const cleaned = normalizeMoneyString(raw, locale);
  if (!cleaned || !POSITIVE_MONEY_RE.test(cleaned)) return false;
  try {
    return money(cleaned).greaterThan(0);
  } catch {
    return false;
  }
}

function isNonNegativeMoney(raw: string, locale: 'vi' | 'en' = 'vi'): boolean {
  const cleaned = normalizeMoneyString(raw, locale);
  if (!cleaned || !NON_NEGATIVE_MONEY_RE.test(cleaned)) return false;
  try {
    return money(cleaned).greaterThanOrEqualTo(0);
  } catch {
    return false;
  }
}

function isForbiddenQueryError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  const code = typeof err.code === 'string' ? err.code : typeof err.data?.code === 'string' ? err.data.code : '';
  return (
    err.status === 403 ||
    code === 'FORBIDDEN' ||
    code === 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' ||
    code === 'HR_STAFF_EXPENSE_REVIEW_FORBIDDEN'
  );
}

export function extractStaffExpenseErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as { code?: unknown; data?: { code?: unknown } };
  if (typeof err.code === 'string') return err.code;
  if (typeof err.data?.code === 'string') return err.data.code;
  return null;
}

export type StaffExpenseKnownErrorKey =
  | 'alreadySettled'
  | 'financeUnavailable'
  | 'payrollNotSynced'
  | 'exceedsBranchCap'
  | 'branchForbidden'
  | 'receiptRequired';

export function staffExpenseErrorKey(code: string | null): StaffExpenseKnownErrorKey | null {
  switch (code) {
    case 'HR_STAFF_EXPENSE_ALREADY_SETTLED':
      return 'alreadySettled';
    case 'HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE':
      return 'financeUnavailable';
    case 'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED':
      return 'payrollNotSynced';
    case 'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP':
      return 'exceedsBranchCap';
    case 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN':
      return 'branchForbidden';
    case 'HR_STAFF_EXPENSE_RECEIPT_REQUIRED':
      return 'receiptRequired';
    default:
      return null;
  }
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

function queueDuplicateWarningText(
  t: ReturnType<typeof useTranslations<'hrEmployees.stage39bExpenses'>>,
  item: HrStaffExpenseView,
): string {
  const count = Math.max(1, item.duplicateMatchCount);
  const hasInvoice = item.duplicateReasons.includes('invoice_tuple');
  const hasSha = item.duplicateReasons.includes('receipt_sha256');
  const hasVendor = item.duplicateReasons.includes('vendor_tuple');
  if ((hasInvoice || hasVendor) && hasSha) return t('duplicateBothAlert', { count });
  if (hasSha) return t('duplicateShaAlert', { count });
  if (hasVendor && !hasInvoice) return t('duplicateVendorAlert', { count });
  return t('duplicateInvoiceAlert', { count });
}

interface SettlementRowDraft {
  month: string;
  voucherType: HrStaffExpenseVoucherType;
  cashAccount: string;
  expenseAccount: string;
}

type LocalSettledOverride =
  | {
      mode: 'payroll_reimbursement';
      settlementMonth: string;
      payrollRunId: string | null;
      payrollSynced: boolean;
    }
  | {
      mode: 'finance_voucher';
      financeProposalId: string;
    };

export interface HrStaffExpensesQueueProps {
  legalEntityId?: string | undefined;
  /** Optional set of `${legalEntityId}:${month}` locked payroll runs passed by parent Approvals tab. */
  lockedRunMonths?: ReadonlySet<string> | undefined;
  /**
   * 'admin': mounted on `/hr/employees` Approvals tab.
   * 'branch_self': mounted on `/hr/my` for branch managers; silently returns null when caller is not a branch manager (403).
   */
  mode?: 'admin' | 'branch_self' | undefined;
  /** Optional org slug for Finance proposal link construction. */
  orgSlug?: string | undefined;
  /** When true in branch_self mode, scrolls and focuses the card once branch claims finish loading. */
  scrollOnReady?: boolean | undefined;
  /** Optional initial state for policy settings drawer (useful for SSR/RTL testing). */
  initialPolicyDrawerOpen?: boolean | undefined;
  /** Optional overrides for SSR/unit testing. */
  listOverride?: HrStaffExpenseListResult | undefined;
  policiesOverride?: HrStaffExpensePolicyListResult | undefined;
  workLocationsOverride?: readonly HrWorkLocationView[] | undefined;
  briefOverride?: HrStaffExpenseBriefResult | null | undefined;
  lockedRunMonthsOverride?: ReadonlySet<string> | undefined;
}

export function HrStaffExpensesQueue({
  legalEntityId,
  lockedRunMonths: lockedRunMonthsProp,
  mode = 'admin',
  orgSlug: orgSlugProp,
  scrollOnReady = false,
  initialPolicyDrawerOpen = false,
  listOverride,
  policiesOverride,
  workLocationsOverride,
  briefOverride = null,
  lockedRunMonthsOverride,
}: HrStaffExpensesQueueProps = {}) {
  const t = useTranslations('hrEmployees.stage39bExpenses');
  const tm = useTranslations('hrMy.stage39b');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [statusFilter, setStatusFilter] = useState<string>(mode === 'branch_self' ? 'submitted' : '');
  const [categoryFilter, setCategoryFilter] = useState<string>('');
  const [workLocationFilter, setWorkLocationFilter] = useState<string>('');
  const [monthFilter, setMonthFilter] = useState<string>('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [settlementDrafts, setSettlementDrafts] = useState<Record<string, SettlementRowDraft>>({});
  const [settledOverrides, setSettledOverrides] = useState<Record<string, LocalSettledOverride>>({});
  const [settlementNotice, setSettlementNotice] = useState<
    | { kind: 'payroll_synced'; month: string }
    | { kind: 'payroll_awaiting'; month: string }
    | { kind: 'voucher'; proposalId: string }
    | null
  >(null);
  const [exportNotice, setExportNotice] = useState<{ filename: string; count: number } | null>(null);
  const [lyBrief, setLyBrief] = useState<HrStaffExpenseBriefResult | null>(briefOverride);
  const [policyDrawerOpen, setPolicyDrawerOpen] = useState(initialPolicyDrawerOpen);

  // Owner/admin policy upsert form state
  const [policyCategory, setPolicyCategory] = useState<HrStaffExpenseCategoryValue>('transport_grab');
  const [policyBranchId, setPolicyBranchId] = useState<string>('');
  const [policyMonthlyCap, setPolicyMonthlyCap] = useState<string>('');
  const [policyBranchMaxApprove, setPolicyBranchMaxApprove] = useState<string>(
    HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
  );
  const [policyVatThreshold, setPolicyVatThreshold] = useState<string>(
    HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  );
  const [policyRequireReceipt, setPolicyRequireReceipt] = useState<boolean>(false);
  const [policySavedNotice, setPolicySavedNotice] = useState<boolean>(false);
  const prevLegalEntityRef = useRef<string | undefined>(legalEntityId);
  const scrolledOnReadyRef = useRef<boolean>(false);

  useEffect(() => {
    if (prevLegalEntityRef.current === legalEntityId) return;
    prevLegalEntityRef.current = legalEntityId;
    setWorkLocationFilter('');
    setPolicyBranchId('');
    setLyBrief(null);
    setSettlementNotice(null);
    setExportNotice(null);
    setPolicySavedNotice(false);
  }, [legalEntityId]);

  const monthFilterTrimmed = monthFilter.trim();
  const monthFilterValid = MONTH_RE.test(monthFilterTrimmed);
  const briefScopeKey = `${legalEntityId ?? ''}|${workLocationFilter}|${monthFilterValid ? monthFilterTrimmed : ''}|${locale}`;
  const briefScopeKeyRef = useRef(briefScopeKey);
  briefScopeKeyRef.current = briefScopeKey;

  const listQuery = useQuery({
    ...orpc.hr.staffExpense.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(workLocationFilter ? { workLocationId: workLocationFilter } : {}),
        ...(categoryFilter ? { category: categoryFilter as HrStaffExpenseCategoryValue } : {}),
        ...(statusFilter ? { status: statusFilter as HrStaffExpenseStatusValue } : {}),
        ...(monthFilterValid ? { month: monthFilterTrimmed } : {}),
        limit: 100,
      },
    }),
    enabled: listOverride === undefined,
    ...(mode === 'branch_self' ? { retry: false } : {}),
    ...ONCE,
  });

  const listData = listOverride ?? listQuery.data;
  const scope = mode === 'branch_self' ? 'branch' : (listData?.scope ?? 'org');
  const canManagePolicies = listData?.canManagePolicies === true;
  const isOwnerOrAdmin = mode !== 'branch_self' && scope === 'org' && canManagePolicies;

  useEffect(() => {
    if (!scrollOnReady || mode !== 'branch_self' || !listData || scrolledOnReadyRef.current) return;
    if (typeof document === 'undefined') return;
    const el = document.getElementById('hr-branch-staff-expenses-queue');
    if (!el) return;
    scrolledOnReadyRef.current = true;
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.focus({ preventScroll: true });
  }, [scrollOnReady, mode, listData]);

  // STRICT salary/payroll isolation: never query payroll runs, org workLocations, or policy settings
  // unless caller is verified owner/admin (`scope === 'org' && canManagePolicies === true`).
  const runsQuery = useQuery({
    ...orpc.hr.payroll.runs.list.queryOptions({
      input: { ...(legalEntityId ? { legalEntityId } : {}), limit: 120 },
    }),
    enabled:
      isOwnerOrAdmin &&
      lockedRunMonthsProp === undefined &&
      lockedRunMonthsOverride === undefined &&
      listOverride === undefined,
    ...ONCE,
  });

  const workLocationsQuery = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({
      input: { includeArchived: false, ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: isOwnerOrAdmin && workLocationsOverride === undefined && listOverride === undefined,
    ...ONCE,
  });

  const policiesQuery = useQuery({
    ...orpc.hr.staffExpense.policy.list.queryOptions({
      input: { ...(legalEntityId ? { legalEntityId } : {}), includeInactive: false },
    }),
    enabled: isOwnerOrAdmin && policyDrawerOpen && policiesOverride === undefined && listOverride === undefined,
    ...ONCE,
  });

  const activeWorkLocations = useMemo(
    () =>
      (workLocationsOverride ?? workLocationsQuery.data?.locations ?? []).filter(
        (wl) => wl.archivedAt === null,
      ),
    [workLocationsOverride, workLocationsQuery.data?.locations],
  );

  const lockedRunMonths = useMemo(() => {
    if (lockedRunMonthsOverride) return lockedRunMonthsOverride;
    if (lockedRunMonthsProp) return lockedRunMonthsProp;
    const set = new Set<string>();
    for (const r of runsQuery.data ?? []) {
      if (r.status !== 'draft') {
        set.add(`${r.legalEntityId}:${r.month}`);
      }
    }
    return set;
  }, [lockedRunMonthsOverride, lockedRunMonthsProp, runsQuery.data]);

  const items = listData?.items ?? [];
  const totals = listData?.totals ?? {
    draftTotal: '0',
    submittedTotal: '0',
    approvedTotal: '0',
    rejectedTotal: '0',
  };
  const policyData = policiesOverride ?? policiesQuery.data;
  const slug = orgSlugProp ?? getCurrentOrg() ?? '';

  const getSettlementDraft = (item: HrStaffExpenseView): SettlementRowDraft => {
    const existing = settlementDrafts[item.id];
    if (existing) return existing;
    return {
      month: item.expenseOn.slice(0, 7),
      voucherType: 'bank_debit',
      cashAccount: '1121',
      expenseAccount: '6422',
    };
  };

  const updateSettlementDraft = (item: HrStaffExpenseView, patch: Partial<SettlementRowDraft>) => {
    setSettlementDrafts((prev) => ({
      ...prev,
      [item.id]: { ...getSettlementDraft(item), ...patch },
    }));
  };

  const approveMut = useMutation({
    mutationFn: ({ claimId, note }: { claimId: string; note: string }) => {
      const trimmed = note.trim();
      return client.hr.staffExpense.approve({
        claimId,
        ...(trimmed ? { note: trimmed } : {}),
      });
    },
    onSuccess: async () => {
      setSettlementNotice(null);
      await invalidateHr();
    },
  });

  const rejectMut = useMutation({
    mutationFn: ({ claimId, note }: { claimId: string; note: string }) => {
      const trimmed = note.trim();
      return client.hr.staffExpense.reject({
        claimId,
        ...(trimmed ? { note: trimmed } : {}),
      });
    },
    onSuccess: async () => {
      setSettlementNotice(null);
      await invalidateHr();
    },
  });

  const settlePayrollMut = useMutation({
    mutationFn: ({ claimId, settlementMonth }: { claimId: string; settlementMonth: string }) =>
      client.hr.staffExpense.settlePayroll({
        claimId,
        settlementMonth: settlementMonth.trim(),
      }),
    onSuccess: async (res: HrStaffExpenseSettlePayrollResult) => {
      setSettledOverrides((prev) => ({
        ...prev,
        [res.claimId]: {
          mode: 'payroll_reimbursement',
          settlementMonth: res.settlementMonth,
          payrollRunId: res.payrollRunId,
          payrollSynced: res.payrollSynced,
        },
      }));
      setSettlementNotice({
        kind: res.payrollSynced ? 'payroll_synced' : 'payroll_awaiting',
        month: res.settlementMonth,
      });
      await invalidateHr();
    },
    onError: (err) => {
      if (extractStaffExpenseErrorCode(err) === 'HR_STAFF_EXPENSE_ALREADY_SETTLED') {
        void invalidateHr();
      }
    },
  });

  const settleVoucherMut = useMutation({
    mutationFn: ({
      item,
      draft,
    }: {
      item: HrStaffExpenseView;
      draft: SettlementRowDraft;
    }) =>
      client.hr.staffExpense.settleVoucher({
        claimId: item.id,
        voucherType: draft.voucherType,
        voucherDate: item.expenseOn,
        cashAccount: draft.cashAccount.trim() || (draft.voucherType === 'cash_payment' ? '1111' : '1121'),
        expenseAccount: draft.expenseAccount.trim() || '6422',
      }),
    onSuccess: async (res: HrStaffExpenseSettleVoucherResult) => {
      setSettledOverrides((prev) => ({
        ...prev,
        [res.claimId]: {
          mode: 'finance_voucher',
          financeProposalId: res.financeProposalId,
        },
      }));
      setSettlementNotice({ kind: 'voucher', proposalId: res.financeProposalId });
      await invalidateHr();
    },
    onError: (err) => {
      if (extractStaffExpenseErrorCode(err) === 'HR_STAFF_EXPENSE_ALREADY_SETTLED') {
        void invalidateHr();
      }
    },
  });

  const briefMut = useMutation({
    mutationFn: ({ scopeKey: _scopeKey }: { scopeKey: string }) =>
      client.hr.staffExpense.brief({
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(workLocationFilter ? { workLocationId: workLocationFilter } : {}),
        ...(monthFilterValid ? { month: monthFilterTrimmed } : {}),
        lang: locale,
      }),
    onSuccess: (res, vars) => {
      if (vars.scopeKey !== briefScopeKeyRef.current) return;
      setLyBrief(res);
    },
  });

  const exportXlsxMut = useMutation({
    onMutate: () => setExportNotice(null),
    mutationFn: async () => {
      const res = await client.hr.staffExpense.exportXlsx({
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(workLocationFilter ? { workLocationId: workLocationFilter } : {}),
        ...(categoryFilter ? { category: categoryFilter as HrStaffExpenseCategoryValue } : {}),
        ...(statusFilter ? { status: statusFilter as HrStaffExpenseStatusValue } : {}),
        ...(monthFilterValid ? { month: monthFilterTrimmed } : {}),
        lang: locale,
      });
      downloadBase64Xlsx(res.filename, res.mimeType, res.base64);
      return res;
    },
    onSuccess: (res) => {
      setExportNotice({ filename: res.filename, count: res.claimCount });
    },
  });

  const upsertPolicyMut = useMutation({
    mutationFn: () =>
      client.hr.staffExpense.policy.upsert({
        ...(legalEntityId ? { legalEntityId } : {}),
        workLocationId: activeWorkLocations.length > 0 && policyBranchId ? policyBranchId : null,
        category: policyCategory,
        monthlySoftCapVnd: policyMonthlyCap.trim() ? normalizeMoneyString(policyMonthlyCap, locale) : null,
        branchManagerMaxApproveVnd: policyBranchMaxApprove.trim()
          ? normalizeMoneyString(policyBranchMaxApprove, locale)
          : null,
        vatInvoiceThresholdVnd: policyVatThreshold.trim()
          ? normalizeMoneyString(policyVatThreshold, locale)
          : HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
        requireReceipt: policyRequireReceipt,
      }),
    onSuccess: async () => {
      setPolicySavedNotice(true);
      await invalidateHr();
    },
  });

  const archivePolicyMut = useMutation({
    mutationFn: (policyId: string) => client.hr.staffExpense.policy.archive({ policyId }),
    onSuccess: async () => {
      setPolicySavedNotice(false);
      await invalidateHr();
    },
  });

  // In branch_self mode (/hr/my), fail closed silently for regular employees (403) or while loading,
  // but surface transient network/server errors with retry so branch managers never silently lose their queue.
  if (mode === 'branch_self' && listOverride === undefined) {
    if (listQuery.error && isForbiddenQueryError(listQuery.error)) {
      return null;
    }
    if (listQuery.error) {
      return (
        <Card
          id="hr-branch-staff-expenses-queue"
          tabIndex={-1}
          className="p-6 outline-none"
          data-testid="hr-staff-expense-queue-error"
        >
          <h3 className="mb-2 text-base font-semibold">{t('title')}</h3>
          <LoadError error={listQuery.error} refetch={listQuery.refetch} isFetching={listQuery.isFetching} />
        </Card>
      );
    }
    if (!listData) {
      return null;
    }
  }

  const formatKnownError = (err: unknown): string => {
    const key = staffExpenseErrorKey(extractStaffExpenseErrorCode(err));
    if (key) return t(`errors.${key}`);
    return errorMessage(err);
  };

  const workLocationsLoading =
    isOwnerOrAdmin &&
    workLocationsOverride === undefined &&
    listOverride === undefined &&
    workLocationsQuery.isPending;

  const policyFormValid =
    !workLocationsLoading &&
    (!policyMonthlyCap.trim() || isPositiveMoney(policyMonthlyCap, locale)) &&
    (!policyBranchMaxApprove.trim() || isPositiveMoney(policyBranchMaxApprove, locale)) &&
    (!policyVatThreshold.trim() || isNonNegativeMoney(policyVatThreshold, locale));

  const handleSavePolicy = (e: FormEvent) => {
    e.preventDefault();
    if (!policyFormValid || upsertPolicyMut.isPending) return;
    upsertPolicyMut.mutate();
  };

  const duplicateCountInList = items.filter((i) => i.duplicateWarning).length;
  const missingVatCountInList = items.filter((i) => i.missingVatInvoiceWarning).length;
  const softCapAlertCheck = lyBrief?.checks.find((c) => c.code === 'monthly_soft_cap_alert' && c.count > 0);
  const decisionBusy = approveMut.isPending || rejectMut.isPending;
  const settleBusy = settlePayrollMut.isPending || settleVoucherMut.isPending;

  return (
    <Card
      id={mode === 'branch_self' ? 'hr-branch-staff-expenses-queue' : 'hr-staff-expenses-queue'}
      tabIndex={-1}
      className="p-6 outline-none"
      data-testid="hr-staff-expense-queue"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold">{t('title')}</h3>
            <Badge variant="outline" data-testid="hr-staff-expense-scope-badge">
              {scope === 'branch' ? t('scopeBranchBadge') : t('scopeOrgBadge')}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {isOwnerOrAdmin ? t('subtitleOwner') : t('subtitleBranch')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={briefMut.isPending}
            disabled={briefMut.isPending}
            className={PHONE_TARGET}
            onClick={() => briefMut.mutate({ scopeKey: briefScopeKeyRef.current })}
            data-testid="hr-staff-expense-ly-brief-btn"
          >
            {briefMut.isPending
              ? t('lyBriefLoading')
              : t('lyBriefBtn')}
          </Button>

          {isOwnerOrAdmin && (
            <Button
              type="button"
              size="sm"
              variant={policyDrawerOpen ? 'secondary' : 'outline'}
              aria-expanded={policyDrawerOpen}
              className={PHONE_TARGET}
              onClick={() => setPolicyDrawerOpen((open) => !open)}
              data-testid="hr-staff-expense-policy-toggle"
            >
              {t('policySettingsBtn')}
            </Button>
          )}

          {isOwnerOrAdmin && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={exportXlsxMut.isPending}
              disabled={exportXlsxMut.isPending}
              className={PHONE_TARGET}
              onClick={() => exportXlsxMut.mutate()}
              data-testid="hr-staff-expense-export-xlsx"
            >
              {t('exportXlsxBtn')}
            </Button>
          )}
        </div>
      </div>

      {/* Deterministic Ly inline summary strip (zero LLM cost) */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2">
        <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-staff-expense-totals">
          {t('totalsSummary', {
            submitted: f.money(totals.submittedTotal, 'VND'),
            approved: f.money(totals.approvedTotal, 'VND'),
            rejected: f.money(totals.rejectedTotal, 'VND'),
          })}
        </p>
        <div className="flex flex-wrap items-center gap-1.5" data-testid="hr-staff-expense-deterministic-strip">
          {duplicateCountInList > 0 && (
            <Badge variant="warning" data-testid="hr-staff-expense-strip-duplicate">
              {t('checkBadgeDuplicate', { count: duplicateCountInList })}
            </Badge>
          )}
          {missingVatCountInList > 0 && (
            <Badge variant="warning" data-testid="hr-staff-expense-strip-missing-vat">
              {t('checkBadgeMissingVat', { count: missingVatCountInList })}
            </Badge>
          )}
          {softCapAlertCheck && (
            <Badge variant="warning" data-testid="hr-staff-expense-soft-cap-badge">
              {t('checkBadgeSoftCap', { count: softCapAlertCheck.count })}
            </Badge>
          )}
        </div>
      </div>

      {/* Filter bar */}
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
          <Label htmlFor={`staff-exp-status-${mode}`} className="text-xs text-muted-foreground">
            {t('statusFilterLabel')}
          </Label>
          <NativeSelect
            id={`staff-exp-status-${mode}`}
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setLyBrief(null);
            }}
            data-testid="hr-staff-expense-status-filter"
          >
            <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
            {HR_STAFF_EXPENSE_STATUS_VALUES.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {tm(`statuses.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
          <Label htmlFor={`staff-exp-cat-${mode}`} className="text-xs text-muted-foreground">
            {t('categoryFilterLabel')}
          </Label>
          <NativeSelect
            id={`staff-exp-cat-${mode}`}
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setLyBrief(null);
            }}
            data-testid="hr-staff-expense-category-filter"
          >
            <NativeSelectOption value="">{t('allCategories')}</NativeSelectOption>
            {HR_STAFF_EXPENSE_CATEGORY_VALUES.map((cat) => (
              <NativeSelectOption key={cat} value={cat}>
                {tm(`categories.${cat}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`staff-exp-month-${mode}`} className="text-xs text-muted-foreground">
            {t('monthFilterLabel')}
          </Label>
          <Input
            id={`staff-exp-month-${mode}`}
            value={monthFilter}
            onChange={(e) => {
              setMonthFilter(e.target.value);
              setLyBrief(null);
            }}
            placeholder="YYYY-MM"
            className={PHONE_TARGET}
            data-testid="hr-staff-expense-month-filter"
          />
        </div>

        {isOwnerOrAdmin && activeWorkLocations.length > 0 && (
          <div className={`space-y-1 ${PHONE_SELECT_TARGET}`} data-testid="hr-staff-expense-branch-filter-wrap">
            <Label htmlFor={`staff-exp-branch-${mode}`} className="text-xs text-muted-foreground">
              {t('branchFilterLabel')}
            </Label>
            <NativeSelect
              id={`staff-exp-branch-${mode}`}
              value={workLocationFilter}
              onChange={(e) => {
                setWorkLocationFilter(e.target.value);
                setLyBrief(null);
              }}
              data-testid="hr-staff-expense-branch-filter"
            >
              <NativeSelectOption value="">{t('allBranches')}</NativeSelectOption>
              {activeWorkLocations.map((wl) => (
                <NativeSelectOption key={wl.id} value={wl.id}>
                  {wl.code ? `${wl.name} (${wl.code})` : wl.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {/* Optional task-framed Ly review brief (tainted: true, humanApprovalRequired: true, 100% AI-off fallback) */}
      {lyBrief && (
        <div
          role="region"
          aria-label={t('lyBriefTitle')}
          className="mb-4 space-y-2 rounded-lg border border-border bg-muted/20 p-4"
          data-testid="hr-staff-expense-ly-brief"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold text-foreground">
                {t('lyBriefTitle')} ({lyBrief.month})
              </span>
              <Badge variant="proposal" data-testid="hr-staff-expense-ly-tainted-badge">
                {t('lyBriefTaintedBadge')}
              </Badge>
              <Badge variant="secondary" data-testid="hr-staff-expense-ly-mode-badge">
                {lyBrief.ai.ok ? t('lyBriefModeAi') : t('lyBriefModeDeterministic')}
              </Badge>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setLyBrief(null)}
              data-testid="hr-staff-expense-ly-brief-close"
            >
              {t('closeBtn')}
            </Button>
          </div>

          {lyBrief.checks.length > 0 && (
            <div className="flex flex-wrap gap-2" data-testid="hr-staff-expense-ly-checks">
              {lyBrief.checks.map((chk) => (
                <Badge
                  key={chk.code}
                  variant={chk.severity === 'warn' ? 'warning' : 'secondary'}
                  data-testid={`hr-staff-expense-check-${chk.code}`}
                >
                  {locale === 'en' ? chk.summaryEn : chk.summaryVi}
                </Badge>
              ))}
            </div>
          )}

          <p className="text-xs text-foreground" data-testid="hr-staff-expense-ly-summary">
            {lyBrief.summary}
          </p>

          {lyBrief.highlights.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
              {lyBrief.highlights.map((h, idx) => (
                <li key={idx}>{h}</li>
              ))}
            </ul>
          )}

          {lyBrief.nextActions.length > 0 && (
            <div className="space-y-1 border-t border-border pt-2">
              <p className="text-xs font-medium text-foreground">{t('lyBriefNextActionsTitle')}</p>
              <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                {lyBrief.nextActions.map((act, idx) => (
                  <li key={idx}>{act}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* Owner/admin-only soft-cap & VAT threshold policy settings drawer */}
      {isOwnerOrAdmin && policyDrawerOpen && (
        <div
          role="region"
          aria-label={t('policyDrawerTitle')}
          className="mb-4 space-y-4 rounded-lg border border-border bg-muted/20 p-4"
          data-testid="hr-staff-expense-policy-drawer"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h4 className="text-sm font-semibold text-foreground">{t('policyDrawerTitle')}</h4>
              <p className="text-xs text-muted-foreground">{t('policyDrawerSubtitleHelp')}</p>
            </div>
            {policyData?.usingDefaults && (
              <Badge variant="outline" data-testid="hr-staff-expense-policy-defaults-badge">
                {t('policyUsingDefaultsBadge')}
              </Badge>
            )}
          </div>

          <form onSubmit={handleSavePolicy} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" data-testid="hr-staff-expense-policy-form">
            <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
              <Label htmlFor="policy-category" className="text-xs">
                {t('policyCategoryLabel')}
              </Label>
              <NativeSelect
                id="policy-category"
                value={policyCategory}
                onChange={(e) => {
                  setPolicyCategory(e.target.value as HrStaffExpenseCategoryValue);
                  setPolicySavedNotice(false);
                }}
                data-testid="hr-staff-expense-policy-category"
              >
                {HR_STAFF_EXPENSE_CATEGORY_VALUES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {tm(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {activeWorkLocations.length > 0 && (
              <div className={`space-y-1 ${PHONE_SELECT_TARGET}`} data-testid="hr-staff-expense-policy-branch-wrap">
                <Label htmlFor="policy-branch" className="text-xs">
                  {t('policyBranchLabel')}
                </Label>
                <NativeSelect
                  id="policy-branch"
                  value={policyBranchId}
                  onChange={(e) => {
                    setPolicyBranchId(e.target.value);
                    setPolicySavedNotice(false);
                  }}
                  data-testid="hr-staff-expense-policy-branch"
                >
                  <NativeSelectOption value="">{t('policyAllBranchesOption')}</NativeSelectOption>
                  {activeWorkLocations.map((wl) => (
                    <NativeSelectOption key={wl.id} value={wl.id}>
                      {wl.code ? `${wl.name} (${wl.code})` : wl.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="policy-monthly-cap" className="text-xs">
                {t('policyMonthlySoftCapLabel')}
              </Label>
              <Input
                id="policy-monthly-cap"
                inputMode="decimal"
                value={policyMonthlyCap}
                onChange={(e) => {
                  setPolicyMonthlyCap(e.target.value);
                  setPolicySavedNotice(false);
                }}
                placeholder={t('policyMonthlySoftCapPlaceholder')}
                className={PHONE_TARGET}
                data-testid="hr-staff-expense-policy-monthly-cap"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="policy-branch-max" className="text-xs">
                {t('policyBranchMaxApproveLabel')}
              </Label>
              <Input
                id="policy-branch-max"
                inputMode="decimal"
                value={policyBranchMaxApprove}
                onChange={(e) => {
                  setPolicyBranchMaxApprove(e.target.value);
                  setPolicySavedNotice(false);
                }}
                className={PHONE_TARGET}
                data-testid="hr-staff-expense-policy-branch-max"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="policy-vat-threshold" className="text-xs">
                {t('policyVatThresholdLabel')}
              </Label>
              <Input
                id="policy-vat-threshold"
                inputMode="decimal"
                value={policyVatThreshold}
                onChange={(e) => {
                  setPolicyVatThreshold(e.target.value);
                  setPolicySavedNotice(false);
                }}
                className={PHONE_TARGET}
                data-testid="hr-staff-expense-policy-vat-threshold"
              />
            </div>

            <div className="flex items-end">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={policyRequireReceipt}
                  onCheckedChange={(checked) => {
                    setPolicyRequireReceipt(Boolean(checked));
                    setPolicySavedNotice(false);
                  }}
                  data-testid="hr-staff-expense-policy-require-receipt"
                />
                <span>{t('policyRequireReceiptLabel')}</span>
              </label>
            </div>

            <div className="sm:col-span-2 lg:col-span-3 flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                loading={upsertPolicyMut.isPending}
                disabled={!policyFormValid || upsertPolicyMut.isPending}
                className={PHONE_TARGET}
                data-testid="hr-staff-expense-policy-save"
              >
                {t('policySaveBtn')}
              </Button>
              {policySavedNotice && (
                <span role="status" className="text-xs text-muted-foreground" data-testid="hr-staff-expense-policy-saved">
                  {t('policySavedNotice')}
                </span>
              )}
              {upsertPolicyMut.error && <ErrorText>{formatKnownError(upsertPolicyMut.error)}</ErrorText>}
            </div>
          </form>

          {policyData && policyData.items.length > 0 && (
            <div className="space-y-2 border-t border-border pt-3">
              <p className="text-xs font-medium text-foreground">{t('policyListTitle')}</p>
              <div className="space-y-1.5">
                {policyData.items.map((pol, idx) => (
                  <div
                    key={pol.id ?? `default-${pol.category}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2.5 text-xs"
                    data-testid="hr-staff-expense-policy-row"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                        <span>{tm(`categories.${pol.category}`)}</span>
                        {pol.workLocationName && <Badge variant="outline">{pol.workLocationName}</Badge>}
                        {pol.isDefault && <Badge variant="secondary">{t('policyDefaultTag')}</Badge>}
                        {pol.requireReceipt && <Badge variant="outline">{t('policyReceiptRequiredTag')}</Badge>}
                      </div>
                      <p className="text-muted-foreground tabular-nums">
                        {t('policyRowSummary', {
                          softCap: pol.monthlySoftCapVnd
                            ? f.money(pol.monthlySoftCapVnd, 'VND')
                            : t('policyNoCap'),
                          branchCap: f.money(pol.branchManagerMaxApproveVnd, 'VND'),
                          vatThreshold: f.money(pol.vatInvoiceThresholdVnd, 'VND'),
                        })}
                      </p>
                    </div>
                    {pol.id && !pol.isDefault && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={archivePolicyMut.isPending && archivePolicyMut.variables === pol.id}
                        disabled={archivePolicyMut.isPending}
                        className={PHONE_TARGET}
                        onClick={() => archivePolicyMut.mutate(pol.id!)}
                        data-testid="hr-staff-expense-policy-archive"
                      >
                        {t('policyArchiveBtn')}
                      </Button>
                    )}
                  </div>
                ))}
              </div>
              {archivePolicyMut.error && <ErrorText>{formatKnownError(archivePolicyMut.error)}</ErrorText>}
            </div>
          )}
        </div>
      )}

      {listQuery.error && <ErrorText>{formatKnownError(listQuery.error)}</ErrorText>}
      {briefMut.error && <ErrorText>{formatKnownError(briefMut.error)}</ErrorText>}
      {exportXlsxMut.error && <ErrorText>{formatKnownError(exportXlsxMut.error)}</ErrorText>}

      {exportNotice && (
        <p role="status" className="mb-3 text-xs text-muted-foreground" data-testid="hr-staff-expense-export-notice">
          {t('exportXlsxSuccess', { filename: exportNotice.filename, count: exportNotice.count })}
        </p>
      )}

      {settlementNotice && (
        <p role="status" className="mb-3 text-xs text-muted-foreground" data-testid="hr-staff-expense-settlement-notice">
          {settlementNotice.kind === 'voucher'
            ? t('settledVoucherNotice')
            : settlementNotice.kind === 'payroll_synced'
              ? t('settledPayrollSyncedNotice', { month: settlementNotice.month })
              : t('settledPayrollAwaitingNotice', { month: settlementNotice.month })}
        </p>
      )}

      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-staff-expense-empty">
          {t('empty')}
        </p>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const localOverride = settledOverrides[item.id];
            const effectiveSettlementMode = localOverride?.mode ?? item.settlementMode;
            const effectiveSettlementMonth =
              localOverride?.mode === 'payroll_reimbursement'
                ? localOverride.settlementMonth
                : item.settlementMonth;
            const effectiveFinanceProposalId =
              localOverride?.mode === 'finance_voucher'
                ? localOverride.financeProposalId
                : item.financeProposalId;
            const isSettled =
              effectiveSettlementMode !== null ||
              item.settledAt !== null ||
              item.payrollRunId !== null ||
              effectiveFinanceProposalId !== null;

            const sDraft = getSettlementDraft(item);
            const payrollMonthTrimmed = sDraft.month.trim();
            const payrollMonthValid = MONTH_RE.test(payrollMonthTrimmed);
            const payrollMonthLocked =
              isOwnerOrAdmin &&
              payrollMonthValid &&
              lockedRunMonths.has(`${item.legalEntityId}:${payrollMonthTrimmed}`);
            const showEscalationNotice =
              item.status === 'submitted' &&
              item.exceedsBranchCap &&
              !item.canApprove &&
              !isOwnerOrAdmin;
            const canApproveRow = item.canApprove;
            const proposalHref =
              effectiveFinanceProposalId && slug
                ? `/${encodeURIComponent(slug)}/inbox/${encodeURIComponent(effectiveFinanceProposalId)}`
                : null;

            return (
              <div
                key={item.id}
                className="space-y-3 rounded-md border border-border p-3 text-sm"
                data-testid="hr-staff-expense-row"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium">
                    <span>
                      {item.employeeName} | {tm(`categories.${item.category}`)} | {item.expenseOn} |{' '}
                      <span className="tabular-nums">{f.money(item.amount, 'VND')}</span>
                    </span>
                    {item.workLocationName && (
                      <Badge variant="outline" data-testid="hr-staff-expense-row-branch">
                        {item.workLocationName}
                      </Badge>
                    )}
                    {item.hasVatInvoice && <Badge variant="outline">{tm('vatBadge')}</Badge>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.duplicateWarning && (
                      <Badge variant="warning" data-testid="hr-staff-expense-duplicate-badge">
                        {t('duplicateBadge', { count: Math.max(1, item.duplicateMatchCount) })}
                      </Badge>
                    )}
                    {item.missingVatInvoiceWarning && (
                      <Badge variant="warning" data-testid="hr-staff-expense-missing-vat-badge">
                        {t('missingVatBadge')}
                      </Badge>
                    )}
                    {item.ocrSuggested && (
                      <Badge variant="outline">{t('ocrBadge')}</Badge>
                    )}
                    {effectiveSettlementMode === 'payroll_reimbursement' && effectiveSettlementMonth && (
                      <Badge variant="secondary" data-testid="hr-staff-expense-settled-badge">
                        {t('settledPayrollBadge', { month: effectiveSettlementMonth })}
                      </Badge>
                    )}
                    {effectiveSettlementMode === 'finance_voucher' && (
                      <Badge variant="secondary" data-testid="hr-staff-expense-settled-badge">
                        {t('settledVoucherBadge')}
                      </Badge>
                    )}
                    <Badge variant={EXPENSE_STATUS_BADGE[item.status]}>{tm(`statuses.${item.status}`)}</Badge>
                  </div>
                </div>

                {item.duplicateWarning && (
                  <p
                    role="alert"
                    className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                    data-testid="hr-staff-expense-duplicate-warning"
                  >
                    {queueDuplicateWarningText(t, item)}
                  </p>
                )}

                {showEscalationNotice && (
                  <p
                    role="status"
                    className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs font-medium text-foreground"
                    data-testid="hr-staff-expense-escalation-notice"
                  >
                    {t('branchCapEscalationNotice', {
                      cap: f.money(item.branchCapVnd ?? HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND, 'VND'),
                    })}
                  </p>
                )}

                <div className="space-y-0.5 text-xs text-muted-foreground">
                  {(item.departmentName || item.vendorName || item.invoiceNumber || item.description) && (
                    <p>
                      {[
                        item.departmentName,
                        item.vendorName,
                        item.invoiceNumber ? `#${item.invoiceNumber}` : null,
                        item.description,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                  {item.receipt && (
                    <p>
                      {t('receiptLabel', {
                        filename: item.receipt.filename,
                        sizeKb: String(Math.max(1, Math.ceil(item.receipt.sizeBytes / 1024))),
                      })}
                    </p>
                  )}
                  {item.decisionNote && (
                    <p>{tm('decisionNotePrefix', { note: item.decisionNote })}</p>
                  )}
                </div>

                {/* Approve / Reject bar for submitted claims */}
                {item.status === 'submitted' && (canApproveRow || item.canReject) && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
                    <Label htmlFor={`staff-exp-note-${item.id}`} className="sr-only">
                      {t('notePlaceholder')}
                    </Label>
                    <Input
                      id={`staff-exp-note-${item.id}`}
                      value={notes[item.id] ?? ''}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder={t('notePlaceholder')}
                      className={`max-w-xs ${PHONE_TARGET}`}
                      data-testid="hr-staff-expense-note"
                    />
                    {canApproveRow && (
                      <Button
                        type="button"
                        size="sm"
                        loading={approveMut.isPending && approveMut.variables?.claimId === item.id}
                        disabled={decisionBusy}
                        aria-label={t('approveAria', { name: item.employeeName })}
                        className={PHONE_TARGET}
                        onClick={() => approveMut.mutate({ claimId: item.id, note: notes[item.id] ?? '' })}
                        data-testid="hr-staff-expense-approve"
                      >
                        {t('approveBtn')}
                      </Button>
                    )}
                    {item.canReject && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        loading={rejectMut.isPending && rejectMut.variables?.claimId === item.id}
                        disabled={decisionBusy}
                        aria-label={t('rejectAria', { name: item.employeeName })}
                        className={PHONE_TARGET}
                        onClick={() => rejectMut.mutate({ claimId: item.id, note: notes[item.id] ?? '' })}
                        data-testid="hr-staff-expense-reject"
                      >
                        {t('rejectBtn')}
                      </Button>
                    )}
                  </div>
                )}

                {/* Owner/admin-only single-shot payout settlement controls on approved claims */}
                {isOwnerOrAdmin && item.status === 'approved' && (
                  <div
                    className="space-y-3 border-t border-border pt-3"
                    data-testid="hr-staff-expense-settlement-section"
                  >
                    {isSettled ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 p-2.5 text-xs">
                        <div className="space-y-0.5">
                          <p className="font-medium text-foreground" data-testid="hr-staff-expense-settled-summary">
                            {effectiveSettlementMode === 'payroll_reimbursement'
                              ? t('settledPayrollLockedSummary', {
                                  month: effectiveSettlementMonth ?? item.expenseOn.slice(0, 7),
                                })
                              : t('settledVoucherLockedSummary')}
                          </p>
                          {effectiveSettlementMode === 'finance_voucher' && proposalHref && (
                            <a
                              href={proposalHref}
                              className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2 md:min-h-0"
                              data-testid="hr-staff-expense-finance-proposal-link"
                            >
                              {t('viewFinanceProposalLink')}
                            </a>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled
                            className={PHONE_TARGET}
                            data-testid="hr-staff-expense-settle-payroll"
                          >
                            {t('settlePayrollBtn')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled
                            className={PHONE_TARGET}
                            data-testid="hr-staff-expense-settle-voucher"
                          >
                            {t('settleVoucherBtn')}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3" data-testid="hr-staff-expense-settlement-controls">
                        <p className="text-xs font-medium text-foreground">{t('settlementChoiceHint')}</p>

                        <div className="grid gap-3 lg:grid-cols-2">
                          {/* Path A: Settle into draft payroll */}
                          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                            <div className="space-y-1">
                              <Label htmlFor={`settle-month-${item.id}`} className="text-xs">
                                {t('settlementMonthLabel')}
                              </Label>
                              <Input
                                id={`settle-month-${item.id}`}
                                value={sDraft.month}
                                onChange={(e) => updateSettlementDraft(item, { month: e.target.value })}
                                placeholder="YYYY-MM"
                                className={PHONE_TARGET}
                                data-testid="hr-staff-expense-settle-month"
                              />
                            </div>
                            {payrollMonthLocked && (
                              <p
                                role="status"
                                className="text-xs font-medium text-warning"
                                data-testid="hr-staff-expense-month-locked"
                              >
                                {t('monthLockedNotice', { month: payrollMonthTrimmed })}
                              </p>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              loading={settlePayrollMut.isPending && settlePayrollMut.variables?.claimId === item.id}
                              disabled={settleBusy || !payrollMonthValid || payrollMonthLocked}
                              className={PHONE_TARGET}
                              onClick={() =>
                                settlePayrollMut.mutate({
                                  claimId: item.id,
                                  settlementMonth: payrollMonthTrimmed,
                                })
                              }
                              data-testid="hr-staff-expense-settle-payroll"
                            >
                              {t('settlePayrollBtn')}
                            </Button>
                          </div>

                          {/* Path B: Settle via Finance voucher proposal */}
                          <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
                            <div className="grid gap-2 sm:grid-cols-3">
                              <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
                                <Label htmlFor={`settle-vtype-${item.id}`} className="text-xs">
                                  {t('voucherTypeLabel')}
                                </Label>
                                <NativeSelect
                                  id={`settle-vtype-${item.id}`}
                                  value={sDraft.voucherType}
                                  onChange={(e) => {
                                    const vt = e.target.value as HrStaffExpenseVoucherType;
                                    updateSettlementDraft(item, {
                                      voucherType: vt,
                                      cashAccount: vt === 'cash_payment' ? '1111' : '1121',
                                    });
                                  }}
                                  data-testid="hr-staff-expense-voucher-type"
                                >
                                  {HR_STAFF_EXPENSE_VOUCHER_TYPES.map((vt) => (
                                    <NativeSelectOption key={vt} value={vt}>
                                      {vt === 'cash_payment' ? t('voucherCashPayment') : t('voucherBankDebit')}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`settle-cash-${item.id}`} className="text-xs">
                                  {t('cashAccountLabel')}
                                </Label>
                                <Input
                                  id={`settle-cash-${item.id}`}
                                  inputMode="numeric"
                                  maxLength={8}
                                  value={sDraft.cashAccount}
                                  onChange={(e) => updateSettlementDraft(item, { cashAccount: e.target.value })}
                                  className={PHONE_TARGET}
                                  data-testid="hr-staff-expense-cash-account"
                                />
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`settle-exp-${item.id}`} className="text-xs">
                                  {t('expenseAccountLabel')}
                                </Label>
                                <Input
                                  id={`settle-exp-${item.id}`}
                                  inputMode="numeric"
                                  maxLength={8}
                                  value={sDraft.expenseAccount}
                                  onChange={(e) => updateSettlementDraft(item, { expenseAccount: e.target.value })}
                                  className={PHONE_TARGET}
                                  data-testid="hr-staff-expense-expense-account"
                                />
                              </div>
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              loading={settleVoucherMut.isPending && settleVoucherMut.variables?.item.id === item.id}
                              disabled={
                                settleBusy ||
                                (sDraft.cashAccount.trim() !== '' && !ACCOUNT_CODE_RE.test(sDraft.cashAccount.trim())) ||
                                (sDraft.expenseAccount.trim() !== '' && !ACCOUNT_CODE_RE.test(sDraft.expenseAccount.trim()))
                              }
                              className={PHONE_TARGET}
                              onClick={() => settleVoucherMut.mutate({ item, draft: sDraft })}
                              data-testid="hr-staff-expense-settle-voucher"
                            >
                              {t('settleVoucherBtn')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {approveMut.error && <ErrorText>{formatKnownError(approveMut.error)}</ErrorText>}
      {rejectMut.error && <ErrorText>{formatKnownError(rejectMut.error)}</ErrorText>}
      {settlePayrollMut.error && <ErrorText>{formatKnownError(settlePayrollMut.error)}</ErrorText>}
      {settleVoucherMut.error && <ErrorText>{formatKnownError(settleVoucherMut.error)}</ErrorText>}
    </Card>
  );
}
