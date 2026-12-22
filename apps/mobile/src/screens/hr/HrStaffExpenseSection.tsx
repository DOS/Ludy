// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39B Staff Daily Expenses & Petty-Cash Reimbursement self-service view:
// 6 VN SME category chips, memory-only 5 MiB Ly OCR autofill (zeroed buffers, 100% manual fallback),
// live duplicate check, auto-hidden branch picker when single-location, draft/submit/edit/cancel,
// status tracker, and 5-trigger cache purge (issue #10653).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  deviceReceiptBlobPort,
  deviceReceiptMedia,
  type ReceiptBlobPort,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import { formatFileSize } from '../capture/validation.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY, formatHrMoney, resolveHrCurrency } from './currency.ts';
import { vietnamTodayDate, type HrSelfProfile } from './model.ts';
import {
  cancelHrSelfStaffExpense,
  checkHrStaffExpenseDuplicate,
  loadHrSelfStaffExpenses,
  pickReceiptForStaffExpense,
  runHrStaffExpenseOcrAutofill,
  submitHrSelfStaffExpense,
  submitHrSelfStaffExpenseDraft,
  updateHrSelfStaffExpenseDraft,
} from './staff-expense-actions.ts';
import {
  buildSelfStaffExpenseDuplicateTupleKey,
  canOwnerSettleStaffExpense,
  HR_STAFF_EXPENSE_CATEGORIES,
  HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND,
  HR_STAFF_EXPENSE_DESCRIPTION_MAX,
  HR_STAFF_EXPENSE_INVOICE_MAX,
  HR_STAFF_EXPENSE_STATUSES,
  HR_STAFF_EXPENSE_VENDOR_MAX,
  hrSelfStaffExpensesQueryKey,
  hrSelfStaffExpensesScopeKey,
  isMissingVatInvoiceRisk,
  purgeStaffExpenseQueriesForTrigger,
  resolveEffectivePolicyForClaim,
  shouldShowBranchPicker,
  staffExpenseCategoryMessageKey,
  staffExpenseDuplicateReasonMessageKey,
  staffExpenseFailureMessageKey,
  staffExpenseOcrAiReasonMessageKey,
  staffExpenseSettlementModeMessageKey,
  staffExpenseStatusBadgeTone,
  staffExpenseStatusMessageKey,
  wipeReceiptBytesBuffer,
  type HrSelfStaffExpenseDuplicateCheckResult,
  type HrSelfStaffExpenseListResult,
  type HrStaffExpenseCategory,
  type HrStaffExpenseOcrAutofillResult,
  type HrStaffExpenseReceiptMeta,
  type HrStaffExpenseStatus,
  type HrStaffExpenseView,
  type StaffExpenseFailureReason,
} from './staff-expense-model.ts';
import { formatCanonicalAmountForInput } from './trips-advance-model.ts';

export interface HrStaffExpenseSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role?: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  employeeStatus: HrSelfProfile['status'] | null;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
  onNeedsMfaStepUp?: () => void;
  mediaPort?: ReceiptMediaPort;
  blobPort?: ReceiptBlobPort;
}

type StatusFilter = 'all' | HrStaffExpenseStatus;
type QueryError = Error & { reason?: StaffExpenseFailureReason };

