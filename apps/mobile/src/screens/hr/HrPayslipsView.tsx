// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR biometric-protected Payslip Viewer, receipts (markViewed/confirm/dispute),
// MoM variance + 03/TNCN summary, explicit Hide control, and zero-PII Ly explainers (issue #9481).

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
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  formatDateTimeShort,
  isPositiveMoney,
  isZeroMoney,
  type Locale,
} from '../approvals/format.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  type HrLocalizationPack,
} from './currency.ts';
import {
  createPayslipGate,
  purgePayslipQueries,
} from './payslip-gate.ts';
import {
  confirmHrPayslipReceipt,
  disputeHrPayslipReceipt,
  explainHrSelfPayslip,
  explainHrSelfPayslipVariance,
  loadHrSelfHub,
  loadHrSelfHubAiStatus,
  loadHrSelfPayslipDetail,
  loadHrSelfPayslipReceipts,
  loadHrSelfPayslipsList,
  markHrPayslipViewed,
} from './payslips-actions.ts';
import {
  buildDeterministicPayslipSummary,
  buildDeterministicVarianceFallback,
  buildTaxYearChoices,
  deltaTone,
  extractPayslipBreakdownView,
  formatSignedPercent,
  formatSignedVndDelta,
  getVisibleVarianceComponentRows,
  HR_PAYSLIP_DISPUTE_REASON_MAX,
  payslipFailureMessageKey,
  resolveGlobalPayslipDeductions,
  resolvePayslipsSectionPacks,
  varianceDriverMessageKey,
  type HrCoworkerPayslipExplainResult,
  type HrPayslipDetail,
  type HrSelfHubAiStatus,
  type HrSelfHubReadResult,
  type HrSelfPayslipReceipt,
  type HrSelfPayslipSummary,
  type HrSelfPayslipVarianceExplainResult,
  type PayslipActionFailureReason,
} from './payslips-model.ts';

interface HrPayslipsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
  localAuth?: LocalAuthPort;
}

type QueryError = Error & { reason?: PayslipActionFailureReason };

function receiptBadgeTone(
  status: HrSelfPayslipReceipt['status'],
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'confirmed') return 'success';
  if (status === 'disputed') return 'danger';
  if (status === 'viewed') return 'info';
  return 'warn';
}

function payslipStatusTone(
  status: HrSelfPayslipSummary['status'],
): 'info' | 'warn' | 'danger' | 'success' {
  if (status === 'paid' || status === 'closed') return 'success';
  if (status === 'approved') return 'info';
  return 'warn';
}

function receiptStatusKey(status: HrSelfPayslipReceipt['status']): MessageKey {
  switch (status) {
    case 'published':
      return 'hr.payslips.receiptStatus.published';
    case 'viewed':
      return 'hr.payslips.receiptStatus.viewed';
    case 'confirmed':
      return 'hr.payslips.receiptStatus.confirmed';
    case 'disputed':
      return 'hr.payslips.receiptStatus.disputed';
  }
}

function payslipStatusKey(status: HrSelfPayslipSummary['status']): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.payslips.status.draft';
    case 'approved':
      return 'hr.payslips.status.approved';
    case 'paid':
      return 'hr.payslips.status.paid';
    case 'closed':
      return 'hr.payslips.status.closed';
  }
}

function dayKindKey(dayKind: 'normal_day' | 'weekly_rest_day' | 'holiday'): MessageKey {
  switch (dayKind) {
    case 'normal_day':
      return 'hr.payslips.detail.dayKind.normal_day';
    case 'weekly_rest_day':
      return 'hr.payslips.detail.dayKind.weekly_rest_day';
    case 'holiday':
      return 'hr.payslips.detail.dayKind.holiday';
  }
}

function fundKey(
  fund: 'retirement_death' | 'sickness_maternity' | 'work_accident' | 'health' | 'unemployment',
): MessageKey {
  switch (fund) {
    case 'retirement_death':
      return 'hr.payslips.detail.fund.retirement_death';
    case 'sickness_maternity':
      return 'hr.payslips.detail.fund.sickness_maternity';
    case 'work_accident':
      return 'hr.payslips.detail.fund.work_accident';
    case 'health':
      return 'hr.payslips.detail.fund.health';
    case 'unemployment':
      return 'hr.payslips.detail.fund.unemployment';
  }
}

function pitEligibilityKey(
  status: NonNullable<HrSelfHubReadResult['pitSummary']>['eligibilityStatus'],
): MessageKey | null {
  switch (status) {
    case 'eligible':
      return 'hr.payslips.pit.eligibility.eligible';
    case 'ineligible_mid_year':
      return 'hr.payslips.pit.eligibility.ineligible_mid_year';
    case 'ineligible_multi_income':
      return 'hr.payslips.pit.eligibility.ineligible_multi_income';
    case 'ineligible_ended':
      return 'hr.payslips.pit.eligibility.ineligible_ended';
    case 'ineligible_flat_tax':
      return 'hr.payslips.pit.eligibility.ineligible_flat_tax';
    case 'unverified':
      return 'hr.payslips.pit.eligibility.unverified';
    default:
      return null;
  }
}

function pitAuthStatusKey(
  status: NonNullable<HrSelfHubReadResult['pitSummary']>['authorizationStatus'],
): MessageKey {
  switch (status) {
    case 'not_requested':
      return 'hr.payslips.pit.authStatuses.not_requested';
    case 'pending_employee':
      return 'hr.payslips.pit.authStatuses.pending_employee';
    case 'pending_sign':
      return 'hr.payslips.pit.authStatuses.pending_sign';
    case 'authorized':
      return 'hr.payslips.pit.authStatuses.authorized';
    case 'declined':
      return 'hr.payslips.pit.authStatuses.declined';
    case 'not_applicable':
      return 'hr.payslips.pit.authStatuses.not_applicable';
    default:
      return 'hr.payslips.pit.authNotRecorded';
  }
}

function aiModeKey(ai: HrSelfPayslipVarianceExplainResult['ai']): MessageKey {
  switch (ai) {
    case 'used':
      return 'hr.payslips.variance.aiModes.used';
    case 'off':
      return 'hr.payslips.variance.aiModes.off';
    case 'over_budget':
      return 'hr.payslips.variance.aiModes.over_budget';
    case 'error':
      return 'hr.payslips.variance.aiModes.error';
  }
}

function payslipExplainStateKey(
  ai: HrCoworkerPayslipExplainResult['ai'],
): MessageKey | null {
  switch (ai) {
    case 'off':
      return 'hr.payslips.explain.lyState.off';
    case 'busy':
      return 'hr.payslips.explain.lyState.busy';
    case 'budget':
      return 'hr.payslips.explain.lyState.budget';
    case 'failed':
      return 'hr.payslips.explain.lyState.failed';
    default:
      return null;
  }
}

