// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39B Slice 3 (#10652): Non-trip staff daily operating expenses & petty-cash
// reimbursement submit, edit draft, cancel, OCR autofill, and tracker card for `/hr/my`.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_RECEIPT_OCR_ALLOWED_MIMES,
  HR_RECEIPT_OCR_MAX_BYTES,
  HR_STAFF_EXPENSE_CATEGORY_VALUES,
  HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
  HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  HR_STAFF_EXPENSE_STATUS_VALUES,
  vietnamToday,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAllowedMime,
  type HrSelfStaffExpenseDuplicateCheck,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseOcrAutofillResult,
  type HrStaffExpensePolicyView,
  type HrStaffExpenseStatusValue,
  type HrStaffExpenseView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const LOCAL_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const POSITIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;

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

export function normalizeStaffExpenseAmount(raw: string, locale: 'vi' | 'en' = 'vi'): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';

  const groupSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const decParts = compact.split(decSep);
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
    if (decimalPart.length === 0 || !/^\d{1,2}$/.test(decimalPart)) return '';
    return `${cleanInteger}.${decimalPart}`;
  }
  return cleanInteger;
}

export function isValidPositiveStaffExpenseMoney(raw: string, locale: 'vi' | 'en' = 'vi'): boolean {
  const cleaned = normalizeStaffExpenseAmount(raw, locale);
  if (!cleaned || !POSITIVE_MONEY_RE.test(cleaned)) return false;
  try {
    return money(cleaned).greaterThan(0);
  } catch {
    return false;
  }
}

export function resolveEffectivePolicyForCategory(
  policies: readonly HrStaffExpensePolicyView[],
  category: HrStaffExpenseCategoryValue,
  workLocationId: string | null,
): {
  vatInvoiceThresholdVnd: string;
  requireReceipt: boolean;
  monthlySoftCapVnd: string | null;
  branchManagerMaxApproveVnd: string;
} {
  const activeForCategory = policies.filter((p) => p.active && p.category === category);
  const branchMatch = workLocationId
    ? activeForCategory.find((p) => p.workLocationId === workLocationId)
    : undefined;
  const entityDefault = activeForCategory.find((p) => p.workLocationId === null);
  const chosen = branchMatch ?? entityDefault;
  return {
    vatInvoiceThresholdVnd: chosen?.vatInvoiceThresholdVnd ?? HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
    requireReceipt: chosen?.requireReceipt ?? false,
    monthlySoftCapVnd: chosen?.monthlySoftCapVnd ?? null,
    branchManagerMaxApproveVnd: chosen?.branchManagerMaxApproveVnd ?? HR_STAFF_EXPENSE_DEFAULT_BRANCH_CAP_VND,
  };
}

export function countSelfStaffExpenseDuplicateMatches(
  form: {
    vendorName: string;
    invoiceNumber: string;
    amount: string;
    expenseOn: string;
    receiptSha256: string | null;
    excludeClaimId?: string | null | undefined;
  },
  items: readonly HrStaffExpenseView[],
  locale: 'vi' | 'en' = 'vi',
): number {
  const normInv = form.invoiceNumber.trim().toLowerCase();
  const normVendor = form.vendorName.trim().toLowerCase();
  const cleanedAmount = normalizeStaffExpenseAmount(form.amount, locale);
  let parsedAmount: ReturnType<typeof money> | null = null;
  if (POSITIVE_MONEY_RE.test(cleanedAmount)) {
    try {
      const dec = money(cleanedAmount);
      if (dec.greaterThan(0)) parsedAmount = dec;
    } catch {
      parsedAmount = null;
    }
  }

  const matchedIds = new Set<string>();
  for (const item of items) {
    if (form.excludeClaimId && item.id === form.excludeClaimId) continue;
    if (item.status !== 'draft' && item.status !== 'submitted' && item.status !== 'approved') {
      continue;
    }
    const itemNormInv = item.invoiceNumber?.trim().toLowerCase() ?? '';
    const itemNormVendor = item.vendorName?.trim().toLowerCase() ?? '';
    const amountDateMatches =
      item.expenseOn === form.expenseOn &&
      parsedAmount !== null &&
      money(item.amount).equals(parsedAmount);
    const invoiceMatches = normInv.length > 0 && itemNormInv === normInv && amountDateMatches;
    const vendorMatches = normVendor.length > 0 && itemNormVendor === normVendor && amountDateMatches;
    const shaMatches =
      form.receiptSha256 !== null &&
      item.receipt !== null &&
      item.receipt.sha256 === form.receiptSha256;
    if (invoiceMatches || vendorMatches || shaMatches) {
      matchedIds.add(item.id);
    }
  }
  return matchedIds.size;
}