export function HrStaffExpenseSection(props: HrStaffExpenseSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role = 'member',
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    employeeStatus,
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onScopeRevoked,
    onNeedsMfaStepUp,
    mediaPort = deviceReceiptMedia,
    blobPort = deviceReceiptBlobPort,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const initialToday = vietnamTodayDate();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  // Form & draft edit state
  const [editingClaimId, setEditingClaimId] = useState<string | null>(null);
  const [category, setCategory] = useState<HrStaffExpenseCategory>('transport_grab');
  const [workLocationId, setWorkLocationId] = useState<string>('');
  const [branchTouched, setBranchTouched] = useState(false);
  const [expenseOn, setExpenseOn] = useState(initialToday);
  const [amount, setAmount] = useState('');
  const [vendorName, setVendorName] = useState('');
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [hasVatInvoice, setHasVatInvoice] = useState(false);
  const [description, setDescription] = useState('');

  // Sandboxed memory-only Ly OCR state (bytes live only inside activeBytesRef and are zeroed immediately)
  const [receiptMeta, setReceiptMeta] = useState<HrStaffExpenseReceiptMeta | null>(null);
  const [ocrResult, setOcrResult] = useState<HrStaffExpenseOcrAutofillResult | null>(null);
  const [ocrSuggested, setOcrSuggested] = useState(false);
  const [ocrScanning, setOcrScanning] = useState(false);
  const [ocrFeedback, setOcrFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    message: string;
  } | null>(null);

  // Live duplicate check state
  const [dupChecking, setDupChecking] = useState(false);
  const [dupCheckState, setDupCheckState] = useState<{
    tupleKey: string;
    result: HrSelfStaffExpenseDuplicateCheckResult;
  } | null>(null);
  const [dupAcknowledged, setDupAcknowledged] = useState(false);

  // Submission & row action state
  const [busyMode, setBusyMode] = useState<'submit' | 'draft' | 'update' | null>(null);
  const [rowBusyKey, setRowBusyKey] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);
  const [knownMeta, setKnownMeta] = useState<{
    homeLocationId: string | null;
    workLocations: HrSelfStaffExpenseListResult['workLocations'];
    policies: HrSelfStaffExpenseListResult['policies'];
  } | null>(null);

  const mountedRef = useRef(true);
  const activeBytesRef = useRef<Uint8Array | null>(null);
  const editingClaimIdRef = useRef<string | null>(editingClaimId);
  editingClaimIdRef.current = editingClaimId;
  const ocrEpochRef = useRef(0);
  const mediaPortRef = useRef(mediaPort);
  mediaPortRef.current = mediaPort;
  const blobPortRef = useRef(blobPort);
  blobPortRef.current = blobPort;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const prevActiveRef = useRef(isActive);
  const lastRefreshSignalRef = useRef(refreshSignal);

  const isTenantScopeCurrent = useCallback((): boolean => {
    if (isReadOnlyRef.current) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }, [serverUrl, orgSlug, userId]);

  const wipeActiveReceiptBytes = useCallback(() => {
    wipeReceiptBytesBuffer(activeBytesRef.current);
    activeBytesRef.current = null;
  }, []);

  const clearTransientUiState = useCallback(
    (options?: { resetLocks?: boolean; keepSavedDraftReceipt?: boolean }) => {
      const resetLocks = options?.resetLocks ?? false;
      const keepSavedDraftReceipt = options?.keepSavedDraftReceipt ?? false;
      ocrEpochRef.current += 1;
      wipeActiveReceiptBytes();
      if (!keepSavedDraftReceipt) {
        setReceiptMeta(null);
        setOcrSuggested(false);
      }
      setOcrResult(null);
      setOcrFeedback(null);
      setDupCheckState(null);
      setDupAcknowledged(false);
      if (resetLocks) {
        setOcrScanning(false);
        setDupChecking(false);
        setBusyMode(null);
        setRowBusyKey(null);
      }
    },
    [wipeActiveReceiptBytes],
  );

  const resetFullForm = useCallback(
    (defaultLocationId = '', resetLocks = false) => {
      const freshToday = vietnamTodayDate();
      setEditingClaimId(null);
      setCategory('transport_grab');
      setWorkLocationId(defaultLocationId);
      setBranchTouched(false);
      setExpenseOn(freshToday);
      setAmount('');
      setVendorName('');
      setInvoiceNumber('');
      setHasVatInvoice(false);
      setDescription('');
      clearTransientUiState({ resetLocks });
    },
    [clearTransientUiState],
  );

  // Trigger 1 (unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeStaffExpenseQueriesForTrigger(qc, 'tab-leave', {
        includeApproval: false,
        receiptBytes: activeBytesRef.current,
      });
      activeBytesRef.current = null;
    };
  }, [qc]);

  // Trigger 1 (tab/sub-tab leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeStaffExpenseQueriesForTrigger(qc, 'tab-leave', {
        includeApproval: false,
        receiptBytes: activeBytesRef.current,
      });
      activeBytesRef.current = null;
      clearTransientUiState({ keepSavedDraftReceipt: editingClaimIdRef.current !== null });
      setFormError(null);
      setFormSuccess(null);
    }
    prevActiveRef.current = isActive;
  }, [isActive, qc, clearTransientUiState]);

  // Trigger 2 (AppState inactive/background)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        purgeStaffExpenseQueriesForTrigger(qc, 'app-background', {
          includeApproval: false,
          receiptBytes: activeBytesRef.current,
        });
        activeBytesRef.current = null;
        if (mountedRef.current) {
          clearTransientUiState({ keepSavedDraftReceipt: editingClaimIdRef.current !== null });
        }
      }
    });
    return () => subscription.remove();
  }, [qc, clearTransientUiState]);

  // Trigger 3 (org/user switch)
  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      purgeStaffExpenseQueriesForTrigger(qc, 'org-switch', {
        includeApproval: false,
        receiptBytes: activeBytesRef.current,
      });
      activeBytesRef.current = null;
      setStatusFilter('all');
      setKnownMeta(null);
      setFormError(null);
      setFormSuccess(null);
      resetFullForm('', true);
    }
  }, [currentScope, qc, resetFullForm]);

  // Trigger 4 (session lock/revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeStaffExpenseQueriesForTrigger(qc, 'session-revoked', {
          includeApproval: false,
          receiptBytes: activeBytesRef.current,
        });
        activeBytesRef.current = null;
        if (mountedRef.current) {
          setKnownMeta(null);
          resetFullForm('', true);
        }
      }
    });
  }, [qc, isTenantScopeCurrent, resetFullForm]);

  const employeeEnded = employeeStatus === 'ended';

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  // Trigger 5 (not-linked / auth / module-disabled / forbidden revocation)
  const handleFailure = useCallback(
    (
      outcome: { ok: false; reason: StaffExpenseFailureReason },
      onMessage?: (msg: string) => void,
    ) => {
      if (outcome.reason === 'kernel-step-up') {
        onNeedsMfaStepUp?.();
      }
      if (
        outcome.reason === 'module-disabled' ||
        outcome.reason === 'auth' ||
        outcome.reason === 'not-linked' ||
        outcome.reason === 'forbidden'
      ) {
        purgeStaffExpenseQueriesForTrigger(
          qc,
          outcome.reason === 'not-linked' ? 'not-linked' : 'session-revoked',
          {
            includeApproval: false,
            receiptBytes: activeBytesRef.current,
          },
        );
        activeBytesRef.current = null;
        setKnownMeta(null);
        clearTransientUiState();
        onScopeRevoked?.(outcome.reason);
        return;
      }
      onMessage?.(t(staffExpenseFailureMessageKey(outcome.reason)));
    },
    [qc, clearTransientUiState, onNeedsMfaStepUp, onScopeRevoked],
  );

  const listQuery = useQuery<HrSelfStaffExpenseListResult, QueryError>({
    queryKey: hrSelfStaffExpensesQueryKey(
      serverUrl,
      orgSlug,
      userId,
      statusFilter === 'all' ? '' : statusFilter,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfStaffExpenses(actionDeps, {
        status: statusFilter === 'all' ? undefined : statusFilter,
        limit: 100,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleFailure(outcome);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      if (outcome.value.employeeId === null) {
        handleFailure({ ok: false, reason: 'not-linked' });
        throw Object.assign(new Error('not-linked'), { reason: 'not-linked' });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const { refetch: refetchList } = listQuery;

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (isActive && !isReadOnly) {
        setFormError(null);
        setFormSuccess(null);
        void refetchList();
      }
    }
  }, [refreshSignal, isActive, isReadOnly, refetchList]);

  const data = listQuery.data ?? null;

  useEffect(() => {
    if (!data) return;
    setKnownMeta({
      homeLocationId: data.homeLocationId,
      workLocations: data.workLocations,
      policies: data.policies,
    });
  }, [data]);

  const effectiveMeta = data ?? knownMeta;
  const workLocations = effectiveMeta?.workLocations ?? [];
  const showBranchPicker = shouldShowBranchPicker(workLocations);
  const canPickAnyBranch = canOwnerSettleStaffExpense(role);
  const showBranchSelector = showBranchPicker && canPickAnyBranch;
  const defaultBranchId = effectiveMeta?.homeLocationId ?? '';

  // Owners/admins can pick any active branch or org-wide; non-admin members are scoped by the
  // kernel to their active home work location so we resolve policy against defaultBranchId and
  // omit workLocationId on submit/update to avoid 403 HR_STAFF_EXPENSE_BRANCH_FORBIDDEN.
  const effectiveWorkLocationId = useMemo(() => {
    if (!showBranchPicker) return '';
    if (!canPickAnyBranch) {
      return defaultBranchId && workLocations.some((loc) => loc.id === defaultBranchId)
        ? defaultBranchId
        : '';
    }
    if (branchTouched) {
      if (workLocationId === '') return '';
      return workLocations.some((loc) => loc.id === workLocationId) ? workLocationId : '';
    }
    if (defaultBranchId && workLocations.some((loc) => loc.id === defaultBranchId)) {
      return defaultBranchId;
    }
    return '';
  }, [showBranchPicker, canPickAnyBranch, branchTouched, workLocationId, workLocations, defaultBranchId]);

  const homeBranchName = useMemo(() => {
    if (!effectiveWorkLocationId) return null;
    return workLocations.find((loc) => loc.id === effectiveWorkLocationId)?.name ?? null;
  }, [effectiveWorkLocationId, workLocations]);

  const effectivePolicy = useMemo(
    () =>
      resolveEffectivePolicyForClaim(
        effectiveMeta?.policies,
        category,
        effectiveWorkLocationId || null,
      ),
    [effectiveMeta?.policies, category, effectiveWorkLocationId],
  );

  const vatThresholdVnd =
    effectivePolicy?.vatInvoiceThresholdVnd ?? HR_STAFF_EXPENSE_DEFAULT_VAT_THRESHOLD_VND;
  const missingVatRisk = useMemo(
    () =>
      isMissingVatInvoiceRisk({
        amount,
        hasVatInvoice,
        vatThresholdVnd,
        locale,
      }),
    [amount, hasVatInvoice, vatThresholdVnd, locale],
  );

  const currentDupTupleKey = useMemo(
    () =>
      buildSelfStaffExpenseDuplicateTupleKey({
        expenseOn,
        amount,
        vendorName,
        invoiceNumber,
        receiptSha256: receiptMeta?.sha256 ?? null,
        excludeClaimId: editingClaimId,
        locale,
      }),
    [expenseOn, amount, vendorName, invoiceNumber, receiptMeta, editingClaimId, locale],
  );

  const activeDupCheck =
    dupCheckState && dupCheckState.tupleKey === currentDupTupleKey ? dupCheckState.result : null;

  useEffect(() => {
    setDupAcknowledged(false);
  }, [currentDupTupleKey]);

  const visibleItems = data?.items ?? [];

  async function handleScanReceipt(source: 'camera' | 'library') {
    if (ocrScanning || busyMode !== null || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    const callEpoch = ocrEpochRef.current;
    setOcrScanning(true);
    setOcrFeedback(null);
    setFormError(null);
    try {
      const picked = await pickReceiptForStaffExpense(mediaPortRef.current, source);
      if (!mountedRef.current || scopeRef.current !== callScope || ocrEpochRef.current !== callEpoch) {
        return;
      }
      if (picked.status === 'unavailable') {
        setOcrFeedback({ tone: 'warn', message: t('hr.staffExpenses.ocr.mediaUnavailable') });
        return;
      }
      if (picked.status === 'permission-denied') {
        setOcrFeedback({ tone: 'warn', message: t('hr.staffExpenses.ocr.mediaPermissionDenied') });
        return;
      }
      if (picked.status === 'cancelled') {
        setOcrFeedback({ tone: 'info', message: t('hr.staffExpenses.ocr.mediaCancelled') });
        return;
      }
      if (picked.status === 'error') {
        setOcrFeedback({ tone: 'danger', message: t('hr.staffExpenses.ocr.mediaError') });
        return;
      }

      const outcome = await runHrStaffExpenseOcrAutofill(actionDeps, {
        asset: picked.asset,
        blobPort: blobPortRef.current,
        onBytesAcquired: (acquired) => {
          if (activeBytesRef.current && activeBytesRef.current !== acquired) {
            wipeReceiptBytesBuffer(activeBytesRef.current);
          }
          activeBytesRef.current = acquired;
        },
      });
      if (!mountedRef.current || scopeRef.current !== callScope || ocrEpochRef.current !== callEpoch) {
        return;
      }
      if (!outcome.ok) {
        handleFailure(outcome, (msg) => setOcrFeedback({ tone: 'danger', message: msg }));
        return;
      }

      const res = outcome.value;
      setReceiptMeta(res.receiptMeta);
      setOcrResult(res);
      setDupCheckState(null);
      setDupAcknowledged(false);

      if (res.draft && (res.draft.detectedFieldCount > 0 || res.draft.textDetected)) {
        setOcrSuggested(true);
        setCategory(res.draft.category);
        if (res.draft.vendorName) setVendorName(res.draft.vendorName);
        if (res.draft.invoiceNumber) setInvoiceNumber(res.draft.invoiceNumber);
        if (res.draft.expenseOn) setExpenseOn(res.draft.expenseOn);
        if (res.draft.amount) {
          setAmount(formatCanonicalAmountForInput(res.draft.amount, locale));
        }
        if (res.draft.description) setDescription(res.draft.description);
      } else {
        setOcrSuggested(false);
      }
    } finally {
      wipeActiveReceiptBytes();
      if (mountedRef.current && scopeRef.current === callScope) {
        setOcrScanning(false);
      }
    }
  }

  function handleClearAttachment() {
    ocrEpochRef.current += 1;
    wipeActiveReceiptBytes();
    setReceiptMeta(null);
    setOcrResult(null);
    setOcrSuggested(false);
    setOcrFeedback(null);
    setDupCheckState(null);
    setDupAcknowledged(false);
  }

  async function handleCheckDuplicate(): Promise<HrSelfStaffExpenseDuplicateCheckResult | null> {
    if (dupChecking || isReadOnly) return null;
    const callScope = scopeRef.current;
    const tupleKey = currentDupTupleKey;
    setDupChecking(true);
    setFormError(null);
    try {
      const outcome = await checkHrStaffExpenseDuplicate(actionDeps, {
        expenseOn,
        amount,
        vendorName,
        invoiceNumber,
        receiptSha256: receiptMeta?.sha256 ?? null,
        excludeClaimId: editingClaimId,
        locale,
      });
      if (!mountedRef.current || scopeRef.current !== callScope) return null;
      if (!outcome.ok) {
        handleFailure(outcome, setFormError);
        return null;
      }
      setDupCheckState({ tupleKey, result: outcome.value });
      return outcome.value;
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setDupChecking(false);
      }
    }
  }

  async function handleSaveOrSubmit(mode: 'submit' | 'draft') {
    if (busyMode !== null || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    const isUpdatingDraft = editingClaimId !== null;
    setBusyMode(isUpdatingDraft ? 'update' : mode);
    setFormError(null);
    setFormSuccess(null);
    try {
      // Pre-submit live duplicate check before submitting a live claim
      if (!isUpdatingDraft && mode === 'submit') {
        let dup = activeDupCheck;
        if (!dup) {
          const checked = await checkHrStaffExpenseDuplicate(actionDeps, {
            expenseOn,
            amount,
            vendorName,
            invoiceNumber,
            receiptSha256: receiptMeta?.sha256 ?? null,
            locale,
          });
          if (!mountedRef.current || scopeRef.current !== callScope) return;
          if (!checked.ok) {
            handleFailure(checked, setFormError);
            return;
          }
          dup = checked.value;
          setDupCheckState({ tupleKey: currentDupTupleKey, result: dup });
          if (dup.duplicateWarning && !dupAcknowledged) {
            return;
          }
        } else if (dup.duplicateWarning && !dupAcknowledged) {
          return;
        }
      }

      if (isUpdatingDraft && editingClaimId) {
        const outcome = await updateHrSelfStaffExpenseDraft(
          actionDeps,
          {
            claimId: editingClaimId,
            category,
            expenseOn,
            amount,
            workLocationId: showBranchSelector ? effectiveWorkLocationId || null : undefined,
            vendorName: vendorName.trim() || null,
            invoiceNumber: invoiceNumber.trim() || null,
            hasVatInvoice,
            description: description.trim() || null,
            receipt: receiptMeta,
            ocrSuggested,
          },
          locale,
        );
        if (!mountedRef.current || scopeRef.current !== callScope) return;
        if (!outcome.ok) {
          handleFailure(outcome, setFormError);
          return;
        }
        resetFullForm(defaultBranchId);
        setFormSuccess(t('hr.staffExpenses.form.draftUpdatedSuccess'));
        await qc.invalidateQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
        return;
      }

      const outcome = await submitHrSelfStaffExpense(
        actionDeps,
        {
          category,
          expenseOn,
          amount,
          workLocationId: showBranchSelector ? effectiveWorkLocationId || null : undefined,
          vendorName,
          invoiceNumber,
          hasVatInvoice,
          description,
          receipt: receiptMeta,
          ocrSuggested,
          saveAsDraft: mode === 'draft',
        },
        locale,
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleFailure(outcome, setFormError);
        return;
      }
      resetFullForm(defaultBranchId);
      setFormSuccess(
        mode === 'draft'
          ? t('hr.staffExpenses.form.draftSavedSuccess')
          : outcome.value.selfApproved
            ? t('hr.staffExpenses.form.selfApprovedSuccess')
            : t('hr.staffExpenses.form.submittedSuccess'),
      );
      await qc.invalidateQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
    } finally {
      wipeActiveReceiptBytes();
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyMode(null);
      }
    }
  }

  function handleStartEditDraft(item: HrStaffExpenseView) {
    if (ocrScanning || busyMode !== null || rowBusyKey !== null || !item.canEditDraft) return;
    ocrEpochRef.current += 1;
    wipeActiveReceiptBytes();
    setEditingClaimId(item.id);
    setCategory(item.category);
    setWorkLocationId(item.workLocationId ?? '');
    setBranchTouched(true);
    setExpenseOn(item.expenseOn);
    setAmount(formatCanonicalAmountForInput(item.amount, locale));
    setVendorName(item.vendorName ?? '');
    setInvoiceNumber(item.invoiceNumber ?? '');
    setHasVatInvoice(item.hasVatInvoice);
    setDescription(item.description ?? '');
    setReceiptMeta(item.receipt);
    setOcrResult(null);
    setOcrSuggested(item.ocrSuggested);
    setOcrFeedback(null);
    setDupCheckState(null);
    setDupAcknowledged(false);
    setFormError(null);
    setFormSuccess(null);
  }

  async function handleSubmitDraftRow(claimId: string) {
    if (rowBusyKey !== null || busyMode !== null || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    setRowBusyKey(`submit:${claimId}`);
    setFormError(null);
    setFormSuccess(null);
    try {
      const outcome = await submitHrSelfStaffExpenseDraft(actionDeps, claimId);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleFailure(outcome, setFormError);
        return;
      }
      if (editingClaimId === claimId) {
        resetFullForm(defaultBranchId);
      }
      setFormSuccess(
        outcome.value.selfApproved
          ? t('hr.staffExpenses.form.selfApprovedSuccess')
          : t('hr.staffExpenses.list.draftSubmittedSuccess'),
      );
      await qc.invalidateQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setRowBusyKey(null);
      }
    }
  }

  async function handleCancelRow(claimId: string) {
    if (rowBusyKey !== null || busyMode !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setRowBusyKey(`cancel:${claimId}`);
    setFormError(null);
    setFormSuccess(null);
    try {
      const outcome = await cancelHrSelfStaffExpense(actionDeps, claimId);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleFailure(outcome, setFormError);
        return;
      }
      if (editingClaimId === claimId) {
        resetFullForm(defaultBranchId);
      }
      setFormSuccess(t('hr.staffExpenses.list.cancelledSuccess'));
      await qc.invalidateQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setRowBusyKey(null);
      }
    }
  }

  const formLocked = busyMode !== null || isReadOnly || employeeEnded;
  const ocrAiReasonKey = ocrResult?.draft ? staffExpenseOcrAiReasonMessageKey(ocrResult.draft.ai.reason) : null;

  return (
    <View style={{ gap: 12 }}>
      <View style={{ gap: 4 }}>
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.staffExpenses.heading')}
        </Text>
        <Body tone="muted">{t('hr.staffExpenses.subtitle')}</Body>
      </View>

      {data ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.staffExpenses.totals.heading')}
          </Text>
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 130, gap: 2 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.staffExpenses.totals.submitted')}
              </Text>
              <Text style={[styles.cardTitle, { color: palette.warning }]}>
                {formatHrMoney(data.totals.submittedTotal, currency, locale)}
              </Text>
            </View>
            <View style={{ flex: 1, minWidth: 130, gap: 2 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.staffExpenses.totals.approved')}
              </Text>
              <Text style={[styles.cardTitle, { color: palette.success }]}>
                {formatHrMoney(data.totals.approvedTotal, currency, locale)}
              </Text>
            </View>
            <View style={{ flex: 1, minWidth: 130, gap: 2 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.staffExpenses.totals.draft')}
              </Text>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {formatHrMoney(data.totals.draftTotal, currency, locale)}
              </Text>
            </View>
            <View style={{ flex: 1, minWidth: 130, gap: 2 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.staffExpenses.totals.rejected')}
              </Text>
              <Text style={[styles.cardTitle, { color: palette.danger }]}>
                {formatHrMoney(data.totals.rejectedTotal, currency, locale)}
              </Text>
            </View>
          </View>
        </View>
      ) : null}

      {/* Sandboxed Memory-Only 5 MiB Ly OCR Card */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.staffExpenses.ocr.heading')}
        </Text>
        <Body tone="muted">{t('hr.staffExpenses.ocr.privacyHint')}</Body>

        <View style={styles.actionsRow}>
          <View style={{ flex: 1, minWidth: 140 }}>
            <SecondaryButton
              label={
                ocrScanning
                  ? t('hr.staffExpenses.ocr.scanningBtn')
                  : t('hr.staffExpenses.ocr.captureCameraBtn')
              }
              busy={ocrScanning}
              disabled={formLocked || ocrScanning}
              onPress={() => void handleScanReceipt('camera')}
            />
          </View>
          <View style={{ flex: 1, minWidth: 140 }}>
            <SecondaryButton
              label={
                ocrScanning
                  ? t('hr.staffExpenses.ocr.scanningBtn')
                  : t('hr.staffExpenses.ocr.pickLibraryBtn')
              }
              busy={ocrScanning}
              disabled={formLocked || ocrScanning}
              onPress={() => void handleScanReceipt('library')}
            />
          </View>
        </View>

        {ocrFeedback ? (
          <Banner tone={ocrFeedback.tone}>
            <Body
              tone={
                ocrFeedback.tone === 'danger'
                  ? 'danger'
                  : ocrFeedback.tone === 'warn'
                    ? 'warning'
                    : 'normal'
              }
            >
              {ocrFeedback.message}
            </Body>
          </Banner>
        ) : null}

        {receiptMeta ? (
          <Banner tone="info">
            {ocrResult?.draft ? (
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.staffExpenses.ocr.bannerTitle')}
              </Text>
            ) : null}
            {ocrResult?.draft ? (
              <Body tone="muted">{t('hr.staffExpenses.ocr.bannerBody')}</Body>
            ) : null}
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('hr.staffExpenses.ocr.detectedMeta', {
                filename: receiptMeta.filename,
                size: formatFileSize(receiptMeta.sizeBytes),
                fields: String(ocrResult?.draft?.detectedFieldCount ?? 0),
              })}
            </Text>
            {ocrResult?.reason === 'no_embedded_text' ? (
              <Body tone="muted">{t('hr.staffExpenses.ocr.noTextHint')}</Body>
            ) : ocrResult?.reason === 'ocr_unavailable' ? (
              <Body tone="warning">{t('hr.staffExpenses.ocr.unavailableHint')}</Body>
            ) : null}
            {ocrAiReasonKey ? <Body tone="muted">{t(ocrAiReasonKey)}</Body> : null}
            <SecondaryButton
              label={t('hr.staffExpenses.ocr.clearAttachmentBtn')}
              disabled={formLocked || ocrScanning}
              onPress={handleClearAttachment}
            />
          </Banner>
        ) : null}
      </View>

      {/* Staff Daily Expense Submit / Draft Edit Form */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {editingClaimId
            ? t('hr.staffExpenses.form.editHeading')
            : t('hr.staffExpenses.form.heading')}
        </Text>

        {editingClaimId ? (
          <Banner tone="info">
            <Body>{t('hr.staffExpenses.form.editingBanner')}</Body>
            <SecondaryButton
              label={t('hr.staffExpenses.form.cancelEditBtn')}
              disabled={busyMode !== null}
              onPress={() => resetFullForm(defaultBranchId)}
            />
          </Banner>
        ) : null}

        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.categoryLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {HR_STAFF_EXPENSE_CATEGORIES.map((cat) => (
              <ChoiceChip
                key={cat}
                label={t(staffExpenseCategoryMessageKey(cat))}
                selected={category === cat}
                disabled={formLocked}
                onPress={() => setCategory(cat)}
              />
            ))}
          </View>
        </View>

        {showBranchSelector ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('hr.staffExpenses.form.branchLabel')}
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.actionsRow}
            >
              <ChoiceChip
                label={t('hr.staffExpenses.form.branchOrgDefault')}
                selected={effectiveWorkLocationId === ''}
                disabled={formLocked}
                onPress={() => {
                  setBranchTouched(true);
                  setWorkLocationId('');
                }}
              />
              {workLocations.map((loc) => (
                <ChoiceChip
                  key={loc.id}
                  label={loc.name}
                  selected={effectiveWorkLocationId === loc.id}
                  disabled={formLocked}
                  onPress={() => {
                    setBranchTouched(true);
                    setWorkLocationId(loc.id);
                  }}
                />
              ))}
            </ScrollView>
          </View>
        ) : showBranchPicker && homeBranchName ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {`${t('hr.staffExpenses.form.branchLabel')}: ${homeBranchName}`}
          </Text>
        ) : null}

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.expenseOnLabel')}
          </Text>
          <TextInput
            value={expenseOn}
            onChangeText={setExpenseOn}
            editable={!formLocked}
            placeholder="YYYY-MM-DD"
            placeholderTextColor={palette.muted}
            accessibilityLabel={t('hr.staffExpenses.form.expenseOnLabel')}
            style={[
              styles.input,
              { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
            ]}
          />
        </View>

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.amountLabel', { currency })}
          </Text>
          <TextInput
            value={amount}
            onChangeText={setAmount}
            editable={!formLocked}
            keyboardType="decimal-pad"
            placeholder={t('hr.staffExpenses.form.amountPlaceholder')}
            placeholderTextColor={palette.muted}
            accessibilityLabel={t('hr.staffExpenses.form.amountLabel', { currency })}
            style={[
              styles.input,
              { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
            ]}
          />
        </View>

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.vendorLabel')}
          </Text>
          <TextInput
            value={vendorName}
            onChangeText={setVendorName}
            editable={!formLocked}
            maxLength={HR_STAFF_EXPENSE_VENDOR_MAX}
            placeholder={t('hr.staffExpenses.form.vendorPlaceholder')}
            placeholderTextColor={palette.muted}
            accessibilityLabel={t('hr.staffExpenses.form.vendorLabel')}
            style={[
              styles.input,
              { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
            ]}
          />
        </View>

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.invoiceLabel')}
          </Text>
          <TextInput
            value={invoiceNumber}
            onChangeText={setInvoiceNumber}
            editable={!formLocked}
            maxLength={HR_STAFF_EXPENSE_INVOICE_MAX}
            placeholder={t('hr.staffExpenses.form.invoicePlaceholder')}
            placeholderTextColor={palette.muted}
            accessibilityLabel={t('hr.staffExpenses.form.invoiceLabel')}
            style={[
              styles.input,
              { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
            ]}
          />
        </View>

        <CheckboxRow
          label={t('hr.staffExpenses.form.hasVatLabel')}
          checked={hasVatInvoice}
          disabled={formLocked}
          onToggle={() => setHasVatInvoice((prev) => !prev)}
        />

        {missingVatRisk ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('hr.staffExpenses.form.missingVatHint', {
                threshold: formatHrMoney(vatThresholdVnd, currency, locale),
              })}
            </Body>
          </Banner>
        ) : null}

        {effectivePolicy?.requireReceipt && !receiptMeta ? (
          <Banner tone="info">
            <Body tone="muted">{t('hr.staffExpenses.form.receiptRequiredHint')}</Body>
          </Banner>
        ) : null}

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('hr.staffExpenses.form.descriptionLabel')}
          </Text>
          <TextInput
            value={description}
            onChangeText={setDescription}
            editable={!formLocked}
            multiline
            maxLength={HR_STAFF_EXPENSE_DESCRIPTION_MAX}
            placeholder={t('hr.staffExpenses.form.descriptionPlaceholder')}
            placeholderTextColor={palette.muted}
            accessibilityLabel={t('hr.staffExpenses.form.descriptionLabel')}
            style={[
              styles.input,
              {
                minHeight: 72,
                textAlignVertical: 'top',
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />
        </View>

        <SecondaryButton
          label={
            dupChecking
              ? t('hr.staffExpenses.form.checkingDuplicateBtn')
              : t('hr.staffExpenses.form.checkDuplicateBtn')
          }
          busy={dupChecking}
          disabled={formLocked || dupChecking}
          onPress={() => void handleCheckDuplicate()}
        />

        {activeDupCheck ? (
          activeDupCheck.duplicateWarning ? (
            <Banner tone="warn">
              <Text style={[styles.cardTitle, { color: palette.warning }]}>
                {t('hr.staffExpenses.form.duplicateWarningTitle', {
                  count: String(activeDupCheck.duplicateMatchCount),
                })}
              </Text>
              {activeDupCheck.duplicateReasons.map((reason) => (
                <Body key={reason} tone="warning">
                  {`• ${t(staffExpenseDuplicateReasonMessageKey(reason))}`}
                </Body>
              ))}
              {!editingClaimId ? (
                <CheckboxRow
                  label={t('hr.staffExpenses.form.duplicateAckLabel')}
                  checked={dupAcknowledged}
                  disabled={formLocked}
                  onToggle={() => setDupAcknowledged((prev) => !prev)}
                />
              ) : null}
            </Banner>
          ) : (
            <Banner tone="info">
              <Body tone="muted">{t('hr.staffExpenses.form.duplicateClean')}</Body>
            </Banner>
          )
        ) : null}

        {formError ? (
          <Banner tone="danger">
            <Body tone="danger">{formError}</Body>
          </Banner>
        ) : null}

        {formSuccess ? (
          <Banner tone="info">
            <Body>{formSuccess}</Body>
          </Banner>
        ) : null}

        {editingClaimId ? (
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 140 }}>
              <PrimaryButton
                label={
                  busyMode === 'update'
                    ? t('hr.staffExpenses.form.submittingBtn')
                    : t('hr.staffExpenses.form.updateDraftBtn')
                }
                busy={busyMode === 'update'}
                disabled={formLocked}
                onPress={() => void handleSaveOrSubmit('draft')}
              />
            </View>
            <SecondaryButton
              label={t('hr.staffExpenses.form.cancelEditBtn')}
              disabled={busyMode !== null}
              onPress={() => resetFullForm(defaultBranchId)}
            />
          </View>
        ) : (
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 140 }}>
              <PrimaryButton
                label={
                  busyMode === 'submit'
                    ? t('hr.staffExpenses.form.submittingBtn')
                    : t('hr.staffExpenses.form.submitBtn')
                }
                busy={busyMode === 'submit'}
                disabled={
                  formLocked || Boolean(activeDupCheck?.duplicateWarning && !dupAcknowledged)
                }
                onPress={() => void handleSaveOrSubmit('submit')}
              />
            </View>
            <View style={{ flex: 1, minWidth: 130 }}>
              <SecondaryButton
                label={
                  busyMode === 'draft'
                    ? t('hr.staffExpenses.form.submittingBtn')
                    : t('hr.staffExpenses.form.saveDraftBtn')
                }
                busy={busyMode === 'draft'}
                disabled={formLocked}
                onPress={() => void handleSaveOrSubmit('draft')}
              />
            </View>
          </View>
        )}
      </View>

      {/* Tracker List */}
      <View style={{ gap: 10 }}>
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.staffExpenses.list.heading', { count: String(visibleItems.length) })}
        </Text>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.staffExpenses.statuses.all')}
            selected={statusFilter === 'all'}
            onPress={() => setStatusFilter('all')}
          />
          {HR_STAFF_EXPENSE_STATUSES.map((st) => (
            <ChoiceChip
              key={st}
              label={t(staffExpenseStatusMessageKey(st))}
              selected={statusFilter === st}
              onPress={() => setStatusFilter(st)}
            />
          ))}
        </ScrollView>

        {listQuery.isPending ||
        (listQuery.isError && listQuery.error.message === 'stale-session') ? (
          <View style={{ paddingVertical: 20, alignItems: 'center', gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('hr.staffExpenses.loading')} />
            <Body tone="muted">{t('hr.staffExpenses.loading')}</Body>
          </View>
        ) : listQuery.isError ? (
          <Banner tone="danger">
            <Body tone="danger">
              {t(staffExpenseFailureMessageKey(listQuery.error.reason ?? 'refused'))}
            </Body>
            <SecondaryButton label={t('home.retry')} onPress={() => void listQuery.refetch()} />
          </Banner>
        ) : visibleItems.length === 0 ? (
          <Banner tone="info">
            <Body tone="muted">
              {statusFilter === 'all'
                ? t('hr.staffExpenses.list.empty')
                : t('hr.staffExpenses.list.emptyFilter')}
            </Body>
          </Banner>
        ) : (
          visibleItems.map((item) => {
            const metaParts = [
              t(staffExpenseCategoryMessageKey(item.category)),
              formatDateShort(item.expenseOn, locale),
              item.workLocationName,
              item.vendorName,
              item.invoiceNumber,
            ].filter((part): part is string => Boolean(part && part.trim().length > 0));

            return (
              <View
                key={item.id}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatHrMoney(item.amount, currency, locale)}
                  </Text>
                  <Badge
                    tone={staffExpenseStatusBadgeTone(item.status)}
                    label={t(staffExpenseStatusMessageKey(item.status))}
                  />
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {metaParts.join(' · ')}
                </Text>

                {item.description ? <Body tone="muted">{item.description}</Body> : null}

                <View style={styles.actionsRow}>
                  {item.ocrSuggested ? (
                    <Badge tone="info" label={t('hr.staffExpenses.list.ocrBadge')} />
                  ) : null}
                  {item.hasVatInvoice ? (
                    <Badge tone="success" label={t('hr.staffExpenses.list.vatBadge')} />
                  ) : item.missingVatInvoiceWarning ? (
                    <Badge tone="warn" label={t('hr.staffExpenses.list.missingVatBadge')} />
                  ) : null}
                  {item.duplicateWarning ? (
                    <Badge
                      tone="warn"
                      label={t('hr.staffExpenses.list.duplicateBadge', {
                        count: String(Math.max(1, item.duplicateMatchCount)),
                      })}
                    />
                  ) : null}
                  {item.exceedsBranchCap && item.branchCapVnd ? (
                    <Badge
                      tone="warn"
                      label={t('hr.staffExpenses.list.exceedsCapBadge', {
                        cap: formatHrMoney(item.branchCapVnd, currency, locale),
                      })}
                    />
                  ) : null}
                  {item.settlementMode ? (
                    <Badge
                      tone="success"
                      label={t('hr.staffExpenses.list.settlementBadge', {
                        mode: t(staffExpenseSettlementModeMessageKey(item.settlementMode)),
                      })}
                    />
                  ) : null}
                </View>

                {item.settlementMonth ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.staffExpenses.list.settlementMonth', { month: item.settlementMonth })}
                  </Text>
                ) : null}

                {item.settlementMode === 'finance_voucher' && item.financeProposalId ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.staffExpenses.list.settlementVoucherQueued')}
                  </Text>
                ) : null}

                {item.decisionNote ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.staffExpenses.list.decisionNote', { note: item.decisionNote })}
                  </Text>
                ) : null}

                {item.canEditDraft || item.canSubmitDraft || item.canCancel ? (
                  <View style={styles.actionsRow}>
                    {item.canEditDraft ? (
                      <SecondaryButton
                        label={t('hr.staffExpenses.list.editDraftBtn')}
                        disabled={formLocked || ocrScanning || rowBusyKey !== null}
                        onPress={() => handleStartEditDraft(item)}
                      />
                    ) : null}
                    {item.canSubmitDraft ? (
                      <PrimaryButton
                        label={
                          rowBusyKey === `submit:${item.id}`
                            ? t('hr.staffExpenses.form.submittingBtn')
                            : t('hr.staffExpenses.list.submitDraftBtn')
                        }
                        busy={rowBusyKey === `submit:${item.id}`}
                        disabled={formLocked || rowBusyKey !== null}
                        onPress={() => void handleSubmitDraftRow(item.id)}
                      />
                    ) : null}
                    {item.canCancel ? (
                      <DangerButton
                        label={
                          rowBusyKey === `cancel:${item.id}`
                            ? t('hr.staffExpenses.list.cancellingBtn')
                            : t('hr.staffExpenses.list.cancelBtn')
                        }
                        busy={rowBusyKey === `cancel:${item.id}`}
                        disabled={isReadOnly || rowBusyKey !== null || busyMode !== null}
                        onPress={() => void handleCancelRow(item.id)}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}
