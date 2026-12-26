// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Business Trips, memory-only 5 MiB Ly Receipt OCR & trip expenses,
// and biometric-gated Labor Code Art. 101 Salary Advance (issue #9619).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  ActivityIndicator,
  AppState,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { LocalAuthPort } from '../../auth/session.ts';
import type { MessageKey } from '../../i18n.ts';
import { deviceLocalAuth } from '../../platform/local-auth.ts';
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
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import { formatFileSize } from '../capture/validation.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  formatHrMoney,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import { HrStaffExpenseSection } from './HrStaffExpenseSection.tsx';
import {
  hrSelfStaffExpensesScopeKey,
  purgeSelfStaffExpenseQueries,
} from './staff-expense-model.ts';
import { stepYearMonth, vietnamCurrentMonth, vietnamTodayDate, type HrSelfProfile } from './model.ts';
import {
  cancelHrSelfBusinessTrip,
  cancelHrSelfSalaryAdvance,
  cancelHrSelfTripExpense,
  checkHrTripExpenseDuplicate,
  loadHrSelfBusinessTrips,
  loadHrSelfSalaryAdvances,
  loadHrSelfTripExpenses,
  pickReceiptForHrOcr,
  previewHrSelfSalaryAdvance,
  runHrReceiptOcrAutofill,
  submitHrSelfBusinessTrip,
  submitHrSelfSalaryAdvance,
  submitHrSelfTripExpense,
  submitHrSelfTripExpenseDraft,
  summarizeHrSelfSalaryAdvance,
  type HrTripsAdvanceOutcome,
} from './trips-advance-actions.ts';
import {
  buildExpenseDuplicateTupleKey,
  createSalaryAdvanceGate,
  evaluateSalaryAdvanceSubmitGuard,
  formatCanonicalAmountForInput,
  HR_ADVANCE_CAP_OVERRIDE_MAX,
  HR_ADVANCE_INSTALLMENT_MAX,
  HR_ADVANCE_INSTALLMENT_MIN,
  HR_ADVANCE_REASON_MAX,
  HR_EXPENSE_DESCRIPTION_MAX,
  HR_EXPENSE_INVOICE_MAX,
  HR_EXPENSE_VENDOR_MAX,
  HR_SALARY_ADVANCE_REASON_KINDS,
  HR_TRIP_DESTINATION_MAX,
  HR_TRIP_EXPENSE_CATEGORIES,
  HR_TRIP_PURPOSE_MAX,
  hrSalaryAdvanceQueryKey,
  hrTripExpensesQueryKey,
  hrTripsQueryKey,
  isValidYearMonth,
  nextBusinessTripFormAfterSubmit,
  nextSalaryAdvanceFormAfterSubmit,
  normalizeNonNegativeMoneyInput,
  purgeSalaryAdvanceQueries,
  resolveSalaryAdvanceSummaryDisplay,
  tripExpenseCategoryMessageKey,
  tripsAdvanceFailureMessageKey,
  workflowStatusBadgeTone,
  workflowStatusMessageKey,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAutofillResult,
  type HrReceiptOcrDraft,
  type HrSalaryAdvanceReasonKind,
  type HrSelfAdvanceListResult,
  type HrSelfAdvancePreviewResult,
  type HrSelfAdvanceSummaryResult,
  type HrSelfTripExpenseDuplicateCheckResult,
  type HrSelfTripExpenseListResult,
  type HrSelfTripListResult,
  type HrTripExpenseCategory,
  type TripsAdvanceFailureReason,
} from './trips-advance-model.ts';

interface HrTripsAdvanceViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role?: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  employeeStatus: HrSelfProfile['status'] | null;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
  localAuth?: LocalAuthPort;
  mediaPort?: ReceiptMediaPort;
  blobPort?: ReceiptBlobPort;
}

type TripsAdvanceSection = 'trips' | 'expenses' | 'daily-expenses' | 'advance';
type QueryError = Error & { reason?: TripsAdvanceFailureReason };

const QUICK_INSTALLMENT_OPTIONS = [1, 2, 3, 6] as const;

function ocrAiReasonKey(reason: HrReceiptOcrDraft['ai']['reason']): MessageKey | null {
  switch (reason) {
    case 'off':
      return 'hr.tripsAdvance.expenses.ocrAiState.off';
    case 'budget':
      return 'hr.tripsAdvance.expenses.ocrAiState.budget';
    case 'rate_limited':
      return 'hr.tripsAdvance.expenses.ocrAiState.rate_limited';
    case 'no_text':
      return 'hr.tripsAdvance.expenses.ocrAiState.no_text';
    case 'refused':
      return 'hr.tripsAdvance.expenses.ocrAiState.refused';
    case 'unavailable':
      return 'hr.tripsAdvance.expenses.ocrAiState.unavailable';
    default:
      return null;
  }
}

function advanceSummaryStatusKey(status: HrSelfAdvanceSummaryResult['status']): MessageKey {
  switch (status) {
    case 'used':
      return 'hr.tripsAdvance.advance.lyStatus.used';
    case 'off':
      return 'hr.tripsAdvance.advance.lyStatus.off';
    case 'busy':
      return 'hr.tripsAdvance.advance.lyStatus.busy';
    case 'budget':
      return 'hr.tripsAdvance.advance.lyStatus.budget';
    case 'failed':
      return 'hr.tripsAdvance.advance.lyStatus.failed';
    case 'locked':
      return 'hr.tripsAdvance.advance.lyStatus.locked';
    case 'no_data':
      return 'hr.tripsAdvance.advance.lyStatus.no_data';
  }
}

function duplicateReasonKey(reason: 'invoice_tuple' | 'receipt_sha256'): MessageKey {
  return reason === 'receipt_sha256'
    ? 'hr.tripsAdvance.expenses.duplicateReason.receipt_sha256'
    : 'hr.tripsAdvance.expenses.duplicateReason.invoice_tuple';
}