function buildDuplicateProbeInput(
  form: {
    linked: boolean;
    vendorName: string;
    invoiceNumber: string;
    amount: string;
    expenseOn: string;
    receiptSha256: string | null;
    excludeClaimId: string | null;
  },
  locale: 'vi' | 'en' = 'vi',
): HrSelfStaffExpenseDuplicateCheck | null {
  if (!form.linked) return null;
  if (!LOCAL_DATE_RE.test(form.expenseOn)) return null;
  const cleanedAmount = normalizeStaffExpenseAmount(form.amount, locale);
  if (!cleanedAmount || !POSITIVE_MONEY_RE.test(cleanedAmount)) return null;
  try {
    if (!money(cleanedAmount).greaterThan(0)) return null;
  } catch {
    return null;
  }
  const trimmedInvoice = form.invoiceNumber.trim();
  const trimmedVendor = form.vendorName.trim();
  if (!trimmedInvoice && !trimmedVendor && !form.receiptSha256) return null;
  return {
    expenseOn: form.expenseOn,
    amount: cleanedAmount,
    ...(trimmedVendor ? { vendorName: trimmedVendor } : {}),
    ...(trimmedInvoice ? { invoiceNumber: trimmedInvoice } : {}),
    ...(form.receiptSha256 ? { receiptSha256: form.receiptSha256 } : {}),
    ...(form.excludeClaimId ? { excludeClaimId: form.excludeClaimId } : {}),
  };
}

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