export function HrPayslipsView(props: HrPayslipsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isActive,
    isReadOnly,
    headerContent,
    onScopeRevoked,
    localAuth = deviceLocalAuth,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const taxYearChoices = useMemo(() => buildTaxYearChoices(), []);
  const [taxYear, setTaxYear] = useState<number>(() => taxYearChoices[0] ?? 2026);
  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isBackgrounded = appPhase === 'background';
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [receiptBusy, setReceiptBusy] = useState<{
    lineId: string;
    receiptId: string;
    mode: 'confirm' | 'dispute';
  } | null>(null);
  const [receiptFeedback, setReceiptFeedback] = useState<{
    lineId: string;
    receiptId: string;
    tone: 'success' | 'error';
    message: string;
  } | null>(null);
  const [varianceExpanded, setVarianceExpanded] = useState(false);
  const [explainingPayslipLineId, setExplainingPayslipLineId] = useState<string | null>(null);
  const [payslipExplainResult, setPayslipExplainResult] = useState<{
    lineId: string;
    data: HrCoworkerPayslipExplainResult;
  } | null>(null);
  const [payslipExplainError, setPayslipExplainError] = useState<string | null>(null);
  const [explainingVariance, setExplainingVariance] = useState(false);
  const [varianceExplainState, setVarianceExplainState] = useState<{
    taxYear: number;
    data: HrSelfPayslipVarianceExplainResult;
  } | null>(null);
  const [varianceExplainError, setVarianceExplainError] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isBackgroundedRef = useRef(isBackgrounded);
  isBackgroundedRef.current = isBackgrounded;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const localAuthRef = useRef(localAuth);
  localAuthRef.current = localAuth;
  const markedViewedRef = useRef<Set<string>>(new Set());
  const requestEpochRef = useRef(0);
  const effectiveLineIdRef = useRef<string | null>(null);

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

  const clearSensitiveUiState = useCallback(() => {
    requestEpochRef.current += 1;
    markedViewedRef.current.clear();
    setSelectedLineId(null);
    setDisputeOpen(false);
    setDisputeReason('');
    setReceiptBusy(null);
    setReceiptFeedback(null);
    setVarianceExpanded(false);
    setExplainingPayslipLineId(null);
    setPayslipExplainResult(null);
    setPayslipExplainError(null);
    setExplainingVariance(false);
    setVarianceExplainState(null);
    setVarianceExplainError(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
  }, []);

  const gate = useMemo(
    () =>
      createPayslipGate({
        authenticate: (prompt) => localAuthRef.current.authenticate(prompt),
        level: () => localAuthRef.current.level(),
        purgeQueries: () => purgePayslipQueries(qc),
        isScopeActive: () =>
          mountedRef.current &&
          isActiveRef.current &&
          !isBackgroundedRef.current &&
          isTenantScopeCurrent(),
      }),
    [qc, isTenantScopeCurrent],
  );

  const gateState = useSyncExternalStore(gate.subscribe, gate.snapshot, gate.snapshot);

  const isGateUnlockedForScope = useCallback(
    (expectedScope: string): boolean => {
      const snap = gate.snapshot();
      return (
        mountedRef.current &&
        scopeRef.current === expectedScope &&
        isActiveRef.current &&
        isAppActiveRef.current &&
        snap.status === 'unlocked' &&
        snap.scopeKey === expectedScope &&
        isTenantScopeCurrent()
      );
    },
    [gate, isTenantScopeCurrent],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      gate.lock('tab-leave');
    };
  }, [gate]);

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
        gate.lock('app-background');
        clearSensitiveUiState();
      } else if (nextPhase === 'inactive' && gate.snapshot().status === 'unlocked') {
        gate.lock('app-background');
        clearSensitiveUiState();
      }
    });
    return () => subscription.remove();
  }, [gate, clearSensitiveUiState]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        gate.lock('session-inactive');
        clearSensitiveUiState();
      }
    });
  }, [gate, isTenantScopeCurrent, clearSensitiveUiState]);

  useEffect(() => {
    gate.syncContext({
      scopeKey: currentScope,
      isActiveTab: isActive,
      isAppActive,
      isBackgrounded,
      isSessionActive: isTenantScopeCurrent(),
    });
    if (!isActive || isBackgrounded || (!isAppActive && gate.snapshot().status !== 'unlocking') || !isTenantScopeCurrent()) {
      clearSensitiveUiState();
    }
  }, [
    gate,
    currentScope,
    isActive,
    isAppActive,
    isBackgrounded,
    isReadOnly,
    isTenantScopeCurrent,
    clearSensitiveUiState,
  ]);

  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      gate.lock('org-switch');
      clearSensitiveUiState();
    }
  }, [gate, currentScope, clearSensitiveUiState]);

  const gateUnlocked =
    gateState.status === 'unlocked' &&
    gateState.scopeKey === currentScope &&
    isActive &&
    isAppActive &&
    !isReadOnly;

  const payslipsQueryKey = useMemo(
    () => ['hr', 'payslips', 'list', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const receiptsQueryKey = useMemo(
    () => ['hr', 'payslips', 'receipts', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );
  const hubQueryKey = useMemo(
    () => ['hr', 'hub', 'read', serverUrl, orgSlug, userId ?? '', taxYear] as const,
    [serverUrl, orgSlug, userId, taxYear],
  );
  const aiStatusQueryKey = useMemo(
    () => ['hr', 'hub', 'aiStatus', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  function buildDeps(expectedScope: string) {
    return {
      client,
      isOffline: isReadOnly,
      isGateUnlocked: () => isGateUnlockedForScope(expectedScope),
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    };
  }

  function handleMutationFailure(
    outcome: { ok: false; reason: PayslipActionFailureReason },
    onMessage?: (msg: string) => void,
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
      gate.lock('session-inactive');
      clearSensitiveUiState();
      onScopeRevoked?.(outcome.reason);
      return;
    }
    onMessage?.(t(payslipFailureMessageKey(outcome.reason)));
  }

  function handleQueryFailure(
    outcome: { ok: false; reason: PayslipActionFailureReason; message?: string },
  ): never {
    handleMutationFailure(outcome);
    throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
  }

  const payslipsQuery = useQuery<HrSelfPayslipSummary[], QueryError>({
    queryKey: payslipsQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfPayslipsList(buildDeps(expectedScope));
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryFailure(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const receiptsQuery = useQuery<HrSelfPayslipReceipt[], QueryError>({
    queryKey: receiptsQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfPayslipReceipts(buildDeps(expectedScope));
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryFailure(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const hubQuery = useQuery<HrSelfHubReadResult, QueryError>({
    queryKey: hubQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfHub(buildDeps(expectedScope), taxYear);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryFailure(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const aiStatusQuery = useQuery<HrSelfHubAiStatus, QueryError>({
    queryKey: aiStatusQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfHubAiStatus(buildDeps(expectedScope));
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryFailure(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked,
    retry: false,
    staleTime: 30_000,
    gcTime: 0,
  });

  const payslips = payslipsQuery.data ?? [];
  const effectiveLineId = useMemo(() => {
    if (!gateUnlocked || payslips.length === 0) return null;
    if (selectedLineId && payslips.some((item) => item.lineId === selectedLineId)) {
      return selectedLineId;
    }
    return payslips[0]?.lineId ?? null;
  }, [gateUnlocked, payslips, selectedLineId]);
  effectiveLineIdRef.current = effectiveLineId;

  const detailQueryKey = useMemo(
    () =>
      ['hr', 'payslips', 'detail', serverUrl, orgSlug, userId ?? '', effectiveLineId ?? ''] as const,
    [serverUrl, orgSlug, userId, effectiveLineId],
  );

  const detailQuery = useQuery<HrPayslipDetail, QueryError>({
    queryKey: detailQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!effectiveLineId || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfPayslipDetail(buildDeps(expectedScope), effectiveLineId);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryFailure(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && effectiveLineId !== null,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const receiptsByRunId = useMemo(() => {
    const map = new Map<string, HrSelfPayslipReceipt>();
    for (const item of receiptsQuery.data ?? []) {
      map.set(item.runId, item);
    }
    return map;
  }, [receiptsQuery.data]);

  const activeDetail = detailQuery.data ?? null;
  const activeReceipt = activeDetail ? (receiptsByRunId.get(activeDetail.runId) ?? null) : null;

  useEffect(() => {
    if (!gateUnlocked || !activeDetail || !activeReceipt) return;
    if (activeReceipt.status !== 'published') return;
    if (markedViewedRef.current.has(activeReceipt.id)) return;

    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    const receiptId = activeReceipt.id;
    markedViewedRef.current.add(receiptId);
    void markHrPayslipViewed(
      {
        client,
        isOffline: isReadOnly,
        isGateUnlocked: () => isGateUnlockedForScope(callScope),
        onKernelError: (err) => void session.reportKernelError(err),
      },
      receiptId,
    ).then((outcome) => {
      if (!outcome.ok && outcome.reason !== 'not-found' && outcome.reason !== 'receipt-invalid-state') {
        markedViewedRef.current.delete(receiptId);
      }
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      void qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'receipts', serverUrl, orgSlug] });
      void qc.invalidateQueries({ queryKey: ['hr', 'hub', 'read', serverUrl, orgSlug] });
    });
  }, [
    gateUnlocked,
    activeDetail,
    activeReceipt,
    client,
    isReadOnly,
    isGateUnlockedForScope,
    qc,
    serverUrl,
    orgSlug,
  ]);

  async function handleUnlock() {
    if (isReadOnly || !isActive || !isAppActive || gateState.status === 'unlocking') return;
    setReceiptFeedback(null);
    setMfaFeedback(null);
    await gate.unlock(currentScope, t('hr.payslips.gate.prompt'));
  }

  function handleHidePayslips() {
    gate.lock('user-hide');
    clearSensitiveUiState();
  }

  function handleRefresh() {
    if (!gateUnlocked || isReadOnly) return;
    setReceiptFeedback(null);
    setMfaFeedback(null);
    void payslipsQuery.refetch();
    void receiptsQuery.refetch();
    void hubQuery.refetch();
    void aiStatusQuery.refetch();
    if (effectiveLineId) {
      void detailQuery.refetch();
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
      setReceiptFeedback(null);
      if (gate.snapshot().status !== 'unlocked' || gate.snapshot().scopeKey !== callScope) {
        const unlocked = await gate.unlock(callScope, t('hr.payslips.gate.prompt'));
        if (!unlocked.ok) return;
      }
      if (!isGateUnlockedForScope(callScope)) return;
      await qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'list', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'receipts', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'detail', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'hub', 'read', serverUrl, orgSlug] });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  async function handleConfirmReceipt(receipt: HrSelfPayslipReceipt, lineId: string) {
    if (receiptBusy !== null || !gateUnlocked || isReadOnly) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    setReceiptBusy({ lineId, receiptId: receipt.id, mode: 'confirm' });
    setReceiptFeedback(null);
    try {
      const outcome = await confirmHrPayslipReceipt(buildDeps(callScope), receipt.id);
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome, (message) =>
          setReceiptFeedback({ lineId, receiptId: receipt.id, tone: 'error', message }),
        );
        return;
      }
      if (effectiveLineIdRef.current === lineId) {
        setDisputeOpen(false);
        setDisputeReason('');
      }
      setReceiptFeedback({
        lineId,
        receiptId: receipt.id,
        tone: 'success',
        message: t('hr.payslips.receipt.confirmedSuccess'),
      });
      await qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'receipts', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'hub', 'read', serverUrl, orgSlug] });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        requestEpochRef.current === callEpoch
      ) {
        setReceiptBusy(null);
      }
    }
  }

  async function handleDisputeReceipt(receipt: HrSelfPayslipReceipt, lineId: string) {
    if (receiptBusy !== null || !gateUnlocked || isReadOnly) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    setReceiptBusy({ lineId, receiptId: receipt.id, mode: 'dispute' });
    setReceiptFeedback(null);
    try {
      const outcome = await disputeHrPayslipReceipt(buildDeps(callScope), {
        receiptId: receipt.id,
        reason: disputeReason,
      });
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome, (message) =>
          setReceiptFeedback({ lineId, receiptId: receipt.id, tone: 'error', message }),
        );
        return;
      }
      if (effectiveLineIdRef.current === lineId) {
        setDisputeOpen(false);
        setDisputeReason('');
      }
      setReceiptFeedback({
        lineId,
        receiptId: receipt.id,
        tone: 'success',
        message: t('hr.payslips.receipt.disputedSuccess'),
      });
      await qc.invalidateQueries({ queryKey: ['hr', 'payslips', 'receipts', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: ['hr', 'hub', 'read', serverUrl, orgSlug] });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        requestEpochRef.current === callEpoch
      ) {
        setReceiptBusy(null);
      }
    }
  }

  async function handleExplainPayslip(lineId: string) {
    if (explainingPayslipLineId !== null || !gateUnlocked || isReadOnly) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    setExplainingPayslipLineId(lineId);
    setPayslipExplainError(null);
    try {
      const outcome = await explainHrSelfPayslip(buildDeps(callScope), {
        lineId,
        lang: locale,
      });
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome, setPayslipExplainError);
        return;
      }
      setPayslipExplainResult({ lineId, data: outcome.value });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        requestEpochRef.current === callEpoch
      ) {
        setExplainingPayslipLineId(null);
      }
    }
  }

  async function handleExplainVariance() {
    if (explainingVariance || !gateUnlocked || isReadOnly) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    const targetYear = taxYear;
    setExplainingVariance(true);
    setVarianceExplainError(null);
    try {
      const outcome = await explainHrSelfPayslipVariance(buildDeps(callScope), {
        taxYear: targetYear,
        lang: locale,
        withAi: true,
      });
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome, setVarianceExplainError);
        return;
      }
      setVarianceExplainState({ taxYear: targetYear, data: outcome.value });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        requestEpochRef.current === callEpoch
      ) {
        setExplainingVariance(false);
      }
    }
  }

  if (!gateUnlocked) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}

        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <SectionHeading>{t('hr.payslips.gate.title')}</SectionHeading>
          <Body>{t('hr.payslips.gate.lockedPlaceholder')}</Body>
          <Body tone="muted">
            {isGlobalHrPack(localizationPack)
              ? t('hr.payslips.global.gate.privacyHint')
              : t('hr.payslips.gate.privacyHint')}
          </Body>

          {isReadOnly ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payslips.gate.offlineHint')}</Body>
            </Banner>
          ) : null}

          {gateState.lastError === 'biometric-cancelled' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payslips.gate.cancelled')}</Body>
            </Banner>
          ) : gateState.lastError === 'no-device-lock' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payslips.gate.noDeviceLock')}</Body>
            </Banner>
          ) : gateState.lastError === 'biometric-error' ? (
            <Banner tone="danger">
              <Body tone="danger">{t('hr.payslips.gate.error')}</Body>
            </Banner>
          ) : null}

          <PrimaryButton
            label={
              gateState.status === 'unlocking'
                ? t('hr.payslips.gate.unlockingBtn')
                : t('hr.payslips.gate.unlockBtn')
            }
            busy={gateState.status === 'unlocking'}
            disabled={isReadOnly || !isActive || !isAppActive}
            onPress={() => void handleUnlock()}
          />
        </View>
      </ScrollView>
    );
  }

  const listErrorReason =
    payslipsQuery.isError && payslipsQuery.error.message !== 'stale-session'
      ? (payslipsQuery.error.reason ?? 'refused')
      : null;
  const receiptsErrorReason =
    receiptsQuery.isError && receiptsQuery.error.message !== 'stale-session'
      ? (receiptsQuery.error.reason ?? 'refused')
      : null;
  const detailErrorReason =
    detailQuery.isError && detailQuery.error.message !== 'stale-session'
      ? (detailQuery.error.reason ?? 'refused')
      : null;
  const hubErrorReason =
    hubQuery.isError && hubQuery.error.message !== 'stale-session'
      ? (hubQuery.error.reason ?? 'refused')
      : null;

  const showMfaBanner =
    needsMfaStepUp ||
    listErrorReason === 'kernel-step-up' ||
    receiptsErrorReason === 'kernel-step-up' ||
    detailErrorReason === 'kernel-step-up' ||
    hubErrorReason === 'kernel-step-up';

  const breakdown = activeDetail ? extractPayslipBreakdownView(activeDetail) : null;
  const activePayslipExplain =
    activeDetail && payslipExplainResult?.lineId === activeDetail.lineId
      ? payslipExplainResult.data
      : null;
  const activeVarianceExplain =
    varianceExplainState?.taxYear === taxYear ? varianceExplainState.data : null;

  const hubData = hubQuery.data ?? null;
  const variance = hubData?.payslipVariance ?? null;
  const pitSummary = hubData?.pitSummary ?? null;
  const aiStatus = aiStatusQuery.data ?? null;
  const detailCurrency = resolveHrCurrency(activeDetail?.currency, baseCurrency);
  const { screenPack, detailPack, variancePack, ytdPack } = resolvePayslipsSectionPacks({
    orgLocalizationPack: localizationPack,
    detailLocalizationPack: activeDetail?.localizationPack,
    varianceCurrentLocalizationPack: variance?.current?.localizationPack,
  });
  const isGlobalDetail = isGlobalHrPack(detailPack);
  const isGlobalScreen = isGlobalHrPack(screenPack);
  const isGlobalVariance = isGlobalHrPack(variancePack);
  const isGlobalYtd = isGlobalHrPack(ytdPack);
  const varianceCurrency = resolveHrCurrency(variance?.current?.currency, baseCurrency);
  const visibleVarianceRows = getVisibleVarianceComponentRows(variancePack);
  const globalDeductions =
    activeDetail && breakdown && isGlobalDetail
      ? resolveGlobalPayslipDeductions(activeDetail, breakdown)
      : null;
  const signedNetPct = formatSignedPercent(variance?.netChangePct, locale);
  const activeReceiptCanAct =
    activeReceipt?.status === 'published' || activeReceipt?.status === 'viewed';
  const activeReceiptFeedback =
    receiptFeedback &&
    activeDetail &&
    activeReceipt &&
    receiptFeedback.lineId === activeDetail.lineId &&
    receiptFeedback.receiptId === activeReceipt.id
      ? receiptFeedback
      : null;

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={
            (payslipsQuery.isFetching && !payslipsQuery.isPending) ||
            (hubQuery.isFetching && !hubQuery.isPending)
          }
          onRefresh={handleRefresh}
        />
      }
    >
      {headerContent}

      <View style={styles.row}>
        <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 180, gap: 2 }}>
          <SectionHeading>
            {isGlobalScreen ? t('hr.payslips.global.title') : t('hr.payslips.title')}
          </SectionHeading>
          <Body tone="muted">
            {isGlobalScreen ? t('hr.payslips.global.subtitle') : t('hr.payslips.subtitle')}
          </Body>
          {isGlobalScreen ? (
            <View style={styles.actionsRow}>
              <Badge tone="info" label={t('hr.payslips.global.modeBadge')} />
              <Badge
                tone="info"
                label={t('hr.payslips.global.currencyBadge', {
                  currency: resolveHrCurrency(baseCurrency),
                })}
              />
            </View>
          ) : null}
        </View>
        <View style={styles.actionsRow}>
          <SecondaryButton label={t('hr.payslips.action.hide')} onPress={handleHidePayslips} />
          <SecondaryButton
            label={t('hr.payslips.action.refresh')}
            busy={payslipsQuery.isFetching && !payslipsQuery.isPending}
            onPress={handleRefresh}
          />
        </View>
      </View>

      {receiptsErrorReason && receiptsErrorReason !== 'kernel-step-up' ? (
        <Banner tone={receiptsErrorReason === 'offline' ? 'warn' : 'danger'}>
          <Body tone={receiptsErrorReason === 'offline' ? 'warning' : 'danger'}>
            {t(payslipFailureMessageKey(receiptsErrorReason))}
          </Body>
          <SecondaryButton label={t('home.retry')} onPress={() => void receiptsQuery.refetch()} />
        </Banner>
      ) : null}

      {showMfaBanner ? (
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

      {payslipsQuery.isPending ? (
        <View style={{ paddingVertical: 20, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.payslips.loading')} />
          <Body tone="muted">{t('hr.payslips.loading')}</Body>
        </View>
      ) : listErrorReason && listErrorReason !== 'kernel-step-up' ? (
        <Banner tone={listErrorReason === 'offline' ? 'warn' : 'danger'}>
          <Body tone={listErrorReason === 'offline' ? 'warning' : 'danger'}>
            {t(payslipFailureMessageKey(listErrorReason))}
          </Body>
          <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
        </Banner>
      ) : payslips.length === 0 ? (
        <Banner tone="info">
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.payslips.emptyTitle')}
          </Text>
          <Body tone="muted">{t('hr.payslips.emptyHint')}</Body>
        </Banner>
      ) : (
        <View style={{ gap: 10 }}>
          <SectionHeading>{t('hr.payslips.list.heading')}</SectionHeading>
          {payslips.map((item) => {
            const receipt = receiptsByRunId.get(item.runId) ?? null;
            const selected = item.lineId === effectiveLineId;
            const itemCurrency = resolveHrCurrency(item.currency, baseCurrency);
            const itemIsGlobal = isGlobalHrPack(
              resolveHrLocalizationPack(item.localizationPack, localizationPack),
            );
            return (
              <View
                key={item.lineId}
                style={[
                  styles.card,
                  {
                    borderColor: selected ? palette.primary : palette.border,
                    backgroundColor: palette.surface,
                  },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('hr.payslips.list.monthLabel', { month: item.month })}
                  </Text>
                  <View style={styles.actionsRow}>
                    {itemIsGlobal ? (
                      <Badge
                        tone="info"
                        label={t('hr.payslips.global.currencyBadge', { currency: itemCurrency })}
                      />
                    ) : null}
                    <Badge
                      tone={payslipStatusTone(item.status)}
                      label={t(payslipStatusKey(item.status))}
                    />
                    {receipt ? (
                      <Badge
                        tone={receiptBadgeTone(receipt.status)}
                        label={t(receiptStatusKey(receipt.status))}
                      />
                    ) : null}
                  </View>
                </View>

                <View style={styles.row}>
                  <View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.payslips.list.grossLabel')}
                    </Text>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {formatHrMoney(item.gross, itemCurrency, locale)}
                    </Text>
                  </View>
                  <View style={{ alignItems: 'flex-end' }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.payslips.list.netLabel')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {formatHrMoney(item.net, itemCurrency, locale)}
                    </Text>
                  </View>
                </View>

                <ChoiceChip
                  label={
                    selected
                      ? t('hr.payslips.list.selectedBtn')
                      : t('hr.payslips.list.openBtn')
                  }
                  selected={selected}
                  onPress={() => {
                    setSelectedLineId(item.lineId);
                    setDisputeOpen(false);
                    setDisputeReason('');
                    setPayslipExplainError(null);
                  }}
                />
              </View>
            );
          })}
        </View>
      )}

      {effectiveLineId ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          {detailQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.payslips.loading')} />
              <Body tone="muted">{t('hr.payslips.loading')}</Body>
            </View>
          ) : detailErrorReason && detailErrorReason !== 'kernel-step-up' ? (
            <Banner tone={detailErrorReason === 'offline' ? 'warn' : 'danger'}>
              <Body tone={detailErrorReason === 'offline' ? 'warning' : 'danger'}>
                {t(payslipFailureMessageKey(detailErrorReason))}
              </Body>
              <SecondaryButton label={t('home.retry')} onPress={() => void detailQuery.refetch()} />
            </Banner>
          ) : activeDetail && breakdown ? (
            <>
              <View style={styles.row}>
                <View style={{ flex: 1, gap: 2 }}>
                  <SectionHeading>
                    {t('hr.payslips.detail.heading', { month: activeDetail.month })}
                  </SectionHeading>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {activeDetail.employerName}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payslips.detail.employee', { name: activeDetail.employeeName })}
                  </Text>
                </View>
                <View style={styles.actionsRow}>
                  {isGlobalDetail ? (
                    <Badge
                      tone="info"
                      label={t('hr.payslips.global.currencyBadge', { currency: detailCurrency })}
                    />
                  ) : null}
                  <Badge
                    tone={payslipStatusTone(activeDetail.status)}
                    label={t(payslipStatusKey(activeDetail.status))}
                  />
                </View>
              </View>

              <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                {t('hr.payslips.detail.earningsHeading')}
              </Text>
              <View style={{ gap: 6 }}>
                <AmountRow
                  label={t('hr.payslips.detail.baseWage')}
                  value={formatHrMoney(breakdown.baseWage, detailCurrency, locale)}
                />
                {breakdown.allowances.map((a, idx) => (
                  <AmountRow
                    key={`${a.label}-${idx}`}
                    label={a.label}
                    value={formatHrMoney(a.paid, detailCurrency, locale)}
                  />
                ))}
                {isPositiveMoney(breakdown.otherRegularPay) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.otherRegularPay')}
                    value={formatHrMoney(breakdown.otherRegularPay, detailCurrency, locale)}
                  />
                ) : null}
                {breakdown.overtime.map((o, idx) => (
                  <AmountRow
                    key={`${o.dayKind}-${idx}`}
                    label={t('hr.payslips.detail.overtime', {
                      kind: t(dayKindKey(o.dayKind)),
                      hours: o.hours,
                    })}
                    value={formatHrMoney(o.pay, detailCurrency, locale)}
                  />
                ))}
                {breakdown.nightWork ? (
                  <AmountRow
                    label={t('hr.payslips.detail.nightWork', {
                      hours: breakdown.nightWork.hours,
                    })}
                    value={formatHrMoney(breakdown.nightWork.pay, detailCurrency, locale)}
                  />
                ) : null}
                <AmountRow
                  label={t('hr.payslips.detail.bonus')}
                  value={formatHrMoney(breakdown.bonus, detailCurrency, locale)}
                />
                {isPositiveMoney(breakdown.retroPay) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.retroPay')}
                    value={formatHrMoney(breakdown.retroPay, detailCurrency, locale)}
                  />
                ) : null}
                {isPositiveMoney(breakdown.kpiCommission) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.kpiCommission')}
                    value={formatHrMoney(breakdown.kpiCommission, detailCurrency, locale)}
                  />
                ) : null}
                {isPositiveMoney(breakdown.offboardingLeavePayout) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.offboardingLeavePayout')}
                    value={formatHrMoney(breakdown.offboardingLeavePayout, detailCurrency, locale)}
                  />
                ) : null}
                {isPositiveMoney(breakdown.offboardingSeverance) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.offboardingSeverance')}
                    value={formatHrMoney(breakdown.offboardingSeverance, detailCurrency, locale)}
                  />
                ) : null}
                <AmountRow
                  label={t('hr.payslips.detail.gross')}
                  value={formatHrMoney(activeDetail.figures.gross, detailCurrency, locale)}
                  emphasized
                />
                {isPositiveMoney(breakdown.unpaidReduction) ||
                (!isGlobalDetail &&
                  (isPositiveMoney(breakdown.sicknessBhxhReduction) ||
                    isPositiveMoney(breakdown.maternityBhxhReduction))) ? (
                  <View
                    style={[
                      styles.banner,
                      {
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        gap: 4,
                        marginTop: 4,
                      },
                    ]}
                  >
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('hr.payslips.detail.prorationNote')}
                    </Text>
                    {isPositiveMoney(breakdown.unpaidReduction) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.unpaidReduction')}
                        value={formatHrMoney(breakdown.unpaidReduction, detailCurrency, locale)}
                      />
                    ) : null}
                    {!isGlobalDetail && isPositiveMoney(breakdown.sicknessBhxhReduction) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.sicknessBhxhReduction')}
                        value={formatHrMoney(
                          breakdown.sicknessBhxhReduction,
                          detailCurrency,
                          locale,
                        )}
                      />
                    ) : null}
                    {!isGlobalDetail && isPositiveMoney(breakdown.maternityBhxhReduction) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.maternityBhxhReduction')}
                        value={formatHrMoney(
                          breakdown.maternityBhxhReduction,
                          detailCurrency,
                          locale,
                        )}
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>

              <View style={[styles.divider, { backgroundColor: palette.border }]} />

              <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                {isGlobalDetail
                  ? t('hr.payslips.global.deductionsHeading')
                  : t('hr.payslips.detail.deductionsHeading')}
              </Text>
              <View style={{ gap: 6 }}>
                {isGlobalDetail && globalDeductions ? (
                  <>
                    {globalDeductions.appliedRules.map((rule) => (
                      <AmountRow
                        key={`${rule.ruleId}:${rule.code}`}
                        label={`${rule.label} (${t(`hr.payslips.global.voluntaryRule.${rule.kind}` as MessageKey)})`}
                        value={formatHrMoney(rule.amount, detailCurrency, locale)}
                      />
                    ))}
                    {!isZeroMoney(globalDeductions.residualWithholding) ? (
                      <AmountRow
                        label={t('hr.payslips.global.voluntaryWithholding')}
                        value={formatHrMoney(
                          globalDeductions.residualWithholding,
                          detailCurrency,
                          locale,
                        )}
                      />
                    ) : null}
                    {!isZeroMoney(breakdown.deductionAdvance) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.advance')}
                        value={formatHrMoney(breakdown.deductionAdvance, detailCurrency, locale)}
                      />
                    ) : null}
                    {!isZeroMoney(breakdown.deductionDamage) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.damage')}
                        value={formatHrMoney(breakdown.deductionDamage, detailCurrency, locale)}
                      />
                    ) : null}
                    {!isZeroMoney(globalDeductions.residualOtherDeduction) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.otherDeduction')}
                        value={formatHrMoney(
                          globalDeductions.residualOtherDeduction,
                          detailCurrency,
                          locale,
                        )}
                      />
                    ) : null}
                  </>
                ) : (
                  <>
                    {breakdown.insuranceFunds.length > 0 ? (
                      breakdown.insuranceFunds.map((fItem) => (
                        <AmountRow
                          key={fItem.fund}
                          label={t(fundKey(fItem.fund))}
                          value={formatHrMoney(fItem.employee, detailCurrency, locale)}
                        />
                      ))
                    ) : (
                      <AmountRow
                        label={t('hr.payslips.detail.employeeInsuranceTotal')}
                        value={formatHrMoney(
                          activeDetail.figures.employeeInsurance,
                          detailCurrency,
                          locale,
                        )}
                      />
                    )}
                    <AmountRow
                      label={t('hr.payslips.detail.pit')}
                      value={formatHrMoney(activeDetail.figures.pit, detailCurrency, locale)}
                    />
                    {!isZeroMoney(breakdown.deductionAdvance) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.advance')}
                        value={formatHrMoney(breakdown.deductionAdvance, detailCurrency, locale)}
                      />
                    ) : null}
                    {!isZeroMoney(breakdown.deductionDamage) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.damage')}
                        value={formatHrMoney(breakdown.deductionDamage, detailCurrency, locale)}
                      />
                    ) : null}
                    {!isZeroMoney(breakdown.deductionOther) ? (
                      <AmountRow
                        label={t('hr.payslips.detail.otherDeduction')}
                        value={formatHrMoney(breakdown.deductionOther, detailCurrency, locale)}
                      />
                    ) : null}
                  </>
                )}
                {isPositiveMoney(breakdown.expenseReimbursement) ? (
                  <AmountRow
                    label={t('hr.payslips.detail.expenseReimbursement')}
                    value={formatHrMoney(breakdown.expenseReimbursement, detailCurrency, locale)}
                  />
                ) : null}
                <AmountRow
                  label={t('hr.payslips.detail.net')}
                  value={formatHrMoney(activeDetail.figures.net, detailCurrency, locale)}
                  emphasized
                />
              </View>

              {!isGlobalDetail && breakdown.taxMode === 'non_resident_flat' ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.detail.taxModeNonResident')}
                </Text>
              ) : null}
              {!isGlobalDetail && breakdown.insuranceSuspended === 'sickness_leave' ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.detail.insuranceSuspendedSickness')}
                </Text>
              ) : !isGlobalDetail && breakdown.insuranceSuspended === 'maternity_leave' ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.detail.insuranceSuspendedMaternity')}
                </Text>
              ) : null}

              <View style={[styles.divider, { backgroundColor: palette.border }]} />

              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                  {t('hr.payslips.explain.heading')}
                </Text>
                <Body>
                  {buildDeterministicPayslipSummary(
                    activeDetail,
                    locale,
                    t,
                    detailCurrency,
                    detailPack,
                  )}
                </Body>

                <SecondaryButton
                  label={
                    explainingPayslipLineId === activeDetail.lineId
                      ? t('hr.payslips.explain.lyBusyBtn')
                      : t('hr.payslips.explain.lyBtn')
                  }
                  busy={explainingPayslipLineId === activeDetail.lineId}
                  disabled={explainingPayslipLineId !== null}
                  onPress={() => void handleExplainPayslip(activeDetail.lineId)}
                />

                {payslipExplainError ? <Body tone="danger">{payslipExplainError}</Body> : null}

                {activePayslipExplain &&
                ((activePayslipExplain.ai === 'used' && Boolean(activePayslipExplain.text)) ||
                  payslipExplainStateKey(activePayslipExplain.ai) !== null) ? (
                  <View
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                    ]}
                  >
                    {activePayslipExplain.ai === 'used' && activePayslipExplain.text ? (
                      <>
                        <Badge tone="info" label={t('hr.payslips.explain.lyDraftBadge')} />
                        <Body>{activePayslipExplain.text}</Body>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {isGlobalDetail
                            ? t('hr.payslips.global.explain.lyDisclaimer', {
                                currency: detailCurrency,
                              })
                            : t('hr.payslips.explain.lyDisclaimer')}
                        </Text>
                      </>
                    ) : (
                      (() => {
                        const stateKey = payslipExplainStateKey(activePayslipExplain.ai);
                        return stateKey ? <Body tone="muted">{t(stateKey)}</Body> : null;
                      })()
                    )}
                  </View>
                ) : null}
              </View>

              {activeReceipt ? (
                <>
                  <View style={[styles.divider, { backgroundColor: palette.border }]} />
                  <View style={{ gap: 8 }}>
                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                        {t('hr.payslips.receipt.heading')}
                      </Text>
                      <Badge
                        tone={receiptBadgeTone(activeReceipt.status)}
                        label={t(receiptStatusKey(activeReceipt.status))}
                      />
                    </View>

                    {activeReceiptCanAct ? (
                      <View style={styles.actionsRow}>
                        <View style={{ flex: 1, minWidth: 140 }}>
                          <PrimaryButton
                            label={
                              receiptBusy?.receiptId === activeReceipt.id &&
                              receiptBusy.mode === 'confirm'
                                ? t('hr.payslips.receipt.confirmingBtn')
                                : t('hr.payslips.receipt.confirmBtn')
                            }
                            busy={
                              receiptBusy?.receiptId === activeReceipt.id &&
                              receiptBusy.mode === 'confirm'
                            }
                            disabled={receiptBusy !== null}
                            onPress={() =>
                              void handleConfirmReceipt(activeReceipt, activeDetail.lineId)
                            }
                          />
                        </View>
                        {!disputeOpen ? (
                          <SecondaryButton
                            label={t('hr.payslips.receipt.disputeToggleBtn')}
                            disabled={receiptBusy !== null}
                            onPress={() => {
                              setDisputeOpen(true);
                              setReceiptFeedback(null);
                            }}
                          />
                        ) : null}
                      </View>
                    ) : null}

                    {disputeOpen && activeReceiptCanAct ? (
                      <View style={{ gap: 8 }}>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.payslips.receipt.disputeLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.payslips.receipt.disputeLabel')}
                          value={disputeReason}
                          onChangeText={setDisputeReason}
                          maxLength={HR_PAYSLIP_DISPUTE_REASON_MAX}
                          multiline
                          placeholder={t('hr.payslips.receipt.disputePlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[
                            styles.input,
                            {
                              minHeight: 88,
                              textAlignVertical: 'top',
                              borderColor: palette.border,
                              color: palette.text,
                              backgroundColor: palette.background,
                            },
                          ]}
                        />
                        <View style={styles.actionsRow}>
                          <View style={{ flex: 1, minWidth: 140 }}>
                            <PrimaryButton
                              label={
                                receiptBusy?.receiptId === activeReceipt.id &&
                                receiptBusy.mode === 'dispute'
                                  ? t('hr.payslips.receipt.disputeSubmittingBtn')
                                  : t('hr.payslips.receipt.disputeSubmitBtn')
                              }
                              busy={
                                receiptBusy?.receiptId === activeReceipt.id &&
                                receiptBusy.mode === 'dispute'
                              }
                              disabled={
                                receiptBusy !== null || disputeReason.trim().length === 0
                              }
                              onPress={() =>
                                void handleDisputeReceipt(activeReceipt, activeDetail.lineId)
                              }
                            />
                          </View>
                          <SecondaryButton
                            label={t('hr.payslips.receipt.disputeCancelBtn')}
                            disabled={receiptBusy !== null}
                            onPress={() => {
                              setDisputeOpen(false);
                              setDisputeReason('');
                            }}
                          />
                        </View>
                      </View>
                    ) : null}

                    {activeReceipt.status === 'confirmed' && activeReceipt.confirmedAt ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payslips.receipt.confirmedAt', {
                          at: formatDateTimeShort(activeReceipt.confirmedAt, locale),
                        })}
                      </Text>
                    ) : null}
                    {activeReceipt.status === 'disputed' && activeReceipt.disputedAt ? (
                      <Text style={[styles.meta, { color: palette.danger }]}>
                        {t('hr.payslips.receipt.disputedAt', {
                          at: formatDateTimeShort(activeReceipt.disputedAt, locale),
                          reason: activeReceipt.disputeReason ?? '',
                        })}
                      </Text>
                    ) : null}
                    {activeReceipt.resolvedAt && activeReceipt.resolutionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payslips.receipt.resolvedAt', {
                          at: formatDateTimeShort(activeReceipt.resolvedAt, locale),
                          note: activeReceipt.resolutionNote,
                        })}
                      </Text>
                    ) : null}

                    {activeReceiptFeedback?.tone === 'success' ? (
                      <Banner tone="info">
                        <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                          {activeReceiptFeedback.message}
                        </Text>
                      </Banner>
                    ) : activeReceiptFeedback?.tone === 'error' ? (
                      <Banner tone="danger">
                        <Body tone="danger">{activeReceiptFeedback.message}</Body>
                      </Banner>
                    ) : null}
                  </View>
                </>
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}

      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>{t('hr.payslips.variance.heading')}</SectionHeading>
          {variance?.hasComparison && signedNetPct !== null ? (
            <Badge
              tone={
                variance.direction === 'up'
                  ? 'success'
                  : variance.direction === 'down'
                    ? 'danger'
                    : 'info'
              }
              label={signedNetPct}
            />
          ) : null}
        </View>

        {hubQuery.isPending ? (
          <ActivityIndicator accessibilityLabel={t('hr.payslips.loading')} />
        ) : hubErrorReason && hubErrorReason !== 'kernel-step-up' ? (
          <Banner tone={hubErrorReason === 'offline' ? 'warn' : 'danger'}>
            <Body tone={hubErrorReason === 'offline' ? 'warning' : 'danger'}>
              {t(payslipFailureMessageKey(hubErrorReason))}
            </Body>
          </Banner>
        ) : !variance || !variance.current ? (
          <Body tone="muted">{t('hr.payslips.variance.emptyHint')}</Body>
        ) : !variance.hasComparison || !variance.previous || !variance.deltas ? (
          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.payslips.variance.latestMonth', { month: variance.current.month })}
            </Text>
            <AmountRow
              label={t('hr.payslips.variance.netLabel')}
              value={formatHrMoney(variance.current.net, varianceCurrency, locale)}
              emphasized
            />
            <AmountRow
              label={t('hr.payslips.variance.grossLabel')}
              value={formatHrMoney(variance.current.gross, varianceCurrency, locale)}
            />
            <Body tone="muted">{t('hr.payslips.variance.firstMonthHint')}</Body>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.payslips.variance.periodLabel', {
                current: variance.current.month,
                previous: variance.previous.month,
              })}
            </Text>

            <View style={{ gap: 6 }}>
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.variance.netLabel')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {formatHrMoney(variance.current.net, varianceCurrency, locale)}
                </Text>
              </View>
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.variance.previousPrefix', {
                    amount: formatHrMoney(variance.previous.net, varianceCurrency, locale),
                  })}
                </Text>
                <Text
                  style={[
                    styles.body,
                    {
                      fontWeight: '700',
                      color:
                        deltaTone(variance.deltas.net) === 'positive'
                          ? palette.success
                          : deltaTone(variance.deltas.net) === 'negative'
                            ? palette.danger
                            : palette.muted,
                    },
                  ]}
                >
                  {formatSignedVndDelta(variance.deltas.net, locale, varianceCurrency)}
                </Text>
              </View>

              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payslips.variance.grossLabel')}
                </Text>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {`${formatHrMoney(variance.current.gross, varianceCurrency, locale)} (${formatSignedVndDelta(variance.deltas.gross, locale, varianceCurrency)})`}
                </Text>
              </View>
            </View>

            {(() => {
              const visibleDrivers = isGlobalVariance
                ? variance.drivers.filter((driver) => driver !== 'insurance_changed')
                : variance.drivers;
              if (visibleDrivers.length === 0) return null;
              return (
                <View style={styles.actionsRow}>
                  {visibleDrivers.map((driver) => (
                    <Badge
                      key={driver}
                      tone="info"
                      label={t(
                        isGlobalVariance && driver === 'pit_changed'
                          ? 'hr.payslips.global.variance.drivers.pit_changed'
                          : varianceDriverMessageKey(driver),
                      )}
                    />
                  ))}
                </View>
              );
            })()}

            <SecondaryButton
              label={
                varianceExpanded
                  ? t('hr.payslips.variance.hideBreakdownBtn')
                  : t('hr.payslips.variance.showBreakdownBtn')
              }
              expanded={varianceExpanded}
              onPress={() => setVarianceExpanded((prev) => !prev)}
            />

            {varianceExpanded ? (
              <View style={{ gap: 6, paddingTop: 4 }}>
                {visibleVarianceRows.map((row) => {
                  const prevVal = variance.previous![row.key];
                  const currVal = variance.current![row.key];
                  const diffVal = variance.deltas![row.key];
                  const tone = deltaTone(diffVal, row.invertGood);
                  const rowLabel =
                    isGlobalVariance && row.key === 'pit'
                      ? t('hr.payslips.global.variance.components.pit')
                      : t(`hr.payslips.variance.components.${row.key}` as MessageKey);
                  return (
                    <View
                      key={row.key}
                      style={[
                        styles.banner,
                        {
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          gap: 2,
                        },
                      ]}
                    >
                      <View style={styles.row}>
                        <Text
                          style={[
                            styles.meta,
                            {
                              color: palette.text,
                              fontWeight: row.emphasize ? '700' : '600',
                            },
                          ]}
                        >
                          {rowLabel}
                        </Text>
                        <Text
                          style={[
                            styles.meta,
                            {
                              fontWeight: '700',
                              color:
                                tone === 'positive'
                                  ? palette.success
                                  : tone === 'negative'
                                    ? palette.danger
                                    : palette.muted,
                            },
                          ]}
                        >
                          {formatSignedVndDelta(diffVal, locale, varianceCurrency)}
                        </Text>
                      </View>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {`${variance.previous!.month}: ${formatHrMoney(prevVal, varianceCurrency, locale)} -> ${variance.current!.month}: ${formatHrMoney(currVal, varianceCurrency, locale)}`}
                      </Text>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        )}

        <View style={[styles.divider, { backgroundColor: palette.border }]} />

        <View style={{ gap: 8 }}>
          <Badge
            tone="info"
            label={
              isGlobalVariance
                ? t('hr.payslips.global.variance.privacyBadge', { currency: varianceCurrency })
                : t('hr.payslips.variance.privacyBadge')
            }
          />

          {aiStatus && (aiStatus.aiStopped || aiStatus.aiBudgetSpent) ? (
            <Banner tone="warn">
              <Body tone="warning">
                {aiStatus.aiStopped
                  ? t('hr.payslips.variance.aiStoppedHint')
                  : t('hr.payslips.variance.aiBudgetHint')}
              </Body>
            </Banner>
          ) : null}

          <PrimaryButton
            label={
              explainingVariance
                ? t('hr.payslips.variance.lyBusyBtn')
                : t('hr.payslips.variance.lyBtn')
            }
            busy={explainingVariance}
            disabled={explainingVariance || !variance?.current}
            onPress={() => void handleExplainVariance()}
          />

          {varianceExplainError ? (
            <Banner tone="warn">
              <Body tone="warning">{varianceExplainError}</Body>
              <Body>
                {buildDeterministicVarianceFallback(variance, taxYear, locale, t, varianceCurrency)}
              </Body>
            </Banner>
          ) : activeVarianceExplain ? (
            <View
              style={[
                styles.banner,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('hr.payslips.variance.lyTitle')}
                </Text>
                <Badge
                  tone={activeVarianceExplain.ai === 'used' ? 'info' : 'warn'}
                  label={t(aiModeKey(activeVarianceExplain.ai))}
                />
              </View>

              {activeVarianceExplain.tainted ? (
                <Badge tone="warn" label={t('hr.payslips.variance.lyDraftBadge')} />
              ) : null}

              {activeVarianceExplain.ai !== 'used' ? (
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('hr.payslips.variance.lyFallbackTitle')}
                </Text>
              ) : null}

              <Body>
                {activeVarianceExplain.ai === 'used'
                  ? activeVarianceExplain.summary
                  : activeVarianceExplain.deterministicSummary || activeVarianceExplain.summary}
              </Body>

              {activeVarianceExplain.highlights.length > 0 ? (
                <View style={{ gap: 2 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.payslips.variance.lyHighlights')}
                  </Text>
                  {activeVarianceExplain.highlights.map((item, idx) => (
                    <Text key={`${idx}-${item}`} style={[styles.meta, { color: palette.muted }]}>
                      {`- ${item}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {activeVarianceExplain.nextActions.length > 0 ? (
                <View style={{ gap: 2 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.payslips.variance.lyNextActions')}
                  </Text>
                  {activeVarianceExplain.nextActions.map((step, idx) => (
                    <Text key={`${idx}-${step}`} style={[styles.meta, { color: palette.muted }]}>
                      {`- ${step}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {isGlobalVariance
                  ? t('hr.payslips.global.variance.lyDisclaimer', { currency: varianceCurrency })
                  : t('hr.payslips.variance.lyDisclaimer')}
              </Text>
            </View>
          ) : variance ? (
            <Body tone="muted">
              {buildDeterministicVarianceFallback(variance, taxYear, locale, t, varianceCurrency)}
            </Body>
          ) : null}
        </View>
      </View>

      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <SectionHeading>
          {isGlobalYtd ? t('hr.payslips.global.ytd.heading') : t('hr.payslips.pit.heading')}
        </SectionHeading>

        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {isGlobalYtd
              ? t('hr.payslips.global.ytd.yearLabel')
              : t('hr.payslips.pit.taxYearLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {taxYearChoices.map((y) => (
              <ChoiceChip
                key={y}
                label={String(y)}
                selected={taxYear === y}
                onPress={() => setTaxYear(y)}
              />
            ))}
          </View>
        </View>

        {pitSummary ? (
          isGlobalYtd ? (
            <>
              <View style={styles.actionsRow}>
                <Badge
                  tone="info"
                  label={t('hr.payslips.pit.approvedMonthsBadge', {
                    count: String(pitSummary.approvedMonthsCount),
                  })}
                />
                <Badge
                  tone="info"
                  label={t('hr.payslips.global.currencyBadge', { currency: varianceCurrency })}
                />
              </View>

              <View style={{ gap: 6 }}>
                <AmountRow
                  label={t('hr.payslips.pit.grossYtd')}
                  value={formatHrMoney(pitSummary.grossYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.global.ytd.withholdingYtd')}
                  value={formatHrMoney(pitSummary.pitWithheldYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.pit.netYtd')}
                  value={formatHrMoney(pitSummary.netYtd, varianceCurrency, locale)}
                  emphasized
                />
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.payslips.global.ytd.note', { currency: varianceCurrency })}
              </Text>
            </>
          ) : (
            <>
              <View style={styles.actionsRow}>
                <Badge
                  tone="info"
                  label={t('hr.payslips.pit.approvedMonthsBadge', {
                    count: String(pitSummary.approvedMonthsCount),
                  })}
                />
                {(() => {
                  const eligKey = pitEligibilityKey(pitSummary.eligibilityStatus);
                  return eligKey ? (
                    <Badge
                      tone={pitSummary.eligibilityStatus === 'eligible' ? 'success' : 'warn'}
                      label={t(eligKey)}
                    />
                  ) : null;
                })()}
                <Badge
                  tone={
                    pitSummary.authorizationStatus === 'authorized'
                      ? 'success'
                      : pitSummary.authorizationStatus === 'declined'
                        ? 'danger'
                        : 'info'
                  }
                  label={t(pitAuthStatusKey(pitSummary.authorizationStatus))}
                />
                <Badge
                  tone={pitSummary.certificate03Issued ? 'success' : 'info'}
                  label={
                    pitSummary.certificate03Issued
                      ? pitSummary.certificate03Ref
                        ? t('hr.payslips.pit.cert03IssuedWithRef', {
                            ref: pitSummary.certificate03Ref,
                          })
                        : t('hr.payslips.pit.cert03Issued')
                      : t('hr.payslips.pit.cert03Pending')
                  }
                />
              </View>

              <View style={{ gap: 6 }}>
                <AmountRow
                  label={t('hr.payslips.pit.grossYtd')}
                  value={formatHrMoney(pitSummary.grossYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.pit.insuranceYtd')}
                  value={formatHrMoney(pitSummary.employeeInsuranceYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.pit.taxableYtd')}
                  value={formatHrMoney(pitSummary.taxableIncomeYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.pit.pitWithheldYtd')}
                  value={formatHrMoney(pitSummary.pitWithheldYtd, varianceCurrency, locale)}
                />
                <AmountRow
                  label={t('hr.payslips.pit.netYtd')}
                  value={formatHrMoney(pitSummary.netYtd, varianceCurrency, locale)}
                  emphasized
                />
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {locale === 'vi'
                  ? pitSummary.electronicCertificateNote
                  : t('hr.payslips.pit.electronicCertHelp')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {locale === 'vi' ? pitSummary.notSentNotice : t('hr.payslips.pit.notSentHelp')}
              </Text>
            </>
          )
        ) : hubQuery.isPending ? (
          <ActivityIndicator accessibilityLabel={t('hr.payslips.loading')} />
        ) : null}
      </View>
    </ScrollView>
  );
}

function AmountRow(props: { label: string; value: string; emphasized?: boolean }) {
  const palette = usePalette();
  return (
    <View style={styles.row}>
      <Text
        style={[
          props.emphasized ? styles.body : styles.meta,
          {
            color: props.emphasized ? palette.text : palette.muted,
            fontWeight: props.emphasized ? '700' : '400',
            flex: 1,
          },
        ]}
      >
        {props.label}
      </Text>
      <Text
        style={[
          props.emphasized ? styles.amount : styles.body,
          {
            color: palette.text,
            fontWeight: props.emphasized ? '700' : '600',
          },
        ]}
      >
        {props.value}
      </Text>
    </View>
  );
}