export function HrTripsAdvanceView(props: HrTripsAdvanceViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role = 'member',
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    employeeStatus,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
    localAuth = deviceLocalAuth,
    mediaPort = deviceReceiptMedia,
    blobPort = deviceReceiptBlobPort,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const initialToday = vietnamTodayDate();
  const [section, setSection] = useState<TripsAdvanceSection>('trips');
  const [dailyExpenseRefreshSignal, setDailyExpenseRefreshSignal] = useState(0);

  // AppState tracking for biometric Salary Advance auto-lock
  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isBackgrounded = appPhase === 'background';

  // Trips state
  const [tripDestination, setTripDestination] = useState('');
  const [tripStartOn, setTripStartOn] = useState(initialToday);
  const [tripEndOn, setTripEndOn] = useState(initialToday);
  const [tripAllowance, setTripAllowance] = useState('0');
  const [tripPurpose, setTripPurpose] = useState('');
  const [tripBusy, setTripBusy] = useState(false);
  const [tripCancelId, setTripCancelId] = useState<string | null>(null);
  const [tripError, setTripError] = useState<string | null>(null);
  const [tripSuccess, setTripSuccess] = useState<string | null>(null);

  // Trip expenses & Ly OCR state
  const [selectedTripId, setSelectedTripId] = useState<string>('');
  const [expenseCategory, setExpenseCategory] = useState<HrTripExpenseCategory>('transport');
  const [expenseOn, setExpenseOn] = useState(initialToday);
  const [expenseAmount, setExpenseAmount] = useState('');
  const [expenseVendor, setExpenseVendor] = useState('');
  const [expenseInvoice, setExpenseInvoice] = useState('');
  const [expenseDescription, setExpenseDescription] = useState('');
  const [receiptMeta, setReceiptMeta] = useState<HrReceiptAttachmentMeta | null>(null);
  const [ocrResult, setOcrResult] = useState<HrReceiptOcrAutofillResult | null>(null);
  const [ocrSuggested, setOcrSuggested] = useState(false);
  const [ocrScanning, setOcrScanning] = useState(false);
  const [ocrFeedback, setOcrFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; message: string } | null>(null);
  const [dupChecking, setDupChecking] = useState(false);
  const [dupCheckState, setDupCheckState] = useState<{
    tupleKey: string;
    result: HrSelfTripExpenseDuplicateCheckResult;
  } | null>(null);
  const [dupAcknowledged, setDupAcknowledged] = useState(false);
  const [expenseBusy, setExpenseBusy] = useState<'submit' | 'draft' | null>(null);
  const [expenseRowBusyId, setExpenseRowBusyId] = useState<string | null>(null);
  const [expenseError, setExpenseError] = useState<string | null>(null);
  const [expenseSuccess, setExpenseSuccess] = useState<string | null>(null);

  // Salary advance state (biometric-gated, cleared on lock/hide/background/section-leave)
  const [advanceMonth, setAdvanceMonth] = useState(() => vietnamCurrentMonth());
  const [advanceAmount, setAdvanceAmount] = useState('');
  const [advanceReasonKind, setAdvanceReasonKind] = useState<HrSalaryAdvanceReasonKind>('general');
  const [advanceInstallments, setAdvanceInstallments] = useState(1);
  const [advanceReason, setAdvanceReason] = useState('');
  const [advanceCapOverrideNote, setAdvanceCapOverrideNote] = useState('');
  const [advanceSummaryLoading, setAdvanceSummaryLoading] = useState(false);
  const [advanceSummaryResult, setAdvanceSummaryResult] = useState<HrSelfAdvanceSummaryResult | null>(null);
  const [advanceSummaryError, setAdvanceSummaryError] = useState<string | null>(null);
  const [advanceBusy, setAdvanceBusy] = useState(false);
  const [advanceCancelId, setAdvanceCancelId] = useState<string | null>(null);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const [advanceSuccess, setAdvanceSuccess] = useState<string | null>(null);

  // Shared MFA step-up state
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const isAdvanceSectionActive = isActiveTab && section === 'advance';
  const mountedRef = useRef(true);
  const isAdvanceActiveRef = useRef(isAdvanceSectionActive);
  isAdvanceActiveRef.current = isAdvanceSectionActive;
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isBackgroundedRef = useRef(isBackgrounded);
  isBackgroundedRef.current = isBackgrounded;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const localAuthRef = useRef(localAuth);
  localAuthRef.current = localAuth;
  const mediaPortRef = useRef(mediaPort);
  mediaPortRef.current = mediaPort;
  const blobPortRef = useRef(blobPort);
  blobPortRef.current = blobPort;
  const advanceEpochRef = useRef(0);
  const summaryRequestIdRef = useRef(0);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);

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

  const clearSensitiveAdvanceUiState = useCallback(() => {
    advanceEpochRef.current += 1;
    summaryRequestIdRef.current += 1;
    setAdvanceAmount('');
    setAdvanceReason('');
    setAdvanceCapOverrideNote('');
    setAdvanceSummaryLoading(false);
    setAdvanceSummaryResult(null);
    setAdvanceSummaryError(null);
    setAdvanceBusy(false);
    setAdvanceCancelId(null);
    setAdvanceError(null);
    setAdvanceSuccess(null);
  }, []);

  const advanceGate = useMemo(
    () =>
      createSalaryAdvanceGate({
        authenticate: (prompt) => localAuthRef.current.authenticate(prompt),
        level: () => localAuthRef.current.level(),
        purgeQueries: () => purgeSalaryAdvanceQueries(qc),
        isScopeActive: () =>
          mountedRef.current &&
          isAdvanceActiveRef.current &&
          !isBackgroundedRef.current &&
          isTenantScopeCurrent(),
      }),
    [qc, isTenantScopeCurrent],
  );

  const advanceGateState = useSyncExternalStore(
    advanceGate.subscribe,
    advanceGate.snapshot,
    advanceGate.snapshot,
  );

  const isAdvanceGateUnlockedForScope = useCallback(
    (expectedScope: string): boolean => {
      const snap = advanceGate.snapshot();
      return (
        mountedRef.current &&
        scopeRef.current === expectedScope &&
        isAdvanceActiveRef.current &&
        isAppActiveRef.current &&
        snap.status === 'unlocked' &&
        snap.scopeKey === expectedScope &&
        isTenantScopeCurrent()
      );
    },
    [advanceGate, isTenantScopeCurrent],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      advanceGate.lock('tab-leave');
      purgeSelfStaffExpenseQueries(qc);
    };
  }, [advanceGate, qc]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const nextPhase =
        nextState === 'active'
          ? 'active'
          : nextState === 'background'
            ? 'background'
            : 'inactive';
      isAppActiveRef.current = nextPhase === 'active';
      isBackgroundedRef.current = nextPhase === 'background';
      setAppPhase(nextPhase);
      if (nextPhase === 'background') {
        advanceGate.lock('app-background');
        purgeSelfStaffExpenseQueries(qc);
        clearSensitiveAdvanceUiState();
      } else if (nextPhase === 'inactive') {
        purgeSelfStaffExpenseQueries(qc);
        if (advanceGate.snapshot().status === 'unlocked') {
          advanceGate.lock('app-background');
          clearSensitiveAdvanceUiState();
        }
      }
    });
    return () => subscription.remove();
  }, [advanceGate, qc, clearSensitiveAdvanceUiState]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        advanceGate.lock('session-inactive');
        purgeSelfStaffExpenseQueries(qc);
        clearSensitiveAdvanceUiState();
      }
    });
  }, [advanceGate, qc, isTenantScopeCurrent, clearSensitiveAdvanceUiState]);

  useEffect(() => {
    advanceGate.syncContext({
      scopeKey: currentScope,
      isActiveTab: isAdvanceSectionActive,
      isAppActive,
      isBackgrounded,
      isSessionActive: isTenantScopeCurrent(),
    });
    if (
      !isAdvanceSectionActive ||
      isBackgrounded ||
      (!isAppActive && advanceGate.snapshot().status !== 'unlocking') ||
      !isTenantScopeCurrent()
    ) {
      clearSensitiveAdvanceUiState();
    }
  }, [
    advanceGate,
    currentScope,
    isAdvanceSectionActive,
    isAppActive,
    isBackgrounded,
    isReadOnly,
    isTenantScopeCurrent,
    clearSensitiveAdvanceUiState,
  ]);

  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      const freshToday = vietnamTodayDate();
      advanceGate.lock('org-switch');
      purgeSelfStaffExpenseQueries(qc);
      clearSensitiveAdvanceUiState();
      setSection('trips');
      setTripDestination('');
      setTripStartOn(freshToday);
      setTripEndOn(freshToday);
      setTripAllowance('0');
      setTripPurpose('');
      setTripBusy(false);
      setTripCancelId(null);
      setTripError(null);
      setTripSuccess(null);
      setSelectedTripId('');
      setExpenseCategory('transport');
      setExpenseOn(freshToday);
      setExpenseAmount('');
      setExpenseVendor('');
      setExpenseInvoice('');
      setExpenseDescription('');
      setReceiptMeta(null);
      setOcrResult(null);
      setOcrSuggested(false);
      setOcrScanning(false);
      setOcrFeedback(null);
      setDupChecking(false);
      setDupCheckState(null);
      setDupAcknowledged(false);
      setExpenseBusy(null);
      setExpenseRowBusyId(null);
      setExpenseError(null);
      setExpenseSuccess(null);
      setAdvanceMonth(vietnamCurrentMonth());
      setAdvanceReasonKind('general');
      setAdvanceInstallments(1);
      setNeedsMfaStepUp(false);
      setVerifyingMfa(false);
      setMfaFeedback(null);
    }
  }, [advanceGate, currentScope, clearSensitiveAdvanceUiState]);

  // Clear stale Ly advance explanation and cancel in-flight summary whenever preview inputs change
  useEffect(() => {
    summaryRequestIdRef.current += 1;
    setAdvanceSummaryLoading(false);
    setAdvanceSummaryResult(null);
    setAdvanceSummaryError(null);
  }, [advanceMonth, advanceAmount, advanceInstallments, advanceReasonKind]);

  const advanceGateUnlocked =
    advanceGateState.status === 'unlocked' &&
    advanceGateState.scopeKey === currentScope &&
    isAdvanceSectionActive &&
    isAppActive &&
    !isReadOnly;

  const employeeEnded = employeeStatus === 'ended';

  const baseDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  function buildAdvanceDeps(expectedScope: string) {
    return {
      client,
      isOffline: isReadOnly,
      isGateUnlocked: () => isAdvanceGateUnlockedForScope(expectedScope),
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    };
  }

  function handleActionFailure(
    outcome: { ok: false; reason: TripsAdvanceFailureReason },
    onMessage?: (msg: string) => void,
    lockAdvance = false,
  ): void {
    if (outcome.reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
    }
    if (
      outcome.reason === 'module-disabled' ||
      outcome.reason === 'auth' ||
      outcome.reason === 'not-linked' ||
      outcome.reason === 'forbidden'
    ) {
      if (lockAdvance || advanceGate.snapshot().status !== 'locked') {
        advanceGate.lock('session-inactive');
        clearSensitiveAdvanceUiState();
      }
      onScopeRevoked?.(outcome.reason);
      return;
    }
    onMessage?.(t(tripsAdvanceFailureMessageKey(outcome.reason)));
  }

  async function runScopedQuery<T>(
    signal: AbortSignal,
    runner: () => Promise<HrTripsAdvanceOutcome<T>>,
  ): Promise<T> {
    const outcome = await runner();
    if (signal.aborted || !isTenantScopeCurrent()) {
      throw new Error('stale-session');
    }
    if (!outcome.ok) {
      handleActionFailure(outcome);
      throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
    }
    return outcome.value;
  }

  // Queries for Trips and Trip Expenses
  const tripsQuery = useQuery<HrSelfTripListResult, QueryError>({
    queryKey: hrTripsQueryKey(serverUrl, orgSlug, userId),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfBusinessTrips(baseDeps)),
    enabled: !isReadOnly && isActiveTab && section === 'trips',
    retry: false,
    staleTime: 15_000,
  });

  const expensesQuery = useQuery<HrSelfTripExpenseListResult, QueryError>({
    queryKey: hrTripExpensesQueryKey(serverUrl, orgSlug, userId),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfTripExpenses(baseDeps)),
    enabled: !isReadOnly && isActiveTab && section === 'expenses',
    retry: false,
    staleTime: 15_000,
  });

  // Biometric-gated queries for Salary Advance (gcTime: 0, memory-only!)
  const normalizedPreviewAmount = useMemo(
    () => normalizeNonNegativeMoneyInput(advanceAmount, true, locale),
    [advanceAmount, locale],
  );
  const previewAmountStr = normalizedPreviewAmount.ok ? normalizedPreviewAmount.value : '0';
  const [debouncedPreviewAmount, setDebouncedPreviewAmount] = useState(previewAmountStr);
  useEffect(() => {
    if (!normalizedPreviewAmount.ok) {
      setDebouncedPreviewAmount('0');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedPreviewAmount(previewAmountStr);
    }, 250);
    return () => clearTimeout(timer);
  }, [previewAmountStr, normalizedPreviewAmount.ok]);

  const advancePreviewValid = isValidYearMonth(advanceMonth) && normalizedPreviewAmount.ok;
  const advanceAmountDebouncing =
    advancePreviewValid && debouncedPreviewAmount !== previewAmountStr;

  const advanceListQuery = useQuery<HrSelfAdvanceListResult, QueryError>({
    queryKey: hrSalaryAdvanceQueryKey(serverUrl, orgSlug, userId, 'list'),
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isAdvanceGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfSalaryAdvances(buildAdvanceDeps(expectedScope));
      if (signal.aborted || !isAdvanceGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailure(outcome, undefined, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: advanceGateUnlocked,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const advancePreviewQuery = useQuery<HrSelfAdvancePreviewResult, QueryError>({
    queryKey: hrSalaryAdvanceQueryKey(
      serverUrl,
      orgSlug,
      userId,
      'preview',
      advanceMonth,
      debouncedPreviewAmount,
      advanceInstallments,
      advanceReasonKind,
    ),
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isAdvanceGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await previewHrSelfSalaryAdvance(buildAdvanceDeps(expectedScope), {
        month: advanceMonth,
        amount: debouncedPreviewAmount,
        installmentMonths: advanceInstallments,
        advanceReasonKind,
        locale: 'en',
      });
      if (signal.aborted || !isAdvanceGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        handleActionFailure(outcome, undefined, true);
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: advanceGateUnlocked && advancePreviewValid && !advanceAmountDebouncing,
    retry: false,
    staleTime: 10_000,
    gcTime: 0,
  });

  const approvedTrips = expensesQuery.data?.approvedTrips ?? [];
  const effectiveTripId = useMemo(() => {
    if (selectedTripId && approvedTrips.some((tr) => tr.id === selectedTripId)) {
      return selectedTripId;
    }
    return approvedTrips[0]?.id ?? '';
  }, [selectedTripId, approvedTrips]);

  const currentDupTupleKey = useMemo(
    () =>
      buildExpenseDuplicateTupleKey({
        expenseOn,
        amount: expenseAmount,
        invoiceNumber: expenseInvoice,
        receiptSha256: receiptMeta?.sha256 ?? null,
        locale,
      }),
    [expenseOn, expenseAmount, expenseInvoice, receiptMeta, locale],
  );

  const activeDupCheck =
    dupCheckState && dupCheckState.tupleKey === currentDupTupleKey ? dupCheckState.result : null;

  useEffect(() => {
    setDupAcknowledged(false);
  }, [currentDupTupleKey]);

  const advanceDraft = useMemo(
    () => ({
      month: advanceMonth,
      amount: advanceAmount,
      reason: advanceReason,
      installmentMonths: advanceInstallments,
      advanceReasonKind,
      capOverrideNote: advanceCapOverrideNote,
    }),
    [
      advanceMonth,
      advanceAmount,
      advanceReason,
      advanceInstallments,
      advanceReasonKind,
      advanceCapOverrideNote,
    ],
  );

  const advanceGuard = useMemo(
    () =>
      evaluateSalaryAdvanceSubmitGuard({
        gateUnlocked: advanceGateUnlocked,
        isReadOnly,
        employeeEnded,
        preview: advancePreviewQuery.data ?? null,
        previewSyncPending:
          advanceAmountDebouncing || advancePreviewQuery.isFetching || advancePreviewQuery.isPending,
        draft: advanceDraft,
        locale,
      }),
    [
      advanceGateUnlocked,
      isReadOnly,
      employeeEnded,
      advancePreviewQuery.data,
      advanceAmountDebouncing,
      advancePreviewQuery.isFetching,
      advancePreviewQuery.isPending,
      advanceDraft,
      locale,
    ],
  );

  function handleSelectSection(next: TripsAdvanceSection) {
    if (section === 'advance' && next !== 'advance') {
      advanceGate.lock('tab-leave');
      clearSensitiveAdvanceUiState();
    }
    if (section === 'daily-expenses' && next !== 'daily-expenses') {
      purgeSelfStaffExpenseQueries(qc);
    }
    setSection(next);
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setMfaFeedback(null);
    if (section === 'trips') {
      setTripError(null);
      setTripSuccess(null);
      void tripsQuery.refetch();
      return;
    }
    if (section === 'expenses') {
      setExpenseError(null);
      setExpenseSuccess(null);
      void expensesQuery.refetch();
      return;
    }
    if (section === 'daily-expenses') {
      setDailyExpenseRefreshSignal((prev) => prev + 1);
      return;
    }
    if (section === 'advance' && advanceGateUnlocked) {
      setAdvanceError(null);
      setAdvanceSuccess(null);
      void advanceListQuery.refetch();
      if (advancePreviewValid) {
        void advancePreviewQuery.refetch();
      }
    }
  }

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setNeedsMfaStepUp(false);
      if (section === 'trips') {
        await qc.invalidateQueries({ queryKey: ['hr', 'trips', serverUrl, orgSlug] });
      } else if (section === 'expenses') {
        await qc.invalidateQueries({ queryKey: ['hr', 'trip-expenses', serverUrl, orgSlug] });
      } else if (section === 'daily-expenses') {
        await qc.invalidateQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
      } else if (section === 'advance') {
        if (advanceGate.snapshot().status !== 'unlocked' || advanceGate.snapshot().scopeKey !== callScope) {
          const unlocked = await advanceGate.unlock(
            callScope,
            t('hr.tripsAdvance.advance.gatePrompt'),
          );
          if (!unlocked.ok) return;
        }
        if (isAdvanceGateUnlockedForScope(callScope)) {
          await qc.invalidateQueries({ queryKey: ['hr', 'salary-advance', serverUrl, orgSlug] });
        }
      }
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  // Trip handlers
  async function handleSubmitTrip() {
    if (tripBusy || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    // Inputs are locked while tripBusy, so this snapshot is what the form shows until the
    // reply arrives, and the reset below derives every field from it.
    const submittedTrip = {
      destination: tripDestination,
      purpose: tripPurpose,
      startOn: tripStartOn,
      endOn: tripEndOn,
      estimatedAllowance: tripAllowance,
    };
    setTripBusy(true);
    setTripError(null);
    setTripSuccess(null);
    try {
      const outcome = await submitHrSelfBusinessTrip(baseDeps, submittedTrip, locale);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, setTripError);
        return;
      }
      const nextTrip = nextBusinessTripFormAfterSubmit(submittedTrip);
      setTripDestination(nextTrip.destination);
      setTripPurpose(nextTrip.purpose);
      setTripStartOn(nextTrip.startOn);
      setTripEndOn(nextTrip.endOn);
      setTripAllowance(nextTrip.estimatedAllowance);
      setTripSuccess(
        outcome.value.status === 'pending_l1'
          ? t('hr.tripsAdvance.trips.submittedL1')
          : t('hr.tripsAdvance.trips.submittedFinal'),
      );
      await qc.invalidateQueries({ queryKey: ['hr', 'trips', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setTripBusy(false);
      }
    }
  }

  async function handleCancelTrip(requestId: string) {
    if (tripCancelId !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setTripCancelId(requestId);
    setTripError(null);
    setTripSuccess(null);
    try {
      const outcome = await cancelHrSelfBusinessTrip(baseDeps, requestId);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, setTripError);
        return;
      }
      setTripSuccess(t('hr.tripsAdvance.trips.cancelledSuccess'));
      await qc.invalidateQueries({ queryKey: ['hr', 'trips', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setTripCancelId(null);
      }
    }
  }

  // Receipt OCR & Expense handlers
  async function handleScanReceipt(source: 'camera' | 'library') {
    if (ocrScanning || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    setOcrScanning(true);
    setOcrFeedback(null);
    setExpenseError(null);
    try {
      const picked = await pickReceiptForHrOcr(mediaPortRef.current, source);
      if (!mountedRef.current || scopeRef.current !== callScope) {
        if (picked.status === 'picked') {
          picked.asset.bytes?.fill(0);
        }
        return;
      }
      if (picked.status === 'unavailable') {
        setOcrFeedback({ tone: 'info', message: t('hr.tripsAdvance.expenses.mediaUnavailable') });
        return;
      }
      if (picked.status === 'permission-denied') {
        setOcrFeedback({ tone: 'warn', message: t('hr.tripsAdvance.expenses.mediaPermissionDenied') });
        return;
      }
      if (picked.status === 'cancelled') {
        setOcrFeedback({ tone: 'info', message: t('hr.tripsAdvance.expenses.mediaCancelled') });
        return;
      }
      if (picked.status === 'error') {
        setOcrFeedback({ tone: 'danger', message: t('hr.tripsAdvance.expenses.mediaError') });
        return;
      }

      const outcome = await runHrReceiptOcrAutofill(baseDeps, {
        asset: picked.asset,
        tripRequestId: effectiveTripId || undefined,
        blobPort: blobPortRef.current,
      });
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, (msg) => setOcrFeedback({ tone: 'danger', message: msg }));
        return;
      }

      const data = outcome.value;
      setReceiptMeta(data.receiptMeta);
      setOcrResult(data);
      setDupCheckState(null);
      setDupAcknowledged(false);

      if (data.draft && (data.draft.detectedFieldCount > 0 || data.draft.textDetected)) {
        setOcrSuggested(true);
        setExpenseCategory(data.draft.category);
        if (data.draft.vendorName) setExpenseVendor(data.draft.vendorName);
        if (data.draft.invoiceNumber) setExpenseInvoice(data.draft.invoiceNumber);
        if (data.draft.expenseOn) setExpenseOn(data.draft.expenseOn);
        if (data.draft.amount) {
          setExpenseAmount(formatCanonicalAmountForInput(data.draft.amount, locale));
        }
        if (data.draft.description) setExpenseDescription(data.draft.description);
      } else {
        setOcrSuggested(false);
      }
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setOcrScanning(false);
      }
    }
  }

  function handleClearReceiptAttachment() {
    setReceiptMeta(null);
    setOcrResult(null);
    setOcrSuggested(false);
    setOcrFeedback(null);
    setDupCheckState(null);
    setDupAcknowledged(false);
  }

  async function handleCheckDuplicate(): Promise<HrSelfTripExpenseDuplicateCheckResult | null> {
    if (dupChecking || isReadOnly) return null;
    const callScope = scopeRef.current;
    const tupleKey = currentDupTupleKey;
    setDupChecking(true);
    setExpenseError(null);
    try {
      const outcome = await checkHrTripExpenseDuplicate(baseDeps, {
        expenseOn,
        amount: expenseAmount,
        invoiceNumber: expenseInvoice,
        receiptSha256: receiptMeta?.sha256 ?? null,
        locale,
      });
      if (!mountedRef.current || scopeRef.current !== callScope) return null;
      if (!outcome.ok) {
        handleActionFailure(outcome, setExpenseError);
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

  async function handleSubmitExpense(saveAsDraft: boolean) {
    if (expenseBusy !== null || isReadOnly || employeeEnded) return;
    const callScope = scopeRef.current;
    setExpenseBusy(saveAsDraft ? 'draft' : 'submit');
    setExpenseError(null);
    setExpenseSuccess(null);
    try {
      let dup = activeDupCheck;
      if (!dup) {
        const checked = await checkHrTripExpenseDuplicate(baseDeps, {
          expenseOn,
          amount: expenseAmount,
          invoiceNumber: expenseInvoice,
          receiptSha256: receiptMeta?.sha256 ?? null,
          locale,
        });
        if (!mountedRef.current || scopeRef.current !== callScope) return;
        if (!checked.ok) {
          handleActionFailure(checked, setExpenseError);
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

      const outcome = await submitHrSelfTripExpense(
        baseDeps,
        {
          tripRequestId: effectiveTripId,
          category: expenseCategory,
          expenseOn,
          amount: expenseAmount,
          vendorName: expenseVendor,
          invoiceNumber: expenseInvoice,
          description: expenseDescription,
          receipt: receiptMeta,
          ocrSuggested,
          saveAsDraft,
        },
        locale,
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, setExpenseError);
        return;
      }
      setExpenseAmount('');
      setExpenseVendor('');
      setExpenseInvoice('');
      setExpenseDescription('');
      setReceiptMeta(null);
      setOcrResult(null);
      setOcrSuggested(false);
      setOcrFeedback(null);
      setDupCheckState(null);
      setDupAcknowledged(false);
      setExpenseSuccess(
        saveAsDraft
          ? t('hr.tripsAdvance.expenses.draftSavedSuccess')
          : t('hr.tripsAdvance.expenses.submittedSuccess'),
      );
      await qc.invalidateQueries({ queryKey: ['hr', 'trip-expenses', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setExpenseBusy(null);
      }
    }
  }

  async function handleSubmitExpenseDraft(expenseId: string) {
    if (expenseRowBusyId !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setExpenseRowBusyId(expenseId);
    setExpenseError(null);
    setExpenseSuccess(null);
    try {
      const outcome = await submitHrSelfTripExpenseDraft(baseDeps, expenseId);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, setExpenseError);
        return;
      }
      setExpenseSuccess(t('hr.tripsAdvance.expenses.draftSubmittedSuccess'));
      await qc.invalidateQueries({ queryKey: ['hr', 'trip-expenses', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setExpenseRowBusyId(null);
      }
    }
  }

  async function handleCancelExpense(expenseId: string) {
    if (expenseRowBusyId !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setExpenseRowBusyId(expenseId);
    setExpenseError(null);
    setExpenseSuccess(null);
    try {
      const outcome = await cancelHrSelfTripExpense(baseDeps, expenseId);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleActionFailure(outcome, setExpenseError);
        return;
      }
      setExpenseSuccess(t('hr.tripsAdvance.expenses.cancelledSuccess'));
      await qc.invalidateQueries({ queryKey: ['hr', 'trip-expenses', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setExpenseRowBusyId(null);
      }
    }
  }

  // Salary Advance handlers (all biometric-gated)
  async function handleUnlockAdvance() {
    if (isReadOnly || !isAdvanceSectionActive || !isAppActive || advanceGateState.status === 'unlocking') {
      return;
    }
    setAdvanceError(null);
    setMfaFeedback(null);
    await advanceGate.unlock(currentScope, t('hr.tripsAdvance.advance.gatePrompt'));
  }

  function handleHideAdvance() {
    advanceGate.lock('user-hide');
    clearSensitiveAdvanceUiState();
  }

  async function handleExplainAdvance() {
    if (advanceSummaryLoading || !advanceGateUnlocked || isReadOnly || !advancePreviewValid) return;
    const callScope = scopeRef.current;
    const callEpoch = advanceEpochRef.current;
    summaryRequestIdRef.current += 1;
    const callSummaryId = summaryRequestIdRef.current;
    setAdvanceSummaryLoading(true);
    setAdvanceSummaryError(null);
    try {
      const outcome = await summarizeHrSelfSalaryAdvance(buildAdvanceDeps(callScope), {
        month: advanceMonth,
        amount: formatCanonicalAmountForInput(previewAmountStr, locale),
        installmentMonths: advanceInstallments,
        advanceReasonKind,
        lang: locale,
      });
      if (
        advanceEpochRef.current !== callEpoch ||
        summaryRequestIdRef.current !== callSummaryId ||
        !isAdvanceGateUnlockedForScope(callScope)
      ) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailure(outcome, setAdvanceSummaryError, true);
        return;
      }
      setAdvanceSummaryResult(outcome.value);
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        advanceEpochRef.current === callEpoch &&
        summaryRequestIdRef.current === callSummaryId
      ) {
        setAdvanceSummaryLoading(false);
      }
    }
  }

  async function handleSubmitAdvance() {
    if (advanceBusy || !advanceGuard.canSubmit) return;
    const callScope = scopeRef.current;
    const callEpoch = advanceEpochRef.current;
    // Inputs are locked while advanceBusy, so this snapshot is what the form shows until the
    // reply arrives, and the reset below derives every field from it.
    const submittedAdvance = advanceDraft;
    setAdvanceBusy(true);
    setAdvanceError(null);
    setAdvanceSuccess(null);
    try {
      const outcome = await submitHrSelfSalaryAdvance(
        buildAdvanceDeps(callScope),
        submittedAdvance,
        { allowCapOverrideNote: advanceGuard.showCapOverrideNote, locale },
      );
      if (advanceEpochRef.current !== callEpoch || !isAdvanceGateUnlockedForScope(callScope)) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailure(outcome, setAdvanceError, true);
        return;
      }
      const nextAdvance = nextSalaryAdvanceFormAfterSubmit(submittedAdvance);
      setAdvanceMonth(nextAdvance.month);
      setAdvanceAmount(nextAdvance.amount);
      setAdvanceReason(nextAdvance.reason);
      setAdvanceInstallments(nextAdvance.installmentMonths);
      setAdvanceReasonKind(nextAdvance.advanceReasonKind);
      setAdvanceCapOverrideNote(nextAdvance.capOverrideNote);
      setAdvanceSummaryResult(null);
      setAdvanceSuccess(
        outcome.value.status === 'pending_l1'
          ? t('hr.tripsAdvance.advance.submittedL1')
          : t('hr.tripsAdvance.advance.submittedFinal'),
      );
      await qc.invalidateQueries({ queryKey: ['hr', 'salary-advance', serverUrl, orgSlug] });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        advanceEpochRef.current === callEpoch
      ) {
        setAdvanceBusy(false);
      }
    }
  }

  async function handleCancelAdvance(requestId: string) {
    if (advanceCancelId !== null || !advanceGateUnlocked || isReadOnly) return;
    const callScope = scopeRef.current;
    const callEpoch = advanceEpochRef.current;
    setAdvanceCancelId(requestId);
    setAdvanceError(null);
    setAdvanceSuccess(null);
    try {
      const outcome = await cancelHrSelfSalaryAdvance(buildAdvanceDeps(callScope), requestId);
      if (advanceEpochRef.current !== callEpoch || !isAdvanceGateUnlockedForScope(callScope)) {
        return;
      }
      if (!outcome.ok) {
        handleActionFailure(outcome, setAdvanceError, true);
        return;
      }
      setAdvanceSuccess(t('hr.tripsAdvance.advance.cancelledSuccess'));
      await qc.invalidateQueries({ queryKey: ['hr', 'salary-advance', serverUrl, orgSlug] });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        advanceEpochRef.current === callEpoch
      ) {
        setAdvanceCancelId(null);
      }
    }
  }

  const isRefreshing =
    (section === 'trips' && tripsQuery.isFetching && !tripsQuery.isPending) ||
    (section === 'expenses' && expensesQuery.isFetching && !expensesQuery.isPending) ||
    (section === 'advance' &&
      advanceGateUnlocked &&
      ((advanceListQuery.isFetching && !advanceListQuery.isPending) ||
        (advancePreviewQuery.isFetching && !advancePreviewQuery.isPending)));

  const advanceSummaryDisplay = useMemo(
    () => (advanceSummaryResult ? resolveSalaryAdvanceSummaryDisplay(advanceSummaryResult) : null),
    [advanceSummaryResult],
  );

  const preview = advancePreviewQuery.data ?? null;

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        !isReadOnly && (section !== 'advance' || advanceGateUnlocked) ? (
          <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
        ) : undefined
      }
    >
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.tripsAdvance.title')}</SectionHeading>
          <Body tone="muted">{t('hr.tripsAdvance.subtitle')}</Body>
        </View>
        {section !== 'advance' || advanceGateUnlocked ? (
          <SecondaryButton label={t('hr.tripsAdvance.refresh')} onPress={handleRefresh} disabled={isReadOnly} />
        ) : null}
      </View>

      {employeeEnded ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.tripsAdvance.employeeEnded')}</Body>
        </Banner>
      ) : null}

      {needsMfaStepUp ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : null}

      <View style={styles.actionsRow} accessibilityRole="tablist">
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.tripsAdvance.section.trips')}
          selected={section === 'trips'}
          onPress={() => handleSelectSection('trips')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.tripsAdvance.section.expenses')}
          selected={section === 'expenses'}
          onPress={() => handleSelectSection('expenses')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.staffExpenses.tabLabel')}
          selected={section === 'daily-expenses'}
          onPress={() => handleSelectSection('daily-expenses')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.tripsAdvance.section.advance')}
          selected={section === 'advance'}
          onPress={() => handleSelectSection('advance')}
        />
      </View>

      {section === 'daily-expenses' ? (
        <HrStaffExpenseSection
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          baseCurrency={currency}
          employeeStatus={employeeStatus}
          isActive={isActiveTab && section === 'daily-expenses'}
          isReadOnly={isReadOnly}
          refreshSignal={dailyExpenseRefreshSignal}
          onScopeRevoked={onScopeRevoked}
          onNeedsMfaStepUp={() => setNeedsMfaStepUp(true)}
          mediaPort={mediaPort}
          blobPort={blobPort}
        />
      ) : null}

      {section === 'trips' ? (
        <View style={{ gap: 12 }}>
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.tripsAdvance.trips.formHeading')}
            </Text>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.trips.destinationLabel')}
              </Text>
              <TextInput
                value={tripDestination}
                onChangeText={setTripDestination}
                editable={!tripBusy}
                maxLength={HR_TRIP_DESTINATION_MAX}
                placeholder={t('hr.tripsAdvance.trips.destinationPlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.trips.destinationLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.trips.startOnLabel')}
              </Text>
              <TextInput
                value={tripStartOn}
                onChangeText={setTripStartOn}
                editable={!tripBusy}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.trips.startOnLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.trips.endOnLabel')}
              </Text>
              <TextInput
                value={tripEndOn}
                onChangeText={setTripEndOn}
                editable={!tripBusy}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.trips.endOnLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.trips.allowanceLabel', { currency })}
              </Text>
              <TextInput
                value={tripAllowance}
                onChangeText={setTripAllowance}
                editable={!tripBusy}
                keyboardType="decimal-pad"
                placeholder={t('hr.tripsAdvance.trips.allowancePlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.trips.allowanceLabel', { currency })}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.trips.purposeLabel')}
              </Text>
              <TextInput
                value={tripPurpose}
                onChangeText={setTripPurpose}
                editable={!tripBusy}
                multiline
                maxLength={HR_TRIP_PURPOSE_MAX}
                placeholder={t('hr.tripsAdvance.trips.purposePlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.trips.purposeLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background, minHeight: 76 }]}
              />
            </View>

            {tripError ? (
              <Banner tone="danger">
                <Body tone="danger">{tripError}</Body>
              </Banner>
            ) : null}
            {tripSuccess ? (
              <Banner tone="info">
                <Body>{tripSuccess}</Body>
              </Banner>
            ) : null}

            <PrimaryButton
              label={tripBusy ? t('hr.tripsAdvance.trips.submittingBtn') : t('hr.tripsAdvance.trips.submitBtn')}
              busy={tripBusy}
              disabled={isReadOnly || employeeEnded}
              onPress={() => void handleSubmitTrip()}
            />
          </View>

          <SectionHeading>{t('hr.tripsAdvance.trips.listHeading')}</SectionHeading>

          {tripsQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.tripsAdvance.loading')} />
              <Body tone="muted">{t('hr.tripsAdvance.loading')}</Body>
            </View>
          ) : tripsQuery.isError && tripsQuery.error.message !== 'stale-session' ? (
            <Banner tone="danger">
              <Body tone="danger">
                {t(tripsAdvanceFailureMessageKey(tripsQuery.error.reason ?? 'refused'))}
              </Body>
              <SecondaryButton label={t('home.retry')} onPress={() => void tripsQuery.refetch()} />
            </Banner>
          ) : (tripsQuery.data?.items ?? []).length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">{t('hr.tripsAdvance.trips.listEmpty')}</Body>
            </Banner>
          ) : (
            (tripsQuery.data?.items ?? []).map((item) => {
              const overlaps = item.teammateOverlaps ?? [];
              const overlapNames = overlaps.map((o) => o.employeeName).join(', ');
              return (
                <View
                  key={item.id}
                  style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {item.destination ?? t('hr.tripsAdvance.section.trips')}
                    </Text>
                    <Badge
                      tone={workflowStatusBadgeTone(item.status)}
                      label={t(workflowStatusMessageKey(item.status))}
                    />
                  </View>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.tripsAdvance.trips.dateRange', {
                      start: formatDateShort(item.startOn, locale),
                      end: formatDateShort(item.endOn, locale),
                    })}
                  </Text>

                  <Text style={[styles.body, { color: palette.text }]}>
                    {t('hr.tripsAdvance.trips.allowanceValue', {
                      amount: formatHrMoney(item.estimatedAllowance, currency, locale),
                    })}
                  </Text>

                  {item.purpose ? <Body tone="muted">{item.purpose}</Body> : null}

                  {overlaps.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Badge
                        tone="warn"
                        label={t('hr.tripsAdvance.trips.overlapBadge', {
                          count: String(overlaps.length),
                        })}
                      />
                      {overlapNames ? (
                        <Text style={[styles.meta, { color: palette.warning }]}>
                          {t('hr.tripsAdvance.trips.overlapDetail', { names: overlapNames })}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  {item.decisionNote ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.trips.decisionNote', { note: item.decisionNote })}
                    </Text>
                  ) : null}

                  {item.canCancel ? (
                    <DangerButton
                      label={
                        tripCancelId === item.id
                          ? t('hr.tripsAdvance.trips.cancellingBtn')
                          : t('hr.tripsAdvance.trips.cancelBtn')
                      }
                      busy={tripCancelId === item.id}
                      disabled={isReadOnly || tripCancelId !== null}
                      onPress={() => void handleCancelTrip(item.id)}
                    />
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : null}

      {section === 'expenses' ? (
        <View style={{ gap: 12 }}>
          {expensesQuery.data ? (
            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.totalsHeading')}
              </Text>
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.tripsAdvance.expenses.totalDraft')}:{' '}
                  {formatHrMoney(expensesQuery.data.totals.draftTotal, currency, locale)}
                </Text>
                <Text style={[styles.meta, { color: palette.warning }]}>
                  {t('hr.tripsAdvance.expenses.totalSubmitted')}:{' '}
                  {formatHrMoney(expensesQuery.data.totals.submittedTotal, currency, locale)}
                </Text>
              </View>
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.success }]}>
                  {t('hr.tripsAdvance.expenses.totalApproved')}:{' '}
                  {formatHrMoney(expensesQuery.data.totals.approvedTotal, currency, locale)}
                </Text>
                <Text style={[styles.meta, { color: palette.danger }]}>
                  {t('hr.tripsAdvance.expenses.totalRejected')}:{' '}
                  {formatHrMoney(expensesQuery.data.totals.rejectedTotal, currency, locale)}
                </Text>
              </View>
            </View>
          ) : null}

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.tripsAdvance.expenses.ocrHeading')}
            </Text>
            <Body tone="muted">{t('hr.tripsAdvance.expenses.ocrPrivacyHint')}</Body>

            <View style={styles.actionsRow}>
              <SecondaryButton
                label={
                  ocrScanning
                    ? t('hr.tripsAdvance.expenses.scanningBtn')
                    : t('hr.tripsAdvance.expenses.captureCameraBtn')
                }
                busy={ocrScanning}
                disabled={isReadOnly || employeeEnded || expenseBusy !== null}
                onPress={() => void handleScanReceipt('camera')}
              />
              <SecondaryButton
                label={t('hr.tripsAdvance.expenses.pickLibraryBtn')}
                disabled={ocrScanning || isReadOnly || employeeEnded || expenseBusy !== null}
                onPress={() => void handleScanReceipt('library')}
              />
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

            {ocrResult ? (
              <Banner tone="warn">
                <Text style={[styles.cardTitle, { color: palette.warning }]}>
                  {t('hr.tripsAdvance.expenses.ocrBannerTitle')}
                </Text>
                <Body tone="warning">{t('hr.tripsAdvance.expenses.ocrBannerBody')}</Body>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.tripsAdvance.expenses.ocrDetectedMeta', {
                    filename: ocrResult.receiptMeta.filename,
                    size: formatFileSize(ocrResult.receiptMeta.sizeBytes),
                    fields: String(ocrResult.draft?.detectedFieldCount ?? 0),
                  })}
                </Text>
                {!ocrResult.available ? (
                  <Body tone="muted">{t('hr.tripsAdvance.expenses.ocrUnavailableHint')}</Body>
                ) : ocrResult.reason === 'no_embedded_text' ? (
                  <Body tone="muted">{t('hr.tripsAdvance.expenses.ocrNoTextHint')}</Body>
                ) : null}
                {ocrResult.draft && ocrAiReasonKey(ocrResult.draft.ai.reason) ? (
                  <Body tone="muted">{t(ocrAiReasonKey(ocrResult.draft.ai.reason)!)}</Body>
                ) : null}
                <SecondaryButton
                  label={t('hr.tripsAdvance.expenses.clearAttachmentBtn')}
                  disabled={expenseBusy !== null}
                  onPress={handleClearReceiptAttachment}
                />
              </Banner>
            ) : null}
          </View>

          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.tripsAdvance.expenses.formHeading')}
            </Text>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.tripSelectLabel')}
              </Text>
              {expensesQuery.isPending ? (
                <Body tone="muted">{t('hr.tripsAdvance.loading')}</Body>
              ) : approvedTrips.length === 0 && expensesQuery.isSuccess ? (
                <Banner tone="info">
                  <Body tone="muted">{t('hr.tripsAdvance.expenses.noApprovedTrips')}</Body>
                </Banner>
              ) : approvedTrips.length > 0 ? (
                <View style={styles.actionsRow}>
                  {approvedTrips.map((tr) => (
                    <ChoiceChip
                      key={tr.id}
                      label={t('hr.tripsAdvance.expenses.tripOptionLabel', {
                        destination: tr.destination ?? t('hr.tripsAdvance.section.trips'),
                        start: formatDateShort(tr.startOn, locale),
                        end: formatDateShort(tr.endOn, locale),
                      })}
                      selected={effectiveTripId === tr.id}
                      disabled={expenseBusy !== null}
                      onPress={() => setSelectedTripId(tr.id)}
                    />
                  ))}
                </View>
              ) : null}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.categoryLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {HR_TRIP_EXPENSE_CATEGORIES.map((cat) => (
                  <ChoiceChip
                    key={cat}
                    label={t(tripExpenseCategoryMessageKey(cat))}
                    selected={expenseCategory === cat}
                    disabled={expenseBusy !== null}
                    onPress={() => setExpenseCategory(cat)}
                  />
                ))}
              </View>
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.expenseOnLabel')}
              </Text>
              <TextInput
                value={expenseOn}
                onChangeText={setExpenseOn}
                editable={expenseBusy === null}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.expenses.expenseOnLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.amountLabel', { currency })}
              </Text>
              <TextInput
                value={expenseAmount}
                onChangeText={setExpenseAmount}
                editable={expenseBusy === null}
                keyboardType="decimal-pad"
                placeholder={t('hr.tripsAdvance.expenses.amountPlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.expenses.amountLabel', { currency })}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.vendorLabel')}
              </Text>
              <TextInput
                value={expenseVendor}
                onChangeText={setExpenseVendor}
                editable={expenseBusy === null}
                maxLength={HR_EXPENSE_VENDOR_MAX}
                placeholder={t('hr.tripsAdvance.expenses.vendorPlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.expenses.vendorLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.invoiceLabel')}
              </Text>
              <TextInput
                value={expenseInvoice}
                onChangeText={setExpenseInvoice}
                editable={expenseBusy === null}
                maxLength={HR_EXPENSE_INVOICE_MAX}
                placeholder={t('hr.tripsAdvance.expenses.invoicePlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.expenses.invoiceLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
              />
            </View>

            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('hr.tripsAdvance.expenses.descriptionLabel')}
              </Text>
              <TextInput
                value={expenseDescription}
                onChangeText={setExpenseDescription}
                editable={expenseBusy === null}
                multiline
                maxLength={HR_EXPENSE_DESCRIPTION_MAX}
                placeholder={t('hr.tripsAdvance.expenses.descriptionPlaceholder')}
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('hr.tripsAdvance.expenses.descriptionLabel')}
                style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background, minHeight: 68 }]}
              />
            </View>

            <SecondaryButton
              label={
                dupChecking
                  ? t('hr.tripsAdvance.expenses.checkingDuplicateBtn')
                  : t('hr.tripsAdvance.expenses.checkDuplicateBtn')
              }
              busy={dupChecking}
              disabled={isReadOnly || employeeEnded || expenseBusy !== null}
              onPress={() => void handleCheckDuplicate()}
            />

            {activeDupCheck ? (
              activeDupCheck.duplicateWarning ? (
                <Banner tone="warn">
                  <Text style={[styles.cardTitle, { color: palette.warning }]}>
                    {t('hr.tripsAdvance.expenses.duplicateWarningTitle', {
                      count: String(activeDupCheck.duplicateMatchCount),
                    })}
                  </Text>
                  {activeDupCheck.duplicateReasons.map((reason) => (
                    <Body key={reason} tone="warning">
                      {t(duplicateReasonKey(reason))}
                    </Body>
                  ))}
                  <CheckboxRow
                    label={t('hr.tripsAdvance.expenses.duplicateAckLabel')}
                    checked={dupAcknowledged}
                    disabled={expenseBusy !== null}
                    onToggle={() => setDupAcknowledged((prev) => !prev)}
                  />
                </Banner>
              ) : (
                <Banner tone="info">
                  <Body>{t('hr.tripsAdvance.expenses.duplicateClean')}</Body>
                </Banner>
              )
            ) : null}

            {expenseError ? (
              <Banner tone="danger">
                <Body tone="danger">{expenseError}</Body>
              </Banner>
            ) : null}
            {expenseSuccess ? (
              <Banner tone="info">
                <Body>{expenseSuccess}</Body>
              </Banner>
            ) : null}

            <View style={styles.actionsRow}>
              <View style={{ flex: 1 }}>
                <PrimaryButton
                  label={
                    expenseBusy === 'submit'
                      ? t('hr.tripsAdvance.expenses.submittingBtn')
                      : t('hr.tripsAdvance.expenses.submitBtn')
                  }
                  busy={expenseBusy === 'submit'}
                  disabled={
                    isReadOnly ||
                    employeeEnded ||
                    !effectiveTripId ||
                    expenseBusy !== null ||
                    Boolean(activeDupCheck?.duplicateWarning && !dupAcknowledged)
                  }
                  onPress={() => void handleSubmitExpense(false)}
                />
              </View>
              <View style={{ flex: 1 }}>
                <SecondaryButton
                  label={
                    expenseBusy === 'draft'
                      ? t('hr.tripsAdvance.expenses.submittingBtn')
                      : t('hr.tripsAdvance.expenses.saveDraftBtn')
                  }
                  busy={expenseBusy === 'draft'}
                  disabled={
                    isReadOnly ||
                    employeeEnded ||
                    !effectiveTripId ||
                    expenseBusy !== null ||
                    Boolean(activeDupCheck?.duplicateWarning && !dupAcknowledged)
                  }
                  onPress={() => void handleSubmitExpense(true)}
                />
              </View>
            </View>
          </View>

          <SectionHeading>{t('hr.tripsAdvance.expenses.listHeading')}</SectionHeading>

          {expensesQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.tripsAdvance.loading')} />
              <Body tone="muted">{t('hr.tripsAdvance.loading')}</Body>
            </View>
          ) : expensesQuery.isError && expensesQuery.error.message !== 'stale-session' ? (
            <Banner tone="danger">
              <Body tone="danger">
                {t(tripsAdvanceFailureMessageKey(expensesQuery.error.reason ?? 'refused'))}
              </Body>
              <SecondaryButton label={t('home.retry')} onPress={() => void expensesQuery.refetch()} />
            </Banner>
          ) : (expensesQuery.data?.items ?? []).length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">{t('hr.tripsAdvance.expenses.listEmpty')}</Body>
            </Banner>
          ) : (
            (expensesQuery.data?.items ?? []).map((item) => (
              <View
                key={item.id}
                style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
              >
                <View style={styles.row}>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatHrMoney(item.amount, currency, locale)}
                  </Text>
                  <Badge
                    tone={workflowStatusBadgeTone(item.status)}
                    label={t(workflowStatusMessageKey(item.status))}
                  />
                </View>

                <View style={styles.actionsRow}>
                  <Badge tone="info" label={t(tripExpenseCategoryMessageKey(item.category))} />
                  {item.ocrSuggested ? (
                    <Badge tone="info" label={t('hr.tripsAdvance.expenses.ocrBadge')} />
                  ) : null}
                  {item.duplicateWarning ? (
                    <Badge
                      tone="warn"
                      label={t('hr.tripsAdvance.expenses.duplicateBadge', {
                        count: String(item.duplicateMatchCount),
                      })}
                    />
                  ) : null}
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {[
                    item.tripDestination,
                    formatDateShort(item.expenseOn, locale),
                    item.vendorName,
                    item.invoiceNumber,
                  ]
                    .filter((part): part is string => Boolean(part && part.trim().length > 0))
                    .join(' · ')}
                </Text>

                {item.description ? <Body tone="muted">{item.description}</Body> : null}

                {item.settlementMode && item.settlementMonth ? (
                  <Text style={[styles.meta, { color: palette.success }]}>
                    {t('hr.tripsAdvance.expenses.settlementMeta', {
                      mode: t(
                        item.settlementMode === 'payroll'
                          ? 'hr.tripsAdvance.expenses.settlementModes.payroll'
                          : 'hr.tripsAdvance.expenses.settlementModes.voucher',
                      ),
                      month: item.settlementMonth,
                    })}
                  </Text>
                ) : null}

                {item.decisionNote ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.tripsAdvance.trips.decisionNote', { note: item.decisionNote })}
                  </Text>
                ) : null}

                {item.canSubmitDraft || item.canCancel ? (
                  <View style={styles.actionsRow}>
                    {item.canSubmitDraft ? (
                      <View style={{ flex: 1 }}>
                        <PrimaryButton
                          label={t('hr.tripsAdvance.expenses.submitDraftBtn')}
                          busy={expenseRowBusyId === item.id}
                          disabled={isReadOnly || expenseRowBusyId !== null}
                          onPress={() => void handleSubmitExpenseDraft(item.id)}
                        />
                      </View>
                    ) : null}
                    {item.canCancel ? (
                      <View style={{ flex: 1 }}>
                        <DangerButton
                          label={t('hr.tripsAdvance.expenses.cancelBtn')}
                          busy={expenseRowBusyId === item.id}
                          disabled={isReadOnly || expenseRowBusyId !== null}
                          onPress={() => void handleCancelExpense(item.id)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ))
          )}
        </View>
      ) : null}

      {section === 'advance' ? (
        !advanceGateUnlocked ? (
          <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.tripsAdvance.advance.gateTitle')}
            </Text>
            <Body>{t('hr.tripsAdvance.advance.gateLockedPlaceholder')}</Body>
            <Body tone="muted">{t('hr.tripsAdvance.advance.gatePrivacyHint')}</Body>

            {isReadOnly ? (
              <Banner tone="warn">
                <Body tone="warning">{t('hr.tripsAdvance.advance.gateOfflineHint')}</Body>
              </Banner>
            ) : null}

            {advanceGateState.lastError === 'biometric-cancelled' ? (
              <Banner tone="warn">
                <Body tone="warning">{t('hr.tripsAdvance.advance.gateCancelled')}</Body>
              </Banner>
            ) : advanceGateState.lastError === 'no-device-lock' ? (
              <Banner tone="danger">
                <Body tone="danger">{t('hr.tripsAdvance.advance.gateNoDeviceLock')}</Body>
              </Banner>
            ) : advanceGateState.lastError === 'biometric-error' ? (
              <Banner tone="danger">
                <Body tone="danger">{t('hr.tripsAdvance.advance.gateError')}</Body>
              </Banner>
            ) : null}

            <PrimaryButton
              label={
                advanceGateState.status === 'unlocking'
                  ? t('hr.tripsAdvance.advance.gateUnlockingBtn')
                  : t('hr.tripsAdvance.advance.gateUnlockBtn')
              }
              busy={advanceGateState.status === 'unlocking'}
              disabled={isReadOnly || !isAppActive}
              onPress={() => void handleUnlockAdvance()}
            />
          </View>
        ) : (
          <View style={{ gap: 12 }}>
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={t('hr.tripsAdvance.advance.hideBtn')}
                onPress={handleHideAdvance}
              />
            </View>

            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.tripsAdvance.advance.formHeading')}
              </Text>

              <View style={styles.row}>
                <SecondaryButton
                  label="<"
                  accessibilityLabel={t('hr.tripsAdvance.advance.prevMonthA11y')}
                  disabled={advanceBusy}
                  onPress={() => setAdvanceMonth((m) => stepYearMonth(m, -1))}
                />
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {t('hr.tripsAdvance.advance.monthLabel', { month: advanceMonth })}
                </Text>
                <SecondaryButton
                  label=">"
                  accessibilityLabel={t('hr.tripsAdvance.advance.nextMonthA11y')}
                  disabled={advanceBusy}
                  onPress={() => setAdvanceMonth((m) => stepYearMonth(m, 1))}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.tripsAdvance.advance.amountLabel', { currency })}
                </Text>
                <TextInput
                  value={advanceAmount}
                  onChangeText={setAdvanceAmount}
                  editable={!advanceBusy}
                  keyboardType="decimal-pad"
                  placeholder={t('hr.tripsAdvance.advance.amountPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.tripsAdvance.advance.amountLabel', { currency })}
                  style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background }]}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.tripsAdvance.advance.reasonKindLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {HR_SALARY_ADVANCE_REASON_KINDS.map((kind) => (
                    <ChoiceChip
                      key={kind}
                      label={t(
                        kind === 'civic_duty'
                          ? 'hr.tripsAdvance.advance.reasonKinds.civic_duty'
                          : 'hr.tripsAdvance.advance.reasonKinds.general',
                      )}
                      selected={advanceReasonKind === kind}
                      disabled={advanceBusy}
                      onPress={() => setAdvanceReasonKind(kind)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.tripsAdvance.advance.installmentsLabel', {
                    months: String(advanceInstallments),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  <SecondaryButton
                    label="-"
                    accessibilityLabel={t('hr.tripsAdvance.advance.installmentsDecA11y')}
                    disabled={advanceBusy || advanceInstallments <= HR_ADVANCE_INSTALLMENT_MIN}
                    onPress={() =>
                      setAdvanceInstallments((n) => Math.max(HR_ADVANCE_INSTALLMENT_MIN, n - 1))
                    }
                  />
                  {QUICK_INSTALLMENT_OPTIONS.map((opt) => (
                    <ChoiceChip
                      key={opt}
                      label={t('hr.tripsAdvance.advance.installmentsUnit', {
                        months: String(opt),
                      })}
                      selected={advanceInstallments === opt}
                      disabled={advanceBusy}
                      onPress={() => setAdvanceInstallments(opt)}
                    />
                  ))}
                  <SecondaryButton
                    label="+"
                    accessibilityLabel={t('hr.tripsAdvance.advance.installmentsIncA11y')}
                    disabled={advanceBusy || advanceInstallments >= HR_ADVANCE_INSTALLMENT_MAX}
                    onPress={() =>
                      setAdvanceInstallments((n) => Math.min(HR_ADVANCE_INSTALLMENT_MAX, n + 1))
                    }
                  />
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.tripsAdvance.advance.reasonLabel')}
                </Text>
                <TextInput
                  value={advanceReason}
                  onChangeText={setAdvanceReason}
                  editable={!advanceBusy}
                  multiline
                  maxLength={HR_ADVANCE_REASON_MAX}
                  placeholder={t('hr.tripsAdvance.advance.reasonPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.tripsAdvance.advance.reasonLabel')}
                  style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.background, minHeight: 72 }]}
                />
              </View>

              {advanceGuard.showCapOverrideNote ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.warning }]}>
                    {t('hr.tripsAdvance.advance.overrideNoteLabel')}
                  </Text>
                  <TextInput
                    value={advanceCapOverrideNote}
                    onChangeText={setAdvanceCapOverrideNote}
                    editable={!advanceBusy}
                    multiline
                    maxLength={HR_ADVANCE_CAP_OVERRIDE_MAX}
                    placeholder={t('hr.tripsAdvance.advance.overrideNotePlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('hr.tripsAdvance.advance.overrideNoteLabel')}
                    style={[styles.input, { borderColor: palette.warning, color: palette.text, backgroundColor: palette.background, minHeight: 64 }]}
                  />
                </View>
              ) : null}

              {advanceError ? (
                <Banner tone="danger">
                  <Body tone="danger">{advanceError}</Body>
                </Banner>
              ) : null}
              {advanceSuccess ? (
                <Banner tone="info">
                  <Body>{advanceSuccess}</Body>
                </Banner>
              ) : null}

              <PrimaryButton
                label={
                  advanceBusy
                    ? t('hr.tripsAdvance.advance.submittingBtn')
                    : t('hr.tripsAdvance.advance.submitBtn')
                }
                busy={advanceBusy}
                disabled={!advanceGuard.canSubmit}
                onPress={() => void handleSubmitAdvance()}
              />
            </View>

            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.tripsAdvance.advance.previewHeading')}
              </Text>

              {!advancePreviewValid ? (
                <Banner tone="danger">
                  <Body tone="danger">
                    {t(
                      !isValidYearMonth(advanceMonth)
                        ? 'hr.tripsAdvance.error.invalidMonth'
                        : 'hr.tripsAdvance.error.invalidAmount',
                    )}
                  </Body>
                </Banner>
              ) : advanceAmountDebouncing || advancePreviewQuery.isLoading ? (
                <View style={{ paddingVertical: 12, alignItems: 'center', gap: 6 }}>
                  <ActivityIndicator accessibilityLabel={t('hr.tripsAdvance.advance.previewLoading')} />
                  <Body tone="muted">{t('hr.tripsAdvance.advance.previewLoading')}</Body>
                </View>
              ) : advancePreviewQuery.isError && advancePreviewQuery.error.message !== 'stale-session' ? (
                <Banner tone="danger">
                  <Body tone="danger">
                    {t(tripsAdvanceFailureMessageKey(advancePreviewQuery.error.reason ?? 'refused'))}
                  </Body>
                  <SecondaryButton
                    label={t('home.retry')}
                    onPress={() => void advancePreviewQuery.refetch()}
                  />
                </Banner>
              ) : preview ? (
                <View style={{ gap: 6 }}>
                  {preview.payrollRunLocked ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t('hr.tripsAdvance.advance.warnPayrollLocked', { month: preview.month })}
                      </Body>
                    </Banner>
                  ) : null}

                  {preview.lockedInstallmentMonths.length > 0 ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t('hr.tripsAdvance.advance.warnLockedInstallments', {
                          months: preview.lockedInstallmentMonths.join(', '),
                        })}
                      </Body>
                    </Banner>
                  ) : null}

                  {preview.blockedByCap ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t('hr.tripsAdvance.advance.warnBlockedByCap', {
                          max: formatHrMoney(preview.statutoryMaxAmount, currency, locale),
                        })}
                      </Body>
                    </Banner>
                  ) : preview.exceedsStatutoryCap ? (
                    <Banner tone="warn">
                      <Body tone="warning">
                        {t('hr.tripsAdvance.advance.warnExceedsCapWarnMode', {
                          max: formatHrMoney(preview.statutoryMaxAmount, currency, locale),
                        })}
                      </Body>
                    </Banner>
                  ) : null}

                  {preview.exceedsEarnedWage ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('hr.tripsAdvance.advance.warnExceedsEarned')}</Body>
                    </Banner>
                  ) : null}

                  {preview.netBelowZero ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('hr.tripsAdvance.advance.warnNetBelowZero')}</Body>
                    </Banner>
                  ) : null}

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewBaseWage')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.baseWage, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewSalaryBasis')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.monthlySalaryBasis, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewCapPercent', {
                        percent: preview.capPolicyPercent,
                      })}
                    </Text>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {formatHrMoney(preview.statutoryMaxAmount, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewEarnedWage', {
                        earned: preview.earnedDays,
                        standard: preview.standardWorkingDays,
                      })}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.earnedSalaryEstimate, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewActiveBalance')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.activeUnOffsetBalance, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewHeadroom')}
                    </Text>
                    <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                      {formatHrMoney(preview.remainingCapHeadroom, currency, locale)}
                    </Text>
                  </View>

                  <View style={[styles.divider, { backgroundColor: palette.border }]} />

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewEstimatedGross')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.estimatedGross, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewNetBefore')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text }]}>
                      {formatHrMoney(preview.estimatedNetBeforeAdvance, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewFirstInstallment')}
                    </Text>
                    <Text style={[styles.body, { color: palette.warning }]}>
                      {formatHrMoney(preview.firstInstallmentAmount, currency, locale)}
                    </Text>
                  </View>

                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.advance.previewNetAfter')}
                    </Text>
                    <Text
                      style={[
                        styles.amount,
                        { color: preview.netBelowZero ? palette.danger : palette.text },
                      ]}
                    >
                      {formatHrMoney(preview.estimatedNetAfterFirstInstallment, currency, locale)}
                    </Text>
                  </View>

                  {preview.installmentSchedule.length > 0 ? (
                    <View style={{ gap: 4, marginTop: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.tripsAdvance.advance.scheduleHeading')}
                      </Text>
                      {preview.installmentSchedule.map((row) => (
                        <Text key={row.installmentNo} style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.tripsAdvance.advance.scheduleRow', {
                            no: String(row.installmentNo),
                            month: row.month,
                            amount: formatHrMoney(row.amount, currency, locale),
                          })}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>

            <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.tripsAdvance.advance.lyHeading')}
              </Text>
              <SecondaryButton
                label={
                  advanceSummaryLoading
                    ? t('hr.tripsAdvance.advance.lyBusyBtn')
                    : t('hr.tripsAdvance.advance.lyBtn')
                }
                busy={advanceSummaryLoading}
                disabled={isReadOnly || !advancePreviewValid}
                onPress={() => void handleExplainAdvance()}
              />

              {advanceSummaryError ? (
                <Banner tone="danger">
                  <Body tone="danger">{advanceSummaryError}</Body>
                </Banner>
              ) : null}

              {advanceSummaryDisplay ? (
                <Banner tone="info">
                  <View style={styles.actionsRow}>
                    <Badge
                      tone={advanceSummaryDisplay.usedAi ? 'info' : 'warn'}
                      label={t(
                        advanceSummaryDisplay.usedAi
                          ? 'hr.tripsAdvance.advance.lyDraftBadge'
                          : 'hr.tripsAdvance.advance.lyDeterministicBadge',
                      )}
                    />
                    <Badge
                      tone="info"
                      label={t(advanceSummaryStatusKey(advanceSummaryDisplay.status))}
                    />
                  </View>
                  <Body>{advanceSummaryDisplay.text}</Body>
                  {advanceSummaryDisplay.highlights.map((line, index) => (
                    <Text key={`${index}-${line}`} style={[styles.meta, { color: palette.muted }]}>
                      {'- '}
                      {line}
                    </Text>
                  ))}
                  <Body tone="muted">{t('hr.tripsAdvance.advance.lyDisclaimer')}</Body>
                </Banner>
              ) : null}
            </View>

            <SectionHeading>{t('hr.tripsAdvance.advance.listHeading')}</SectionHeading>

            {advanceListQuery.isPending ? (
              <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
                <ActivityIndicator accessibilityLabel={t('hr.tripsAdvance.loading')} />
                <Body tone="muted">{t('hr.tripsAdvance.loading')}</Body>
              </View>
            ) : advanceListQuery.isError && advanceListQuery.error.message !== 'stale-session' ? (
              <Banner tone="danger">
                <Body tone="danger">
                  {t(tripsAdvanceFailureMessageKey(advanceListQuery.error.reason ?? 'refused'))}
                </Body>
                <SecondaryButton
                  label={t('home.retry')}
                  onPress={() => void advanceListQuery.refetch()}
                />
              </Banner>
            ) : (advanceListQuery.data?.items ?? []).length === 0 ? (
              <Banner tone="info">
                <Body tone="muted">{t('hr.tripsAdvance.advance.listEmpty')}</Body>
              </Banner>
            ) : (
              (advanceListQuery.data?.items ?? []).map((item) => (
                <View
                  key={item.id}
                  style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {formatHrMoney(item.amount, currency, locale)}
                    </Text>
                    <Badge
                      tone={workflowStatusBadgeTone(item.status)}
                      label={t(workflowStatusMessageKey(item.status))}
                    />
                  </View>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.tripsAdvance.advance.itemMeta', {
                      month: item.month,
                      installments: String(item.installmentMonths ?? 1),
                    })}
                  </Text>

                  {item.capWarning ? (
                    <Badge tone="warn" label={t('hr.tripsAdvance.advance.capWarningBadge')} />
                  ) : null}

                  {item.reason ? <Body tone="muted">{item.reason}</Body> : null}

                  {item.decisionNote ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.tripsAdvance.trips.decisionNote', { note: item.decisionNote })}
                    </Text>
                  ) : null}

                  {item.canCancel ? (
                    <DangerButton
                      label={
                        advanceCancelId === item.id
                          ? t('hr.tripsAdvance.trips.cancellingBtn')
                          : t('hr.tripsAdvance.advance.cancelBtn')
                      }
                      busy={advanceCancelId === item.id}
                      disabled={isReadOnly || advanceCancelId !== null}
                      onPress={() => void handleCancelAdvance(item.id)}
                    />
                  ) : null}
                </View>
              ))
            )}
          </View>
        )
      ) : null}
    </ScrollView>
  );
}