function inferReceiptMimeType(file: File): HrReceiptOcrAllowedMime | null {
  if ((HR_RECEIPT_OCR_ALLOWED_MIMES as readonly string[]).includes(file.type)) {
    return file.type as HrReceiptOcrAllowedMime;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

function selfDuplicateWarningText(
  t: ReturnType<typeof useTranslations<'hrMy.stage39b'>>,
  item: HrStaffExpenseView,
): string {
  const count = Math.max(1, item.duplicateMatchCount);
  const hasInvoice = item.duplicateReasons.includes('invoice_tuple');
  const hasSha = item.duplicateReasons.includes('receipt_sha256');
  const hasVendor = item.duplicateReasons.includes('vendor_tuple');
  if ((hasInvoice || hasVendor) && hasSha) return t('duplicateItemBothWarning', { count });
  if (hasSha) return t('duplicateItemShaWarning', { count });
  if (hasVendor && !hasInvoice) return t('duplicateItemVendorWarning', { count });
  return t('duplicateItemInvoiceWarning', { count });
}

function extractErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const data = (error as { data?: { code?: unknown } }).data;
  return typeof data?.code === 'string' ? data.code : null;
}

export interface HrSelfStaffExpensesCardProps {
  /** Optional SSR/test data override. */
  dataOverride?: HrSelfStaffExpenseListResult | undefined;
  /** Optional OCR result override for SSR/unit testing. */
  initialOcrResult?: HrStaffExpenseOcrAutofillResult | null | undefined;
}

export function HrSelfStaffExpensesCard({
  dataOverride,
  initialOcrResult = null,
}: HrSelfStaffExpensesCardProps = {}) {
  const t = useTranslations('hrMy.stage39b');
  const tFilter = useTranslations('hrEmployees.stage39bExpenses');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const receiptInputId = useId();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const formSessionRef = useRef(0);

  const [listStatusFilter, setListStatusFilter] = useState<string>('');
  const [editingClaimId, setEditingClaimId] = useState<string | null>(null);
  const [category, setCategory] = useState<HrStaffExpenseCategoryValue>('transport_grab');
  const [expenseOn, setExpenseOn] = useState(() => vietnamToday());
  const [amount, setAmount] = useState('');
  const [workLocationId, setWorkLocationId] = useState<string>('');
  const [workLocationTouched, setWorkLocationTouched] = useState(false);
  const [vendorName, setVendorName] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [hasVatInvoice, setHasVatInvoice] = useState(false);
  const [description, setDescription] = useState('');
  const [receipt, setReceipt] = useState<HrReceiptAttachmentMeta | null>(
    () => initialOcrResult?.receiptMeta ?? null,
  );
  const [ocrResult, setOcrResult] = useState<HrStaffExpenseOcrAutofillResult | null>(initialOcrResult);
  const [ocrSuggested, setOcrSuggested] = useState(() => Boolean(initialOcrResult?.draft));
  const [ocrClientError, setOcrClientError] = useState<
    | { kind: 'unsupported_file' }
    | { kind: 'file_too_large' }
    | { kind: 'remote'; error: unknown }
    | null
  >(null);
  const [submitDuplicateCount, setSubmitDuplicateCount] = useState<number | null>(null);
  const [selfApprovedNotice, setSelfApprovedNotice] = useState(false);
  const skipSubmitDupClearRef = useRef(false);

  useEffect(() => {
    if (skipSubmitDupClearRef.current) {
      skipSubmitDupClearRef.current = false;
      return;
    }
    setSubmitDuplicateCount(null);
  }, [vendorName, invoiceNumber, amount, expenseOn, receipt]);

  const listQuery = useQuery({
    ...orpc.hr.self.staffExpense.list.queryOptions({
      input: {
        ...(listStatusFilter ? { status: listStatusFilter as HrStaffExpenseStatusValue } : {}),
        limit: 100,
      },
    }),
    enabled: dataOverride === undefined,
    ...ONCE,
  });

  const data = dataOverride ?? listQuery.data;
  const linked = Boolean(data?.employeeId);
  const workLocations = data?.workLocations ?? [];
  const homeLocationId = data?.homeLocationId ?? null;
  const policies = data?.policies ?? [];
  const items = data?.items ?? [];
  const totals = data?.totals ?? {
    draftTotal: '0',
    submittedTotal: '0',
    approvedTotal: '0',
    rejectedTotal: '0',
  };

  // Auto-select the employee's active home branch when the org has branches configured and the user has not chosen otherwise.
  // Never default to an archived homeLocationId that is no longer in the active workLocations list.
  const activeHomeLocationId =
    homeLocationId && workLocations.some((wl) => wl.id === homeLocationId)
      ? homeLocationId
      : '';
  const effectiveWorkLocationId =
    workLocations.length === 0
      ? ''
      : workLocationTouched
        ? workLocationId
        : activeHomeLocationId;

  const effectivePolicy = useMemo(
    () =>
      resolveEffectivePolicyForCategory(
        policies,
        category,
        effectiveWorkLocationId || null,
      ),
    [policies, category, effectiveWorkLocationId],
  );

  const cleanedAmount = normalizeHrCurrencyInput(amount, orgCurrency, locale, 2);
  const amountValid = cleanedAmount !== '' && !/^0+(?:\.0+)?$/.test(cleanedAmount);
  const dateValid = LOCAL_DATE_RE.test(expenseOn);
  const missingVatHint = useMemo(() => {
    if (hasVatInvoice || !amountValid) return false;
    try {
      const threshold = money(effectivePolicy.vatInvoiceThresholdVnd);
      return threshold.greaterThan(0) && money(cleanedAmount).greaterThanOrEqualTo(threshold);
    } catch {
      return false;
    }
  }, [hasVatInvoice, amountValid, cleanedAmount, effectivePolicy.vatInvoiceThresholdVnd]);

  const resetForm = () => {
    formSessionRef.current += 1;
    setEditingClaimId(null);
    setCategory('transport_grab');
    setExpenseOn(vietnamToday());
    setAmount('');
    setWorkLocationTouched(false);
    setWorkLocationId(activeHomeLocationId);
    setVendorName('');
    setInvoiceNumber('');
    setHasVatInvoice(false);
    setDescription('');
    setReceipt(null);
    setOcrResult(null);
    setOcrSuggested(false);
    setOcrClientError(null);
  };

  const startEditDraft = (item: HrStaffExpenseView) => {
    formSessionRef.current += 1;
    setEditingClaimId(item.id);
    setCategory(item.category);
    setExpenseOn(item.expenseOn);
    setAmount(formatHrCanonicalForLocale(item.amount, locale, orgCurrency));
    setWorkLocationTouched(true);
    setWorkLocationId(
      item.workLocationId && workLocations.some((wl) => wl.id === item.workLocationId)
        ? item.workLocationId
        : '',
    );
    setVendorName(item.vendorName ?? '');
    setInvoiceNumber(item.invoiceNumber ?? '');
    setHasVatInvoice(item.hasVatInvoice);
    setDescription(item.description ?? '');
    setReceipt(item.receipt);
    setOcrResult(null);
    setOcrSuggested(item.ocrSuggested);
    setOcrClientError(null);
    setSubmitDuplicateCount(null);
    setSelfApprovedNotice(false);
  };

  const scanReceipt = useMutation({
    mutationFn: async ({ file }: { file: File; sessionId: number }) => {
      const mimeType = inferReceiptMimeType(file);
      if (!mimeType) {
        setOcrClientError({ kind: 'unsupported_file' });
        return null;
      }
      if (file.size === 0 || file.size > HR_RECEIPT_OCR_MAX_BYTES) {
        setOcrClientError({ kind: 'file_too_large' });
        return null;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      let fileBase64 = '';
      try {
        fileBase64 = encodeBytesBase64(bytes);
      } finally {
        bytes.fill(0);
      }
      return client.hr.self.staffExpense.ocrAutofill({
        fileName: file.name,
        mimeType,
        fileBase64,
      });
    },
    onSuccess: (res, vars) => {
      if (vars.sessionId !== formSessionRef.current) return;
      if (!res) {
        setOcrResult(null);
        return;
      }
      setOcrClientError(null);
      setReceipt(res.receiptMeta);
      setOcrResult(res);
      const draft = res.draft;
      if (draft) {
        setOcrSuggested(true);
        setCategory(draft.category);
        if (draft.expenseOn) setExpenseOn(draft.expenseOn);
        if (draft.amount) setAmount(locale === 'vi' ? draft.amount.replace('.', ',') : draft.amount);
        if (draft.vendorName) setVendorName(draft.vendorName);
        if (draft.invoiceNumber) setInvoiceNumber(draft.invoiceNumber);
        if (draft.description) setDescription(draft.description);
      }
    },
    onError: (err, vars) => {
      if (vars.sessionId !== formSessionRef.current) return;
      setOcrResult(null);
      setOcrClientError({ kind: 'remote', error: err });
    },
  });

  const submitExpense = useMutation({
    mutationFn: (saveAsDraft: boolean) =>
      client.hr.self.staffExpense.submit({
        category,
        expenseOn,
        amount: cleanedAmount,
        ...(workLocations.length > 0 && (workLocationTouched || effectiveWorkLocationId)
          ? { workLocationId: effectiveWorkLocationId || null }
          : {}),
        ...(vendorName.trim() ? { vendorName: vendorName.trim() } : {}),
        ...(invoiceNumber.trim() ? { invoiceNumber: invoiceNumber.trim() } : {}),
        hasVatInvoice,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(receipt ? { receipt } : {}),
        ocrSuggested,
        saveAsDraft,
      }),
    onSuccess: async (res) => {
      const hasDup = res.duplicateWarning === true;
      skipSubmitDupClearRef.current = hasDup;
      setSelfApprovedNotice(res.selfApproved === true);
      resetForm();
      setSubmitDuplicateCount(hasDup ? Math.max(1, res.duplicateMatchCount ?? 1) : null);
      await invalidateHr();
    },
  });

  const updateDraft = useMutation({
    mutationFn: () => {
      if (!editingClaimId) throw new Error('missing draft id');
      return client.hr.self.staffExpense.updateDraft({
        claimId: editingClaimId,
        category,
        expenseOn,
        amount: cleanedAmount,
        workLocationId:
          workLocations.length > 0 && effectiveWorkLocationId ? effectiveWorkLocationId : null,
        vendorName: vendorName.trim() || null,
        invoiceNumber: invoiceNumber.trim() || null,
        hasVatInvoice,
        description: description.trim() || null,
        receipt,
        ocrSuggested,
      });
    },
    onSuccess: async (res) => {
      const hasDup = res.duplicateWarning === true;
      skipSubmitDupClearRef.current = hasDup;
      setSelfApprovedNotice(false);
      resetForm();
      setSubmitDuplicateCount(hasDup ? Math.max(1, res.duplicateMatchCount ?? 1) : null);
      await invalidateHr();
    },
  });

  const submitDraft = useMutation({
    mutationFn: (claimId: string) => client.hr.self.staffExpense.submitDraft({ claimId }),
    onSuccess: async (res) => {
      const hasDup = res.duplicateWarning === true;
      if (editingClaimId === res.claimId) {
        skipSubmitDupClearRef.current = hasDup;
        resetForm();
      }
      setSelfApprovedNotice(res.selfApproved === true);
      setSubmitDuplicateCount(hasDup ? Math.max(1, res.duplicateMatchCount ?? 1) : null);
      await invalidateHr();
    },
  });

  const cancelExpense = useMutation({
    mutationFn: (claimId: string) => client.hr.self.staffExpense.cancel({ claimId }),
    onSuccess: async (res) => {
      if (editingClaimId === res.claimId) resetForm();
      setSubmitDuplicateCount(null);
      setSelfApprovedNotice(false);
      await invalidateHr();
    },
  });

  const localDuplicateCount = countSelfStaffExpenseDuplicateMatches(
    {
      vendorName,
      invoiceNumber,
      amount,
      expenseOn,
      receiptSha256: receipt?.sha256 ?? null,
      excludeClaimId: editingClaimId,
    },
    items,
    locale,
  );

  const probeInput = buildDuplicateProbeInput(
    {
      linked,
      vendorName,
      invoiceNumber,
      amount,
      expenseOn,
      receiptSha256: receipt?.sha256 ?? null,
      excludeClaimId: editingClaimId,
    },
    locale,
  );
  const probeKey = probeInput ? JSON.stringify(probeInput) : '';
  const [debouncedProbe, setDebouncedProbe] = useState<HrSelfStaffExpenseDuplicateCheck | null>(probeInput);

  useEffect(() => {
    const next: HrSelfStaffExpenseDuplicateCheck | null = probeKey
      ? (JSON.parse(probeKey) as HrSelfStaffExpenseDuplicateCheck)
      : null;
    const timer = setTimeout(() => {
      setDebouncedProbe(next);
    }, 250);
    return () => clearTimeout(timer);
  }, [probeKey]);

  const fallbackProbeInput: HrSelfStaffExpenseDuplicateCheck = debouncedProbe ?? {
    expenseOn: '2026-01-01',
    amount: '1',
  };
  const remoteDuplicateQuery = useQuery({
    ...orpc.hr.self.staffExpense.checkDuplicate.queryOptions({
      input: fallbackProbeInput,
    }),
    enabled: dataOverride === undefined && debouncedProbe !== null,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const formDuplicateCount = Math.max(
    localDuplicateCount,
    debouncedProbe !== null ? (remoteDuplicateQuery.data?.duplicateMatchCount ?? 0) : 0,
  );

  const handleReceiptChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || scanReceipt.isPending) return;
    setOcrClientError(null);
    scanReceipt.mutate({ file, sessionId: formSessionRef.current });
  };

  const formBusy = submitExpense.isPending || updateDraft.isPending || scanReceipt.isPending;
  const receiptRequiredMissing = effectivePolicy.requireReceipt && receipt === null;
  const canSaveForm = linked && dateValid && amountValid && !formBusy;
  const canSubmitForm = canSaveForm && !receiptRequiredMissing;

  const handleSubmitForm = (e: FormEvent) => {
    e.preventDefault();
    if (editingClaimId) {
      if (!canSaveForm) return;
      updateDraft.mutate();
    } else {
      if (!canSubmitForm) return;
      submitExpense.mutate(false);
    }
  };

  const formatSelfExpenseError = (err: unknown): string | null => {
    if (!err) return null;
    const code = extractErrorCode(err);
    if (code === 'HR_STAFF_EXPENSE_RECEIPT_REQUIRED') return t('errorReceiptRequired');
    if (code === 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN') return t('errorBranchForbidden');
    return errorMessage(err);
  };

  const formMutationError = editingClaimId ? updateDraft.error : submitExpense.error;
  const formattedFormError = formatSelfExpenseError(formMutationError);
  const formattedSubmitDraftError = formatSelfExpenseError(submitDraft.error);
  const formattedOcrClientError =
    ocrClientError?.kind === 'unsupported_file'
      ? t('ocrUnsupportedFile')
      : ocrClientError?.kind === 'file_too_large'
        ? t('ocrFileTooLarge')
        : ocrClientError?.kind === 'remote'
          ? errorMessage(ocrClientError.error)
          : null;

  return (
    <Card
      id="hr-self-staff-expenses-card"
      tabIndex={-1}
      className="p-6 outline-none"
      data-testid="hr-self-staff-expense-card"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {linked && (
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-self-staff-expense-totals">
            {t('totalsSummary', {
              draft: f.money(totals.draftTotal),
              submitted: f.money(totals.submittedTotal),
              approved: f.money(totals.approvedTotal),
            })}
          </p>
        )}
      </div>

      {listQuery.error && <ErrorText>{errorMessage(listQuery.error)}</ErrorText>}

      {linked && (
        <form onSubmit={handleSubmitForm} className="mb-6 space-y-4" data-testid="hr-self-staff-expense-form">
          {editingClaimId && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground"
              data-testid="hr-self-staff-expense-editing-banner"
            >
              <span>{t('editingDraftBanner')}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={resetForm}
                data-testid="hr-self-staff-expense-cancel-edit"
              >
                {t('cancelEditBtn')}
              </Button>
            </div>
          )}

          <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="hr-staff-receipt-ocr-panel">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-foreground">{t('ocrTitle')}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('ocrNoticeHelp')}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileRef}
                  id={receiptInputId}
                  type="file"
                  accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
                  className="sr-only"
                  tabIndex={-1}
                  aria-hidden="true"
                  disabled={scanReceipt.isPending || formBusy}
                  onChange={handleReceiptChange}
                  data-testid="hr-staff-receipt-ocr-input"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={scanReceipt.isPending || formBusy}
                  loading={scanReceipt.isPending}
                  onClick={() => fileRef.current?.click()}
                  data-testid="hr-staff-receipt-ocr-upload"
                >
                  {scanReceipt.isPending ? t('ocrScanning') : t('ocrUploadBtn')}
                </Button>
                {receipt && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setReceipt(null);
                      setOcrResult(null);
                      setOcrSuggested(false);
                    }}
                    data-testid="hr-staff-receipt-ocr-clear"
                  >
                    {t('ocrClearReceipt')}
                  </Button>
                )}
              </div>
            </div>
            {receipt && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span data-testid="hr-staff-receipt-attached-name">
                  {receipt.filename} ({Math.max(1, Math.ceil(receipt.sizeBytes / 1024))} KB)
                </span>
                {ocrResult?.draft && (
                  <Badge variant="proposal" data-testid="hr-staff-receipt-tainted-badge">
                    {t('ocrTaintedBadge')}
                  </Badge>
                )}
              </div>
            )}
            {ocrResult && (
              <p className="mt-1.5 text-xs text-muted-foreground" role="status" data-testid="hr-staff-receipt-ocr-status">
                {ocrResult.draft?.ai.ok
                  ? t('ocrAiUsedHelp')
                  : t('ocrDeterministicHelp')}
              </p>
            )}
            {receiptRequiredMissing && (
              <p className="mt-1.5 text-xs font-medium text-warning" role="status" data-testid="hr-staff-receipt-required-hint">
                {t('receiptRequiredHint')}
              </p>
            )}
            {formattedOcrClientError && <ErrorText>{formattedOcrClientError}</ErrorText>}
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className={`space-y-1 ${PHONE_SELECT_TARGET}`}>
              <Label htmlFor="staff-exp-category">{t('categoryLabel')}</Label>
              <NativeSelect
                id="staff-exp-category"
                value={category}
                onChange={(e) => setCategory(e.target.value as HrStaffExpenseCategoryValue)}
                data-testid="hr-self-staff-expense-category"
              >
                {HR_STAFF_EXPENSE_CATEGORY_VALUES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="staff-exp-date">{t('expenseOnLabel')}</Label>
              <DateInput
                id="staff-exp-date"
                value={expenseOn}
                onChange={setExpenseOn}
                required
                inputClassName={PHONE_TARGET}
                data-testid="hr-self-staff-expense-date"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="staff-exp-amount">{t('amountLabel', { currency: orgCurrency })}</Label>
              <Input
                id="staff-exp-amount"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value.replace(/[^0-9.,\s]/g, ''))}
                placeholder={orgCurrency === 'VND' ? '150000' : undefined}
                required
                className={PHONE_TARGET}
                data-testid="hr-self-staff-expense-amount"
              />
            </div>

            {workLocations.length > 0 && (
              <div className={`space-y-1 ${PHONE_SELECT_TARGET}`} data-testid="hr-self-staff-expense-branch-field">
                <Label htmlFor="staff-exp-branch">{t('branchLabel')}</Label>
                <NativeSelect
                  id="staff-exp-branch"
                  value={effectiveWorkLocationId}
                  onChange={(e) => {
                    setWorkLocationTouched(true);
                    setWorkLocationId(e.target.value);
                  }}
                  data-testid="hr-self-staff-expense-branch"
                >
                  <NativeSelectOption value="">{t('branchNoneOption')}</NativeSelectOption>
                  {workLocations.map((wl) => (
                    <NativeSelectOption key={wl.id} value={wl.id}>
                      {wl.code ? `${wl.name} (${wl.code})` : wl.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="staff-exp-vendor">{t('vendorLabel')}</Label>
              <Input
                id="staff-exp-vendor"
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
                placeholder={t('vendorPlaceholder')}
                maxLength={200}
                className={PHONE_TARGET}
                data-testid="hr-self-staff-expense-vendor"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="staff-exp-invoice">{t('invoiceLabel')}</Label>
              <Input
                id="staff-exp-invoice"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder={t('invoicePlaceholder')}
                maxLength={100}
                className={PHONE_TARGET}
                data-testid="hr-self-staff-expense-invoice"
              />
            </div>

            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor="staff-exp-desc">{t('descriptionLabel')}</Label>
              <Input
                id="staff-exp-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('descriptionPlaceholder')}
                maxLength={1000}
                className={PHONE_TARGET}
                data-testid="hr-self-staff-expense-desc"
              />
            </div>

            <div className="sm:col-span-2 lg:col-span-3">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                <Checkbox
                  checked={hasVatInvoice}
                  onCheckedChange={(checked) => setHasVatInvoice(Boolean(checked))}
                  data-testid="hr-self-staff-expense-vat"
                />
                <span>{t('hasVatInvoiceLabel')}</span>
              </label>
              {missingVatHint && (
                <p
                  role="status"
                  className="mt-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                  data-testid="hr-self-staff-expense-vat-hint"
                >
                  {t('missingVatThresholdHint', {
                    threshold: f.money(effectivePolicy.vatInvoiceThresholdVnd),
                  })}
                </p>
              )}
            </div>
          </div>

          {formDuplicateCount > 0 && (
            <p
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
              data-testid="hr-self-staff-expense-form-duplicate-warning"
            >
              {t('duplicateFormWarningHelp', { count: formDuplicateCount })}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {editingClaimId ? (
              <>
                <Button
                  type="submit"
                  loading={updateDraft.isPending}
                  disabled={!canSaveForm}
                  className={PHONE_TARGET}
                  data-testid="hr-self-staff-expense-update-draft"
                >
                  {t('saveDraftChangesBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={formBusy}
                  className={PHONE_TARGET}
                  onClick={resetForm}
                  data-testid="hr-self-staff-expense-discard-edit"
                >
                  {t('cancelEditBtn')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="submit"
                  loading={submitExpense.isPending && submitExpense.variables === false}
                  disabled={!canSubmitForm}
                  className={PHONE_TARGET}
                  data-testid="hr-self-staff-expense-submit"
                >
                  {t('submitBtn')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  loading={submitExpense.isPending && submitExpense.variables === true}
                  disabled={!canSaveForm}
                  className={PHONE_TARGET}
                  onClick={(e) => {
                    if (e.currentTarget.form && !e.currentTarget.form.reportValidity()) return;
                    submitExpense.mutate(true);
                  }}
                  data-testid="hr-self-staff-expense-save-draft"
                >
                  {t('saveDraftBtn')}
                </Button>
              </>
            )}
          </div>

          {selfApprovedNotice && (
            <p role="status" className="text-xs text-muted-foreground" data-testid="hr-self-staff-expense-self-approved">
              {t('selfApprovedNotice')}
            </p>
          )}
          {submitDuplicateCount !== null && (
            <p
              role="status"
              className="rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
              data-testid="hr-self-staff-expense-submit-duplicate-notice"
            >
              {t('duplicateSubmitNoticeHelp', { count: submitDuplicateCount })}
            </p>
          )}
          {formattedFormError && <ErrorText>{formattedFormError}</ErrorText>}
        </form>
      )}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t('myExpensesTitle')}</h3>
          <div className={`flex items-center gap-2 ${PHONE_SELECT_TARGET}`}>
            <Label htmlFor="self-staff-exp-status-filter" className="text-xs text-muted-foreground">
              {tFilter('statusFilterLabel')}
            </Label>
            <NativeSelect
              id="self-staff-exp-status-filter"
              value={listStatusFilter}
              onChange={(e) => setListStatusFilter(e.target.value)}
              data-testid="hr-self-staff-expense-status-filter"
            >
              <NativeSelectOption value="">{tFilter('allStatuses')}</NativeSelectOption>
              {HR_STAFF_EXPENSE_STATUS_VALUES.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {t(`statuses.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        {items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('myExpensesEmpty')}</p>
        ) : (
          <div className="space-y-2">
            {items.map((item) => (
              <div
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-3 text-sm"
                data-testid="hr-self-staff-expense-item"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium">
                    <span>
                      {t(`categories.${item.category}`)} | {item.expenseOn} |{' '}
                      <span className="tabular-nums">{f.money(item.amount)}</span>
                    </span>
                    {item.workLocationName && (
                      <Badge variant="outline" data-testid="hr-self-staff-expense-item-branch">
                        {item.workLocationName}
                      </Badge>
                    )}
                    {item.hasVatInvoice && (
                      <Badge variant="outline" data-testid="hr-self-staff-expense-item-vat">
                        {t('vatBadge')}
                      </Badge>
                    )}
                  </div>
                  {(item.vendorName || item.invoiceNumber || item.description) && (
                    <p className="text-xs text-muted-foreground">
                      {[
                        item.vendorName,
                        item.invoiceNumber ? `#${item.invoiceNumber}` : null,
                        item.description,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  )}
                  {item.receipt && (
                    <p className="text-xs text-muted-foreground">
                      {t('receiptMetaLabel', {
                        filename: item.receipt.filename,
                        sizeKb: String(Math.max(1, Math.ceil(item.receipt.sizeBytes / 1024))),
                      })}
                    </p>
                  )}
                  {item.decisionNote && (
                    <p className="text-xs text-muted-foreground">
                      {t('decisionNotePrefix', { note: item.decisionNote })}
                    </p>
                  )}
                  {item.settlementMode === 'payroll_reimbursement' && item.settlementMonth && (
                    <p className="text-xs text-muted-foreground" data-testid="hr-self-staff-expense-settlement-payroll">
                      {t('settlementPayroll', { month: item.settlementMonth })}
                    </p>
                  )}
                  {item.settlementMode === 'finance_voucher' && (
                    <p className="text-xs text-muted-foreground" data-testid="hr-self-staff-expense-settlement-voucher">
                      {t('settlementVoucher')}
                    </p>
                  )}
                  {item.duplicateWarning && (
                    <p
                      role="status"
                      className="mt-1 rounded-md border border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                      data-testid="hr-self-staff-expense-duplicate-warning"
                    >
                      {selfDuplicateWarningText(t, item)}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {item.missingVatInvoiceWarning && (
                    <Badge variant="warning" data-testid="hr-self-staff-expense-missing-vat-badge">
                      {t('missingVatBadge')}
                    </Badge>
                  )}
                  {item.duplicateWarning && (
                    <Badge variant="warning" data-testid="hr-self-staff-expense-duplicate-badge">
                      {t('duplicateBadge')}
                    </Badge>
                  )}
                  {item.settlementMode === 'payroll_reimbursement' && item.settlementMonth && (
                    <Badge variant="secondary" data-testid="hr-self-staff-expense-settled-badge">
                      {t('settledPayrollBadge', { month: item.settlementMonth })}
                    </Badge>
                  )}
                  {item.settlementMode === 'finance_voucher' && (
                    <Badge variant="secondary" data-testid="hr-self-staff-expense-settled-badge">
                      {t('settledVoucherBadge')}
                    </Badge>
                  )}
                  <Badge variant={EXPENSE_STATUS_BADGE[item.status]}>{t(`statuses.${item.status}`)}</Badge>
                  {item.canEditDraft && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={formBusy || submitDraft.isPending || cancelExpense.isPending}
                      aria-label={t('editDraftAria', { date: item.expenseOn })}
                      className={PHONE_TARGET}
                      onClick={() => startEditDraft(item)}
                      data-testid="hr-self-staff-expense-edit-draft"
                    >
                      {t('editDraftBtn')}
                    </Button>
                  )}
                  {item.canSubmitDraft && (
                    <Button
                      type="button"
                      size="sm"
                      loading={submitDraft.isPending && submitDraft.variables === item.id}
                      disabled={
                        formBusy ||
                        editingClaimId === item.id ||
                        submitDraft.isPending ||
                        cancelExpense.isPending
                      }
                      aria-label={t('submitDraftAria', { date: item.expenseOn })}
                      className={PHONE_TARGET}
                      onClick={() => submitDraft.mutate(item.id)}
                      data-testid="hr-self-staff-expense-submit-draft"
                    >
                      {t('submitDraftBtn')}
                    </Button>
                  )}
                  {item.canCancel && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={cancelExpense.isPending && cancelExpense.variables === item.id}
                      disabled={formBusy || submitDraft.isPending || cancelExpense.isPending}
                      aria-label={t('cancelAria', { date: item.expenseOn })}
                      className={PHONE_TARGET}
                      onClick={() => cancelExpense.mutate(item.id)}
                      data-testid="hr-self-staff-expense-cancel"
                    >
                      {t('cancelBtn')}
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {formattedSubmitDraftError && <ErrorText>{formattedSubmitDraftError}</ErrorText>}
        {cancelExpense.error && <ErrorText>{errorMessage(cancelExpense.error)}</ErrorText>}
      </div>
    </Card>
  );
}
