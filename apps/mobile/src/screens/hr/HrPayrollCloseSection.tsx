// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR biometric-gated Monthly Payroll Close Hub, zero-PII metered Ly pre-disbursement audit,
// bank readiness summary, and MFA-gated Micro-SME VietQR payout section (issue #9664).
// Memory-only: never persists salary totals, bank accounts, or QR images to device storage,
// and purges ['hr', 'payroll-close'], ['hr', 'payroll-vietqr'], ['hr', 'branch-payroll-cost'],
// and ['hr', 'attendance-pay'] on every lock, hide, pill/tab switch, backgrounding, org switch,
// or session revocation.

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
  Clipboard,
  FlatList,
  Image,
  RefreshControl,
  Share,
  Text,
  View,
} from 'react-native';
import type { LocalAuthPort } from '../../auth/session.ts';
import type { MessageKey } from '../../i18n.ts';
import { deviceLocalAuth } from '../../platform/local-auth.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  type HrLocalizationPack,
} from './currency.ts';
import { HrBranchPayrollCostCard } from './HrBranchPayrollCostCard.tsx';
import { HrGuidedPayrollWizardCard } from './HrGuidedPayrollWizardCard.tsx';
import { vietnamCurrentMonth } from './model.ts';
import {
  approveHrPayrollRun,
  loadHrAttendancePayPreview,
  loadHrBranchPayrollCost,
  loadHrGlobalPayrollAiStatus,
  loadHrGuidedPayrollAiStatus,
  loadHrGuidedPayrollState,
  loadHrPayrollBankFileSummary,
  loadHrPayrollCloseHub,
  loadHrPayrollCloseHubAiStatus,
  loadHrPayrollRunsList,
  loadHrPayrollVietQrList,
  publishHrGuidedPayslips,
  retryFailedHrPayslipEmails,
  runHrGlobalPayrollBrief,
  runHrGuidedPayrollBrief,
  runHrGuidedPayrollSyncAll,
  runHrPayrollCloseHubAudit,
  type PayrollCloseActionOutcome,
} from './payroll-close-actions.ts';
import {
  buildDeterministicGlobalPayrollBrief,
  buildDeterministicGuidedPayrollBrief,
  buildVietQrShareText,
  canAccessPayrollClose,
  canRefreshPayrollClose,
  createPayrollCloseGate,
  deterministicCheckTone,
  evictStaleRunAttendancePayQueries,
  evictStaleRunGuidedPayrollQueries,
  filterCloseHubStepsForPack,
  filterVietQrItems,
  formatDeterministicCheckSummary,
  formatSignedVndDelta,
  globalPayrollBriefAiReasonMessageKey,
  globalPayrollBriefAiReasonTone,
  globalPayrollCheckCodeMessageKey,
  globalPayrollCheckTone,
  globalPayrollCheckUnavailableMessageKey,
  HR_PAYROLL_VIETQR_QUERY_PREFIX,
  hrAttendancePayPreviewQueryKey,
  hrBranchPayrollCostQueryKey,
  hrGlobalPayrollAiStatusQueryKey,
  hrGuidedPayrollAiStatusQueryKey,
  hrGuidedPayrollStateQueryKey,
  hrPayrollBankSummaryQueryKey,
  hrPayrollCloseAiStatusQueryKey,
  hrPayrollCloseHubQueryKey,
  hrPayrollRunsQueryKey,
  hrPayrollVietQrQueryKey,
  isGuidedFlagAckValid,
  isPositiveDecimalString,
  isTenantCurrent,
  mapRetryFailedEmailResultToPublishSummary,
  NEW_CURRENT_MONTH_RUN_SENTINEL,
  overallStatusBadgeTone,
  payrollCloseFailureMessageKey,
  purgeGlobalPayrollQueries,
  purgeGuidedPayrollQueries,
  purgePayrollCloseQueries,
  resetPayrollCloseRunScopedState,
  resolveAttendancePayReadiness,
  resolveGlobalPayrollCheckDisplayItems,
  resolvePayrollCloseAuditDisplay,
  resolvePayrollCloseSelection,
  resolveVisibleCloseHubOverallStatus,
  resolveVisibleCloseHubReadiness,
  selectCurrentGuidedPayrollBrief,
  selectServerGlobalPayrollBrief,
  shouldShowVietQrSection,
  stepStatusBadgeTone,
  vietqrStatusBadgeTone,
  type GlobalPayrollBriefState,
  type GuidedFlagAckTarget,
  type GuidedPayrollBriefState,
  type HrAttendancePayPreviewResult,
  type HrBankFileSummary,
  type HrBranchPayrollCostResult,
  type HrGlobalPayrollAiStatusResult,
  type HrGuidedPayrollStep,
  type HrPayrollCloseAiMode,
  type HrPayrollCloseBhxhStatus,
  type HrPayrollCloseGlStatus,
  type HrPayrollCloseHubAiStatus,
  type HrPayrollCloseHubAuditResult,
  type HrPayrollCloseHubResult,
  type HrPayrollCloseOverallStatus,
  type HrPayrollClosePaymentVoucherStatus,
  type HrPayrollCloseRunState,
  type HrPayrollCloseStep,
  type HrPayrollCloseStepStatus,
  type HrPayrollCloseTimesheetStatus,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllResult,
  type HrPayrollRunListResult,
  type HrPayrollVietQrItem,
  type HrPayrollVietQrList,
  type HrPayrollVietQrStatus,
  type PayrollCloseFailureReason,
  type VietQrFilter,
} from './payroll-close-model.ts';
import { buildVietQrBmpDataUri } from './vietqr-matrix.ts';

export interface HrPayrollCloseSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  initialGuidedStep?: HrGuidedPayrollStep | null;
  initialGuidedRunId?: string | null;
  guidedFocusSignal?: number;
  onFocusSelfOnboarding?: (options: { filter: 'payroll_blocking' | 'pending_review' }) => void;
  onFocusJobPayChange?: (options: { filter: 'pending_approval' | 'scheduled' }) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  localAuth?: LocalAuthPort;
  sharePort?: SharePort;
}

type QueryError = Error & { reason?: PayrollCloseFailureReason };

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

function runStateKey(state: HrPayrollCloseRunState): MessageKey {
  switch (state) {
    case 'missing':
      return 'hr.payrollClose.runs.status.missing';
    case 'draft':
      return 'hr.payrollClose.runs.status.draft';
    case 'approved':
      return 'hr.payrollClose.runs.status.approved';
    case 'paid':
      return 'hr.payrollClose.runs.status.paid';
    case 'closed':
      return 'hr.payrollClose.runs.status.closed';
  }
}

function runStatusBadgeTone(
  status: HrPayrollCloseRunState,
): 'info' | 'warn' | 'success' | 'danger' {
  if (status === 'approved') return 'success';
  if (status === 'paid' || status === 'closed') return 'info';
  return 'warn';
}

function overallStatusKey(status: HrPayrollCloseOverallStatus): MessageKey {
  switch (status) {
    case 'blocked':
      return 'hr.payrollClose.hub.overall.blocked';
    case 'attention':
      return 'hr.payrollClose.hub.overall.attention';
    case 'ready':
      return 'hr.payrollClose.hub.overall.ready';
    case 'closed':
      return 'hr.payrollClose.hub.overall.closed';
  }
}

function stepStatusKey(status: HrPayrollCloseStepStatus): MessageKey {
  switch (status) {
    case 'done':
      return 'hr.payrollClose.steps.status.done';
    case 'warning':
      return 'hr.payrollClose.steps.status.warning';
    case 'blocked':
      return 'hr.payrollClose.steps.status.blocked';
    case 'pending':
      return 'hr.payrollClose.steps.status.pending';
  }
}

function timesheetStatusKey(status: HrPayrollCloseTimesheetStatus): MessageKey {
  switch (status) {
    case 'unopened':
      return 'hr.payrollClose.timesheet.unopened';
    case 'draft':
      return 'hr.payrollClose.timesheet.draft';
    case 'published':
      return 'hr.payrollClose.timesheet.published';
    case 'locked':
      return 'hr.payrollClose.timesheet.locked';
  }
}

function glStatusKey(status: HrPayrollCloseGlStatus): MessageKey {
  switch (status) {
    case 'matched':
      return 'hr.payrollClose.glStatus.matched';
    case 'mismatch':
      return 'hr.payrollClose.glStatus.mismatch';
    case 'unposted':
      return 'hr.payrollClose.glStatus.unposted';
    case 'not_ready':
      return 'hr.payrollClose.glStatus.not_ready';
    case 'finance_unavailable':
      return 'hr.payrollClose.glStatus.finance_unavailable';
  }
}

function bhxhStatusKey(status: HrPayrollCloseBhxhStatus): MessageKey {
  switch (status) {
    case 'matched':
      return 'hr.payrollClose.bhxhStatus.matched';
    case 'mismatch':
      return 'hr.payrollClose.bhxhStatus.mismatch';
    case 'missing_c12':
      return 'hr.payrollClose.bhxhStatus.missing_c12';
    case 'not_ready':
      return 'hr.payrollClose.bhxhStatus.not_ready';
  }
}

function voucherStatusKey(status: HrPayrollClosePaymentVoucherStatus): MessageKey {
  switch (status) {
    case 'verified':
      return 'hr.payrollClose.voucherStatus.verified';
    case 'prepared':
      return 'hr.payrollClose.voucherStatus.prepared';
    case 'unpaid':
      return 'hr.payrollClose.voucherStatus.unpaid';
    case 'not_ready':
      return 'hr.payrollClose.voucherStatus.not_ready';
    case 'finance_unavailable':
      return 'hr.payrollClose.voucherStatus.finance_unavailable';
  }
}

function aiModeKey(mode: HrPayrollCloseAiMode): MessageKey {
  switch (mode) {
    case 'used':
      return 'hr.payrollClose.ly.aiMode.used';
    case 'off':
      return 'hr.payrollClose.ly.aiMode.off';
    case 'over_budget':
      return 'hr.payrollClose.ly.aiMode.over_budget';
    case 'error':
      return 'hr.payrollClose.ly.aiMode.error';
  }
}

function vietqrStatusKey(status: HrPayrollVietQrStatus): MessageKey {
  switch (status) {
    case 'ready':
      return 'hr.payrollClose.vietqr.status.ready';
    case 'missing_account':
      return 'hr.payrollClose.vietqr.status.missing_account';
    case 'missing_bank':
      return 'hr.payrollClose.vietqr.status.missing_bank';
    case 'unsupported_bank_bin':
      return 'hr.payrollClose.vietqr.status.unsupported_bank_bin';
    case 'invalid_account_format':
      return 'hr.payrollClose.vietqr.status.invalid_account_format';
  }
}

function formatStepDetails(
  step: HrPayrollCloseStep,
  hub: HrPayrollCloseHubResult,
  locale: Locale,
  currency: string,
): { title: string; detail: string } {
  const boolText = (flag: boolean) =>
    t(flag ? 'hr.payrollClose.bool.yes' : 'hr.payrollClose.bool.no');
  const { gates } = hub;
  switch (step.id) {
    case 'run_approval':
      return {
        title: t('hr.payrollClose.steps.run_approval.title'),
        detail: t('hr.payrollClose.steps.run_approval.detail', {
          state: t(runStateKey(gates.runApproval.runState)),
          headcount: String(gates.runApproval.headcount),
          refused: String(gates.runApproval.refusedLinesCount),
          anomalies: String(gates.runApproval.varianceAnomalyCount),
        }),
      };
    case 'preclose_inputs':
      return {
        title: t('hr.payrollClose.steps.preclose_inputs.title'),
        detail: t('hr.payrollClose.steps.preclose_inputs.detail', {
          leave: String(gates.precloseInputs.pendingLeaveCount),
          ot: String(gates.precloseInputs.pendingOvertimeCount),
          corrections: String(gates.precloseInputs.pendingAttendanceCorrectionsCount),
          timesheet: t(timesheetStatusKey(gates.precloseInputs.timesheetPeriodStatus)),
          offboarding: String(gates.precloseInputs.unsettledOffboardingCount),
        }),
      };
    case 'gl_reconcile':
      return {
        title: t('hr.payrollClose.steps.gl_reconcile.title'),
        detail: t('hr.payrollClose.steps.gl_reconcile.detail', {
          status: t(glStatusKey(gates.glReconcile.status)),
          posted: boolText(gates.glReconcile.voucherPosted),
          delta: formatSignedVndDelta(gates.glReconcile.glTotalDelta, locale, currency),
        }),
      };
    case 'bhxh_c12':
      return {
        title: t('hr.payrollClose.steps.bhxh_c12.title'),
        detail: t('hr.payrollClose.steps.bhxh_c12.detail', {
          status: t(bhxhStatusKey(gates.bhxhC12.status)),
          imported: boolText(gates.bhxhC12.c12Imported),
          delta: formatSignedVndDelta(gates.bhxhC12.c12TotalDelta, locale, currency),
          d02: String(gates.bhxhC12.d02MovementCount),
          missingSsn: String(gates.bhxhC12.missingInsuranceNumberCount),
        }),
      };
    case 'disbursement_bank':
      return {
        title: t('hr.payrollClose.steps.disbursement_bank.title'),
        detail: t('hr.payrollClose.steps.disbursement_bank.detail', {
          ready: String(gates.disbursementBank.bankReadyCount),
          payable: String(gates.disbursementBank.payableCount),
          missing: String(gates.disbursementBank.missingBankCount),
          voucher: t(voucherStatusKey(gates.disbursementBank.paymentVoucherStatus)),
        }),
      };
    case 'payslip_delivery':
      return {
        title: t('hr.payrollClose.steps.payslip_delivery.title'),
        detail: t('hr.payrollClose.steps.payslip_delivery.detail', {
          published: String(gates.payslipDelivery.publishedCount),
          confirmed: String(gates.payslipDelivery.confirmedCount),
          disputed: String(gates.payslipDelivery.disputedCount),
          emailed: String(gates.payslipDelivery.emailedCount),
          failed: String(gates.payslipDelivery.failedEmailCount),
        }),
      };
  }
}

export function HrPayrollCloseSection(props: HrPayrollCloseSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isActiveTab,
    isReadOnly,
    headerContent,
    initialGuidedStep = null,
    initialGuidedRunId = null,
    guidedFocusSignal = 0,
    onFocusSelfOnboarding,
    onFocusJobPayChange,
    onScopeRevoked,
    localAuth = deviceLocalAuth,
    sharePort,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const canAccess = canAccessPayrollClose(role);

  const activeSharePort = useMemo(
    () =>
      sharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [sharePort],
  );

  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isBackgrounded = appPhase === 'background';

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [newMonthLegalEntityId, setNewMonthLegalEntityId] = useState<string | null>(null);
  const [pendingOpenedRunId, setPendingOpenedRunId] = useState<string | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditResult, setAuditResult] = useState<HrPayrollCloseHubAuditResult | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [globalBriefBusy, setGlobalBriefBusy] = useState(false);
  const [globalBriefState, setGlobalBriefState] = useState<GlobalPayrollBriefState | null>(null);
  const [globalBriefError, setGlobalBriefError] = useState<string | null>(null);
  const [vietqrRequested, setVietqrRequested] = useState(false);
  const [vietqrFilter, setVietqrFilter] = useState<VietQrFilter>('all');
  const [expandedEmployeeId, setExpandedEmployeeId] = useState<string | null>(null);
  const [revealedAccountIds, setRevealedAccountIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [paidEmployeeIds, setPaidEmployeeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [copyFeedback, setCopyFeedback] = useState<{
    employeeId: string;
    tone: 'info' | 'warn';
    message: string;
  } | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [guidedStep, setGuidedStep] = useState<HrGuidedPayrollStep>(initialGuidedStep ?? 1);
  const [guidedSyncBusy, setGuidedSyncBusy] = useState(false);
  const [guidedSyncResult, setGuidedSyncResult] = useState<HrPayrollGuidedSyncAllResult | null>(
    null,
  );
  const [guidedSyncError, setGuidedSyncError] = useState<string | null>(null);
  const [guidedBriefBusy, setGuidedBriefBusy] = useState(false);
  const [guidedBriefState, setGuidedBriefState] = useState<GuidedPayrollBriefState | null>(null);
  const [guidedBriefError, setGuidedBriefError] = useState<string | null>(null);
  const [guidedFlagAckTarget, setGuidedFlagAckTarget] = useState<GuidedFlagAckTarget | null>(null);
  const [guidedApproveBusy, setGuidedApproveBusy] = useState(false);
  const [guidedApproveError, setGuidedApproveError] = useState<string | null>(null);
  const [guidedApproveErrorReason, setGuidedApproveErrorReason] =
    useState<PayrollCloseFailureReason | null>(null);
  const [guidedApproveSuccessMonth, setGuidedApproveSuccessMonth] = useState<string | null>(null);
  const [guidedSendEmails, setGuidedSendEmails] = useState(false);
  const [guidedNotifyChat, setGuidedNotifyChat] = useState(false);
  const [guidedPublishBusy, setGuidedPublishBusy] = useState(false);
  const [guidedPublishResult, setGuidedPublishResult] =
    useState<HrPayrollGuidedPublishPayslipsResult | null>(null);
  const [guidedPublishError, setGuidedPublishError] = useState<string | null>(null);
  const [deepLinkMissingRun, setDeepLinkMissingRun] = useState(false);

  const mountedRef = useRef(true);
  const isActiveRef = useRef(isActiveTab);
  isActiveRef.current = isActiveTab;
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isBackgroundedRef = useRef(isBackgrounded);
  isBackgroundedRef.current = isBackgrounded;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const canAccessRef = useRef(canAccess);
  canAccessRef.current = canAccess;
  const localAuthRef = useRef(localAuth);
  localAuthRef.current = localAuth;
  const requestEpochRef = useRef(0);
  const mfaInFlightRef = useRef(false);
  const guidedStepManualRef = useRef(initialGuidedStep !== null);
  const pendingDeepLinkStepRef = useRef<HrGuidedPayrollStep | null>(null);
  const lastConsumedFocusSignalRef = useRef(0);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${role}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const prevEffectiveRunIdRef = useRef<string>('');

  const isTenantScopeCurrent = useCallback((): boolean => {
    if (isReadOnlyRef.current || !canAccessRef.current) return false;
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

  const clearVietQrUiState = useCallback(() => {
    setVietqrRequested(false);
    setVietqrFilter('all');
    setExpandedEmployeeId(null);
    setRevealedAccountIds(new Set());
    setPaidEmployeeIds(new Set());
    setCopyFeedback(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
  }, []);

  const clearGuidedPayrollUiState = useCallback(() => {
    if (pendingDeepLinkStepRef.current !== null) {
      const preservedStep = pendingDeepLinkStepRef.current;
      pendingDeepLinkStepRef.current = null;
      guidedStepManualRef.current = true;
      setGuidedStep(preservedStep);
    } else {
      guidedStepManualRef.current = false;
      setGuidedStep(1);
    }
    setGuidedSyncBusy(false);
    setGuidedSyncResult(null);
    setGuidedSyncError(null);
    setGuidedBriefBusy(false);
    setGuidedBriefState(null);
    setGuidedBriefError(null);
    setGuidedFlagAckTarget(null);
    setGuidedApproveBusy(false);
    setGuidedApproveError(null);
    setGuidedApproveErrorReason(null);
    setGuidedApproveSuccessMonth(null);
    setGuidedSendEmails(false);
    setGuidedNotifyChat(false);
    setGuidedPublishBusy(false);
    setGuidedPublishResult(null);
    setGuidedPublishError(null);
    setDeepLinkMissingRun(false);
  }, []);

  const clearSensitiveUiState = useCallback(() => {
    requestEpochRef.current += 1;
    pendingDeepLinkStepRef.current = null;
    setSelectedRunId(null);
    setNewMonthLegalEntityId(null);
    setPendingOpenedRunId(null);
    setAuditBusy(false);
    setAuditResult(null);
    setAuditError(null);
    setGlobalBriefBusy(false);
    setGlobalBriefState(null);
    setGlobalBriefError(null);
    clearVietQrUiState();
    clearGuidedPayrollUiState();
  }, [clearVietQrUiState, clearGuidedPayrollUiState]);

  const gate = useMemo(
    () =>
      createPayrollCloseGate({
        authenticate: (prompt) => localAuthRef.current.authenticate(prompt),
        level: () => localAuthRef.current.level(),
        purgeQueries: () => {
          purgePayrollCloseQueries(qc);
          purgeGlobalPayrollQueries(qc);
          purgeGuidedPayrollQueries(qc);
        },
        isScopeActive: () =>
          mountedRef.current &&
          canAccessRef.current &&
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
        canAccessRef.current &&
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
      isActiveTab: canAccess && isActiveTab,
      isAppActive,
      isBackgrounded,
      isSessionActive: isTenantScopeCurrent(),
    });
    if (
      !canAccess ||
      !isActiveTab ||
      isBackgrounded ||
      (!isAppActive && gate.snapshot().status !== 'unlocking') ||
      !isTenantScopeCurrent()
    ) {
      clearSensitiveUiState();
    }
  }, [
    gate,
    canAccess,
    currentScope,
    isActiveTab,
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
    canAccess &&
    gateState.status === 'unlocked' &&
    gateState.scopeKey === currentScope &&
    isActiveTab &&
    isAppActive &&
    !isReadOnly;

  function buildDeps(expectedScope: string) {
    return {
      client,
      isOffline: isReadOnly,
      isGateUnlocked: () => isGateUnlockedForScope(expectedScope),
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    };
  }

  function handleQueryErrorOutcome(outcome: {
    ok: false;
    reason: PayrollCloseFailureReason;
    message?: string;
  }): never {
    if (outcome.reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
    }
    if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
      gate.lock('session-inactive');
      clearSensitiveUiState();
      onScopeRevoked?.(outcome.reason);
    }
    throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
  }

  const runsQueryKey = useMemo(
    () => hrPayrollRunsQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const runsQuery = useQuery<HrPayrollRunListResult, QueryError>({
    queryKey: runsQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrPayrollRunsList(buildDeps(expectedScope));
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const runs = runsQuery.data ?? [];
  const fallbackMonth = useMemo(() => vietnamCurrentMonth(), []);
  const selection = useMemo(
    () =>
      resolvePayrollCloseSelection({
        runs,
        selectedRunId,
        fallbackMonth,
        newMonthLegalEntityId,
        pendingOpenedRunId,
      }),
    [runs, selectedRunId, fallbackMonth, newMonthLegalEntityId, pendingOpenedRunId],
  );
  const {
    selectedRun,
    effectiveRunId,
    effectiveMonth,
    effectiveLegalEntityId,
    isNewCurrentMonth,
    showNewCurrentMonthChip,
  } = selection;
  const isSelectedRunApproved = selectedRun?.status === 'approved';
  const fallbackEntityRun =
    (effectiveLegalEntityId
      ? runs.find((r) => r.legalEntityId === effectiveLegalEntityId)
      : undefined) ?? runs[0];
  const effectiveCurrency = resolveHrCurrency(
    selectedRun?.currency ?? fallbackEntityRun?.currency,
    baseCurrency,
  );
  const effectivePack = resolveHrLocalizationPack(
    selectedRun?.localizationPack ?? fallbackEntityRun?.localizationPack,
    localizationPack,
  );
  const isGlobalMode = isGlobalHrPack(effectivePack);
  const showVietQr = shouldShowVietQrSection(effectivePack, effectiveCurrency);

  // Reset per-run sensitive UI and previous-run caches whenever the active run changes (manual pick or refetch).
  useEffect(() => {
    if (prevEffectiveRunIdRef.current !== effectiveRunId) {
      const hadPrev = prevEffectiveRunIdRef.current.length > 0;
      prevEffectiveRunIdRef.current = effectiveRunId;
      if (hadPrev) {
        resetPayrollCloseRunScopedState({
          qc,
          nextRunId: effectiveRunId,
          bumpRequestEpoch: () => {
            requestEpochRef.current += 1;
          },
          clearAuditState: () => {
            setAuditBusy(false);
            setAuditResult(null);
            setAuditError(null);
          },
          clearGlobalBriefState: () => {
            setGlobalBriefBusy(false);
            setGlobalBriefState(null);
            setGlobalBriefError(null);
          },
          clearVietQrState: clearVietQrUiState,
          clearGuidedPayrollState: clearGuidedPayrollUiState,
          evictStaleAttendancePay: evictStaleRunAttendancePayQueries,
          evictStaleGuidedPayroll: evictStaleRunGuidedPayrollQueries,
        });
      }
    }
  }, [effectiveRunId, clearVietQrUiState, clearGuidedPayrollUiState, qc]);

  useEffect(() => {
    if (!gateUnlocked || guidedFocusSignal <= 0) return;
    if (initialGuidedRunId && !runsQuery.isSuccess) return;
    if (lastConsumedFocusSignalRef.current === guidedFocusSignal) return;
    lastConsumedFocusSignalRef.current = guidedFocusSignal;
    if (initialGuidedRunId) {
      const matched = runs.some((r) => r.id === initialGuidedRunId);
      if (!matched) {
        setDeepLinkMissingRun(true);
        return;
      }
      setDeepLinkMissingRun(false);
      if (
        initialGuidedStep &&
        prevEffectiveRunIdRef.current.length > 0 &&
        initialGuidedRunId !== prevEffectiveRunIdRef.current
      ) {
        pendingDeepLinkStepRef.current = initialGuidedStep;
      }
      setSelectedRunId(initialGuidedRunId);
    } else {
      setDeepLinkMissingRun(false);
    }
    if (initialGuidedStep) {
      guidedStepManualRef.current = true;
      setGuidedStep(initialGuidedStep);
    }
  }, [gateUnlocked, guidedFocusSignal, initialGuidedRunId, initialGuidedStep, runsQuery.isSuccess, runs]);

  const guidedStateQueryKey = useMemo(
    () =>
      hrGuidedPayrollStateQueryKey(
        serverUrl,
        orgSlug,
        userId,
        effectiveRunId,
        effectiveMonth,
        effectiveLegalEntityId,
      ),
    [serverUrl, orgSlug, userId, effectiveRunId, effectiveMonth, effectiveLegalEntityId],
  );

  const guidedStateQuery = useQuery<HrPayrollGuidedStateResult, QueryError>({
    queryKey: guidedStateQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrGuidedPayrollState(
        buildDeps(expectedScope),
        {
          ...(effectiveRunId ? { runId: effectiveRunId } : {}),
          month: effectiveMonth,
          legalEntityId: effectiveLegalEntityId,
        },
        role,
      );
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const guidedAiStatusQueryKey = useMemo(
    () => hrGuidedPayrollAiStatusQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const guidedAiStatusQuery = useQuery<HrPayrollGuidedAiStatusResult, QueryError>({
    queryKey: guidedAiStatusQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrGuidedPayrollAiStatus(buildDeps(expectedScope), role);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess,
    retry: false,
    staleTime: 30_000,
    gcTime: 0,
  });

  useEffect(() => {
    const recommended = guidedStateQuery.data?.recommendedStep;
    if (recommended && !guidedStepManualRef.current) {
      setGuidedStep(recommended);
    }
  }, [guidedStateQuery.data?.recommendedStep]);

  const closeHubQueryKey = useMemo(
    () =>
      hrPayrollCloseHubQueryKey(
        serverUrl,
        orgSlug,
        userId,
        effectiveMonth,
        effectiveLegalEntityId,
      ),
    [serverUrl, orgSlug, userId, effectiveMonth, effectiveLegalEntityId],
  );

  const closeHubQuery = useQuery<HrPayrollCloseHubResult, QueryError>({
    queryKey: closeHubQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrPayrollCloseHub(buildDeps(expectedScope), {
        month: effectiveMonth,
        legalEntityId: effectiveLegalEntityId,
      });
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const aiStatusQueryKey = useMemo(
    () => hrPayrollCloseAiStatusQueryKey(serverUrl, orgSlug, userId, effectiveLegalEntityId),
    [serverUrl, orgSlug, userId, effectiveLegalEntityId],
  );

  const aiStatusQuery = useQuery<HrPayrollCloseHubAiStatus, QueryError>({
    queryKey: aiStatusQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrPayrollCloseHubAiStatus(buildDeps(expectedScope), {
        legalEntityId: effectiveLegalEntityId,
      });
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess && !isGlobalMode,
    retry: false,
    staleTime: 30_000,
    gcTime: 0,
  });

  const globalAiStatusQueryKey = useMemo(
    () => hrGlobalPayrollAiStatusQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const globalAiStatusQuery = useQuery<HrGlobalPayrollAiStatusResult, QueryError>({
    queryKey: globalAiStatusQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrGlobalPayrollAiStatus(buildDeps(expectedScope), role);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess && isGlobalMode,
    retry: false,
    staleTime: 30_000,
    gcTime: 0,
  });

  const bankSummaryQueryKey = useMemo(
    () => hrPayrollBankSummaryQueryKey(serverUrl, orgSlug, userId, effectiveRunId),
    [serverUrl, orgSlug, userId, effectiveRunId],
  );

  const bankSummaryQuery = useQuery<HrBankFileSummary, QueryError>({
    queryKey: bankSummaryQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrPayrollBankFileSummary(buildDeps(expectedScope), effectiveRunId);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && isSelectedRunApproved && effectiveRunId.length > 0,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const branchCostQueryKey = useMemo(
    () =>
      hrBranchPayrollCostQueryKey(
        serverUrl,
        orgSlug,
        userId,
        effectiveRunId,
        effectiveMonth,
        effectiveLegalEntityId,
        locale,
      ),
    [serverUrl, orgSlug, userId, effectiveRunId, effectiveMonth, effectiveLegalEntityId, locale],
  );

  const branchCostQuery = useQuery<HrBranchPayrollCostResult, QueryError>({
    queryKey: branchCostQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrBranchPayrollCost(
        buildDeps(expectedScope),
        {
          ...(effectiveRunId ? { runId: effectiveRunId } : {}),
          month: effectiveMonth,
          legalEntityId: effectiveLegalEntityId,
          lang: locale,
        },
        role,
      );
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const attendancePayPreviewQueryKey = useMemo(
    () => hrAttendancePayPreviewQueryKey(serverUrl, orgSlug, userId, effectiveRunId),
    [serverUrl, orgSlug, userId, effectiveRunId],
  );

  const attendancePayPreviewQuery = useQuery<HrAttendancePayPreviewResult, QueryError>({
    queryKey: attendancePayPreviewQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrAttendancePayPreview(
        buildDeps(expectedScope),
        effectiveRunId,
        role,
      );
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      return outcome.value;
    },
    enabled: gateUnlocked && runsQuery.isSuccess && effectiveRunId.length > 0,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const vietqrQueryKey = useMemo(
    () => hrPayrollVietQrQueryKey(serverUrl, orgSlug, userId, effectiveRunId),
    [serverUrl, orgSlug, userId, effectiveRunId],
  );

  const vietqrQuery = useQuery<HrPayrollVietQrList, QueryError>({
    queryKey: vietqrQueryKey,
    queryFn: async ({ signal }) => {
      const expectedScope = currentScope;
      if (!isGateUnlockedForScope(expectedScope)) throw new Error('stale-session');
      const outcome = await loadHrPayrollVietQrList(buildDeps(expectedScope), effectiveRunId);
      if (signal.aborted || !isGateUnlockedForScope(expectedScope)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) return handleQueryErrorOutcome(outcome);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);
      return outcome.value;
    },
    enabled:
      gateUnlocked &&
      showVietQr &&
      vietqrRequested &&
      isSelectedRunApproved &&
      effectiveRunId.length > 0,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const vietqrData = gateUnlocked && vietqrRequested ? (vietqrQuery.data ?? null) : null;
  const visibleVietQrItems = useMemo(
    () => (vietqrData ? filterVietQrItems(vietqrData.items, vietqrFilter) : []),
    [vietqrData, vietqrFilter],
  );

  const expandedVietQrItem = useMemo(
    () =>
      expandedEmployeeId
        ? (visibleVietQrItems.find((item) => item.employeeId === expandedEmployeeId) ?? null)
        : null,
    [expandedEmployeeId, visibleVietQrItems],
  );

  // Encode local BMP QR ONLY for the single currently expanded employee row (never 100 QRs at once).
  const expandedQrBmp = useMemo(() => {
    if (
      !gateUnlocked ||
      !expandedVietQrItem ||
      expandedVietQrItem.status !== 'ready' ||
      !expandedVietQrItem.qrPayload
    ) {
      return null;
    }
    return buildVietQrBmpDataUri(expandedVietQrItem.qrPayload);
  }, [gateUnlocked, expandedVietQrItem]);

  async function handleUnlock() {
    if (!canAccess || isReadOnly || !isActiveTab || !isAppActive || gateState.status === 'unlocking') {
      return;
    }
    setMfaFeedback(null);
    await gate.unlock(
      currentScope,
      isGlobalMode ? t('hr.payrollClose.global.gate.prompt') : t('hr.payrollClose.gate.prompt'),
    );
  }

  function handleHidePayroll() {
    gate.lock('user-hide');
    clearSensitiveUiState();
  }

  function handleRefresh() {
    if (
      !canRefreshPayrollClose({
        gateUnlocked,
        isReadOnly,
        syncBusy: guidedSyncBusy,
        publishBusy: guidedPublishBusy,
        approveBusy: guidedApproveBusy,
      })
    ) {
      return;
    }
    requestEpochRef.current += 1;
    setAuditBusy(false);
    setAuditResult(null);
    setAuditError(null);
    setGlobalBriefBusy(false);
    setGlobalBriefState(null);
    setGlobalBriefError(null);
    setGuidedSyncResult(null);
    setGuidedSyncError(null);
    setGuidedBriefBusy(false);
    setGuidedBriefState(null);
    setGuidedBriefError(null);
    setGuidedFlagAckTarget(null);
    setGuidedApproveError(null);
    setGuidedApproveErrorReason(null);
    setGuidedPublishResult(null);
    setGuidedPublishError(null);
    setDeepLinkMissingRun(false);
    setMfaFeedback(null);
    void runsQuery.refetch();
    void closeHubQuery.refetch();
    void guidedStateQuery.refetch();
    void guidedAiStatusQuery.refetch();
    if (isGlobalMode) {
      void globalAiStatusQuery.refetch();
    } else {
      void aiStatusQuery.refetch();
    }
    void branchCostQuery.refetch();
    if (effectiveRunId) {
      void attendancePayPreviewQuery.refetch();
    }
    if (isSelectedRunApproved && effectiveRunId) {
      void bankSummaryQuery.refetch();
      if (showVietQr && vietqrRequested) {
        void vietqrQuery.refetch();
      }
    }
  }

  function handleSelectRun(runId: string) {
    if (runId === NEW_CURRENT_MONTH_RUN_SENTINEL) {
      if (isNewCurrentMonth) return;
      setNewMonthLegalEntityId(selectedRun?.legalEntityId ?? runs[0]?.legalEntityId ?? null);
    } else if (runId === effectiveRunId) {
      return;
    } else {
      setNewMonthLegalEntityId(null);
    }
    pendingDeepLinkStepRef.current = null;
    setPendingOpenedRunId(null);
    setDeepLinkMissingRun(false);
    setSelectedRunId(runId);
    resetPayrollCloseRunScopedState({
      qc,
      nextRunId: runId === NEW_CURRENT_MONTH_RUN_SENTINEL ? '' : runId,
      bumpRequestEpoch: () => {
        requestEpochRef.current += 1;
      },
      clearAuditState: () => {
        setAuditBusy(false);
        setAuditResult(null);
        setAuditError(null);
      },
      clearGlobalBriefState: () => {
        setGlobalBriefBusy(false);
        setGlobalBriefState(null);
        setGlobalBriefError(null);
      },
      clearVietQrState: clearVietQrUiState,
      clearGuidedPayrollState: clearGuidedPayrollUiState,
      evictStaleAttendancePay: evictStaleRunAttendancePayQueries,
      evictStaleGuidedPayroll: evictStaleRunGuidedPayrollQueries,
    });
  }

  function handleSelectGuidedStep(step: HrGuidedPayrollStep) {
    guidedStepManualRef.current = true;
    setGuidedStep(step);
  }

  async function handleGuidedSyncAll() {
    if (!gateUnlocked || isReadOnly || guidedSyncBusy) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    const targetRunId = guidedStateQuery.data?.inputs.run.runId ?? (effectiveRunId || null);
    setGuidedSyncBusy(true);
    setGuidedSyncError(null);
    setGuidedSyncResult(null);
    try {
      const outcome = await runHrGuidedPayrollSyncAll(
        buildDeps(callScope),
        {
          ...(targetRunId ? { runId: targetRunId } : {}),
          month: guidedStateQuery.data?.month ?? effectiveMonth,
          legalEntityId: guidedStateQuery.data?.legalEntityId ?? effectiveLegalEntityId,
          openIfMissing: !targetRunId,
        },
        role,
      );
      if (
        !isTenantCurrent({
          capturedScope: callScope,
          currentScope: scopeRef.current,
          capturedEpoch: callEpoch,
          currentEpoch: requestEpochRef.current,
          isMounted: mountedRef.current,
          isGateUnlocked: isGateUnlockedForScope(callScope),
        })
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        setGuidedSyncError(t(payrollCloseFailureMessageKey(outcome.reason)));
        return;
      }
      setGuidedSyncResult(outcome.value);
      setGuidedBriefState(null);
      setGuidedBriefError(null);
      setGuidedFlagAckTarget(null);
      if (outcome.value.openedRun && outcome.value.runId) {
        setPendingOpenedRunId(outcome.value.runId);
        await runsQuery.refetch();
        if (
          !isTenantCurrent({
            capturedScope: callScope,
            currentScope: scopeRef.current,
            capturedEpoch: callEpoch,
            currentEpoch: requestEpochRef.current,
            isMounted: mountedRef.current,
            isGateUnlocked: isGateUnlockedForScope(callScope),
          })
        ) {
          return;
        }
        if (selectedRunId !== NEW_CURRENT_MONTH_RUN_SENTINEL) {
          setSelectedRunId(outcome.value.runId);
        }
        setPendingOpenedRunId(null);
      } else {
        void runsQuery.refetch();
      }
      void guidedStateQuery.refetch();
      void closeHubQuery.refetch();
      void branchCostQuery.refetch();
      if (effectiveRunId) {
        void attendancePayPreviewQuery.refetch();
      }
    } finally {
      if (mountedRef.current && requestEpochRef.current === callEpoch) {
        setGuidedSyncBusy(false);
      }
    }
  }

  async function handleGuidedGenerateBrief() {
    const stateSnapshot = guidedStateQuery.data;
    if (!gateUnlocked || isReadOnly || guidedBriefBusy || !stateSnapshot) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    setGuidedBriefBusy(true);
    setGuidedBriefError(null);
    try {
      const outcome = await runHrGuidedPayrollBrief(
        buildDeps(callScope),
        {
          ...(stateSnapshot.inputs.run.runId ? { runId: stateSnapshot.inputs.run.runId } : {}),
          month: stateSnapshot.month,
          legalEntityId: stateSnapshot.legalEntityId,
          lang: locale,
        },
        role,
      );
      if (
        !isTenantCurrent({
          capturedScope: callScope,
          currentScope: scopeRef.current,
          capturedEpoch: callEpoch,
          currentEpoch: requestEpochRef.current,
          isMounted: mountedRef.current,
          isGateUnlocked: isGateUnlockedForScope(callScope),
        })
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
          setGuidedBriefError(t(payrollCloseFailureMessageKey(outcome.reason)));
          return;
        }
        const fallbackReason = outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
        setGuidedBriefError(t(payrollCloseFailureMessageKey(outcome.reason)));
        setGuidedBriefState({
          source: 'local',
          runId: stateSnapshot.inputs.run.runId ?? null,
          fingerprint: stateSnapshot.inputs.run.fingerprint ?? null,
          data: buildDeterministicGuidedPayrollBrief({
            state: stateSnapshot,
            locale,
            orgBaseCurrency: baseCurrency,
            reason: fallbackReason,
          }),
        });
        return;
      }
      setGuidedBriefState({
        source: 'server',
        runId: stateSnapshot.inputs.run.runId ?? null,
        fingerprint: stateSnapshot.inputs.run.fingerprint ?? null,
        data: outcome.value,
      });
    } finally {
      if (mountedRef.current && requestEpochRef.current === callEpoch) {
        setGuidedBriefBusy(false);
      }
    }
  }

  async function handleGuidedApproveRun() {
    const stateSnapshot = guidedStateQuery.data;
    const targetRunId = stateSnapshot?.inputs.run.runId ?? '';
    const targetFingerprint = stateSnapshot?.inputs.run.fingerprint ?? '';
    const targetMonth = stateSnapshot?.month ?? effectiveMonth;
    if (effectiveRunId && targetRunId && targetRunId !== effectiveRunId) {
      return;
    }
    const targetAcceptFlags = isGuidedFlagAckValid(
      guidedFlagAckTarget,
      targetRunId,
      targetFingerprint,
    );
    if (
      !gateUnlocked ||
      isReadOnly ||
      guidedApproveBusy ||
      mfaInFlightRef.current ||
      !targetRunId ||
      !targetFingerprint
    ) {
      return;
    }
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    mfaInFlightRef.current = true;
    setGuidedApproveBusy(true);
    setGuidedApproveError(null);
    setGuidedApproveErrorReason(null);
    setGuidedApproveSuccessMonth(null);
    try {
      let outcome = await approveHrPayrollRun(
        buildDeps(callScope),
        { runId: targetRunId, fingerprint: targetFingerprint, acceptFlags: targetAcceptFlags },
        role,
      );
      if (
        !isTenantCurrent({
          capturedScope: callScope,
          currentScope: scopeRef.current,
          capturedEpoch: callEpoch,
          currentEpoch: requestEpochRef.current,
          isMounted: mountedRef.current,
          isGateUnlocked: isGateUnlockedForScope(callScope),
        })
      ) {
        return;
      }
      if (!outcome.ok && outcome.reason === 'kernel-step-up') {
        const mfa = await session.stepUpMfa();
        if (!mountedRef.current || scopeRef.current !== callScope) return;
        if (!mfa.ok) {
          const msg =
            mfa.reason === 'cancelled'
              ? t('stepUp.mfaCancelled')
              : mfa.reason === 'account-mismatch'
                ? t('stepUp.accountMismatch')
                : t('stepUp.mfaFailed');
          setMfaFeedback(msg);
          setGuidedApproveError(msg);
          return;
        }
        setNeedsMfaStepUp(false);
        setMfaFeedback(null);
        if (!isActiveRef.current || !isTenantScopeCurrent()) return;
        if (gate.snapshot().status !== 'unlocked' || gate.snapshot().scopeKey !== callScope) {
          const unlocked = await gate.unlock(
            callScope,
            isGlobalMode
              ? t('hr.payrollClose.global.gate.prompt')
              : t('hr.payrollClose.gate.prompt'),
          );
          if (!unlocked.ok) return;
        }
        if (!isGateUnlockedForScope(callScope)) return;
        setGuidedApproveBusy(true);
        setSelectedRunId(targetRunId);
        guidedStepManualRef.current = true;
        setGuidedStep(3);
        const postUnlockEpoch = requestEpochRef.current;
        outcome = await approveHrPayrollRun(
          buildDeps(callScope),
          { runId: targetRunId, fingerprint: targetFingerprint, acceptFlags: targetAcceptFlags },
          role,
        );
        if (
          !isTenantCurrent({
            capturedScope: callScope,
            currentScope: scopeRef.current,
            capturedEpoch: postUnlockEpoch,
            currentEpoch: requestEpochRef.current,
            isMounted: mountedRef.current,
            isGateUnlocked: isGateUnlockedForScope(callScope),
          })
        ) {
          return;
        }
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'scheduled-pay-changes-due') {
          void guidedStateQuery.refetch();
        }
        setGuidedApproveErrorReason(outcome.reason);
        setGuidedApproveError(t(payrollCloseFailureMessageKey(outcome.reason)));
        return;
      }
      setGuidedBriefState(null);
      setGuidedBriefError(null);
      setGuidedFlagAckTarget(null);
      setGuidedApproveSuccessMonth(targetMonth);
      void runsQuery.refetch();
      void guidedStateQuery.refetch();
      void closeHubQuery.refetch();
      void bankSummaryQuery.refetch();
    } finally {
      mfaInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) {
        setGuidedApproveBusy(false);
      }
    }
  }

  async function handleGuidedPublishPayslips(retryEmailsOnly: boolean) {
    const stateRunId = guidedStateQuery.data?.inputs.run.runId ?? '';
    if (effectiveRunId && stateRunId && stateRunId !== effectiveRunId) {
      return;
    }
    const targetRunId = effectiveRunId || stateRunId;
    const targetMonth = effectiveRunId
      ? (selectedRun?.month ?? effectiveMonth)
      : (guidedStateQuery.data?.month ?? effectiveMonth);
    if (!gateUnlocked || isReadOnly || guidedPublishBusy || !targetRunId) return;
    const callScope = scopeRef.current;
    const callEpoch = requestEpochRef.current;
    setGuidedPublishBusy(true);
    setGuidedPublishError(null);
    try {
      let outcome: PayrollCloseActionOutcome<HrPayrollGuidedPublishPayslipsResult>;
      if (retryEmailsOnly) {
        const retryOutcome = await retryFailedHrPayslipEmails(
          buildDeps(callScope),
          targetRunId,
          role,
        );
        outcome = retryOutcome.ok
          ? {
              ok: true,
              value: mapRetryFailedEmailResultToPublishSummary(retryOutcome.value, targetMonth),
            }
          : retryOutcome;
      } else {
        outcome = await publishHrGuidedPayslips(
          buildDeps(callScope),
          {
            runId: targetRunId,
            publishReceipts: true,
            sendEmails: guidedSendEmails,
            notifyChat: guidedNotifyChat,
          },
          role,
        );
      }
      if (
        !isTenantCurrent({
          capturedScope: callScope,
          currentScope: scopeRef.current,
          capturedEpoch: callEpoch,
          currentEpoch: requestEpochRef.current,
          isMounted: mountedRef.current,
          isGateUnlocked: isGateUnlockedForScope(callScope),
        })
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        setGuidedPublishError(t(payrollCloseFailureMessageKey(outcome.reason)));
        return;
      }
      setGuidedPublishResult(outcome.value);
      void guidedStateQuery.refetch();
      void closeHubQuery.refetch();
    } finally {
      if (mountedRef.current && requestEpochRef.current === callEpoch) {
        setGuidedPublishBusy(false);
      }
    }
  }

  async function handleRunGlobalLyBrief() {
    if (!gateUnlocked || isReadOnly || globalBriefBusy || !selectedRun) return;
    const callScope = currentScope;
    const callEpoch = requestEpochRef.current;
    setGlobalBriefBusy(true);
    setGlobalBriefError(null);
    try {
      const outcome = await runHrGlobalPayrollBrief(
        buildDeps(callScope),
        { runId: selectedRun.id, lang: locale },
        role,
      );
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
          setGlobalBriefError(t(payrollCloseFailureMessageKey(outcome.reason)));
          return;
        }
        const fallbackReason = outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
        setGlobalBriefError(t(payrollCloseFailureMessageKey(outcome.reason)));
        setGlobalBriefState({
          source: 'local',
          data: buildDeterministicGlobalPayrollBrief({
            run: selectedRun,
            locale,
            orgBaseCurrency: baseCurrency,
            missingPayoutCount:
              bankSummaryQuery.data?.missingAccountCount ??
              closeHubQuery.data?.gates.disbursementBank.missingBankCount ??
              null,
            // Do not pass Close Hub's >20% / refused-lines anomaly count into the >=25% Global check.
            varianceAnomalyCount: null,
            reason: fallbackReason,
          }),
        });
        return;
      }
      setGlobalBriefState({ source: 'server', data: outcome.value });
    } finally {
      if (mountedRef.current && requestEpochRef.current === callEpoch) {
        setGlobalBriefBusy(false);
      }
    }
  }

  async function handleRunLyAudit() {
    if (!gateUnlocked || isReadOnly || auditBusy) return;
    const callScope = currentScope;
    const callEpoch = requestEpochRef.current;
    setAuditBusy(true);
    setAuditError(null);
    try {
      const outcome = await runHrPayrollCloseHubAudit(buildDeps(callScope), {
        month: effectiveMonth,
        legalEntityId: effectiveLegalEntityId,
        lang: locale,
        withAi: true,
      });
      if (requestEpochRef.current !== callEpoch || !isGateUnlockedForScope(callScope)) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          gate.lock('session-inactive');
          clearSensitiveUiState();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        setAuditError(t(payrollCloseFailureMessageKey(outcome.reason)));
        return;
      }
      setAuditResult(outcome.value);
    } finally {
      if (mountedRef.current && requestEpochRef.current === callEpoch) {
        setAuditBusy(false);
      }
    }
  }

  function handleLoadVietQr() {
    if (!gateUnlocked || isReadOnly || !isSelectedRunApproved || !effectiveRunId) return;
    setMfaFeedback(null);
    setCopyFeedback(null);
    if (!vietqrRequested) {
      setVietqrRequested(true);
    } else {
      void vietqrQuery.refetch();
    }
  }

  function handleHideVietQr() {
    clearVietQrUiState();
    void Promise.resolve(qc.cancelQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX })).catch(
      () => undefined,
    );
    qc.removeQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
  }

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa || mfaInFlightRef.current) return;
    const callScope = scopeRef.current;
    const targetRunId = effectiveRunId;
    const wasVietQrRequested = vietqrRequested;
    mfaInFlightRef.current = true;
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
      if (gate.snapshot().status !== 'unlocked' || gate.snapshot().scopeKey !== callScope) {
        const unlocked = await gate.unlock(
          callScope,
          isGlobalMode ? t('hr.payrollClose.global.gate.prompt') : t('hr.payrollClose.gate.prompt'),
        );
        if (!unlocked.ok) return;
      }
      if (!isGateUnlockedForScope(callScope)) return;
      if (targetRunId) {
        setSelectedRunId(targetRunId);
      }
      if (wasVietQrRequested && targetRunId && showVietQr) {
        // Re-enable vietqrQuery cleanly via state (browser backgrounding may have cleared vietqrRequested).
        setVietqrRequested(true);
        void qc.invalidateQueries({ queryKey: HR_PAYROLL_VIETQR_QUERY_PREFIX });
      } else {
        void closeHubQuery.refetch();
        void guidedStateQuery.refetch();
        void guidedAiStatusQuery.refetch();
        void branchCostQuery.refetch();
        if (isGlobalMode) {
          void globalAiStatusQuery.refetch();
        }
        if (targetRunId) {
          void attendancePayPreviewQuery.refetch();
        }
      }
    } finally {
      mfaInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  function handleSelectVietQrFilter(next: VietQrFilter) {
    setVietqrFilter(next);
    setExpandedEmployeeId(null);
    setRevealedAccountIds(new Set());
    setCopyFeedback(null);
  }

  function handleToggleExpand(employeeId: string) {
    setCopyFeedback(null);
    // Clear any previously revealed account numbers on collapse or switching expanded card.
    setRevealedAccountIds(new Set());
    setExpandedEmployeeId((prev) => (prev === employeeId ? null : employeeId));
  }

  function handleToggleRevealAccount(employeeId: string) {
    setRevealedAccountIds((prev) => {
      const next = new Set(prev);
      if (next.has(employeeId)) {
        next.delete(employeeId);
      } else {
        next.add(employeeId);
      }
      return next;
    });
  }

  function handleTogglePaid(runId: string, employeeId: string) {
    const key = `${runId}:${employeeId}`;
    setPaidEmployeeIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleCopyField(employeeId: string, value: string, fieldKey: MessageKey) {
    const callScope = scopeRef.current;
    const copied = await activeSharePort.copyText(value);
    if (!mountedRef.current || !isGateUnlockedForScope(callScope)) return;
    setCopyFeedback({
      employeeId,
      tone: copied ? 'info' : 'warn',
      message: copied
        ? t('hr.payrollClose.vietqr.copiedFeedback', { field: t(fieldKey) })
        : t('hr.payrollClose.vietqr.copyFailed'),
    });
  }

  async function handleShareItem(item: HrPayrollVietQrItem) {
    const callScope = scopeRef.current;
    const message = buildVietQrShareText({
      item,
      month: vietqrData?.month ?? effectiveMonth,
      locale,
      currency: effectiveCurrency,
      labels: {
        heading: t('hr.payrollClose.vietqr.shareHeading'),
        recipient: t('hr.payrollClose.vietqr.shareRecipient'),
        bank: t('hr.payrollClose.vietqr.shareBank'),
        account: t('hr.payrollClose.vietqr.shareAccount'),
        amount: t('hr.payrollClose.vietqr.shareAmount'),
        memo: t('hr.payrollClose.vietqr.shareMemo'),
        disclaimer: t('hr.payrollClose.vietqr.disclaimer'),
      },
    });
    const outcome = await activeSharePort.shareText({
      title: `${t('hr.payrollClose.vietqr.shareHeading')} (${vietqrData?.month ?? effectiveMonth})`,
      message,
    });
    if (!mountedRef.current || !isGateUnlockedForScope(callScope)) return;
    if (outcome === 'shared') {
      setCopyFeedback({
        employeeId: item.employeeId,
        tone: 'info',
        message: t('hr.payrollClose.vietqr.sharedFeedback'),
      });
    } else if (outcome === 'unavailable') {
      setCopyFeedback({
        employeeId: item.employeeId,
        tone: 'warn',
        message: t('hr.payrollClose.vietqr.shareUnavailable'),
      });
    }
  }

  if (!canAccess) {
    return (
      <View style={[styles.scrollContainer, { backgroundColor: palette.background, padding: 16, gap: 12 }]}>
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.payrollClose.error.forbidden')}</Body>
        </Banner>
      </View>
    );
  }

  const runsErrorReason =
    runsQuery.isError && runsQuery.error.message !== 'stale-session'
      ? (runsQuery.error.reason ?? 'refused')
      : null;
  const hubErrorReason =
    closeHubQuery.isError && closeHubQuery.error.message !== 'stale-session'
      ? (closeHubQuery.error.reason ?? 'refused')
      : null;
  const bankErrorReason =
    bankSummaryQuery.isError && bankSummaryQuery.error.message !== 'stale-session'
      ? (bankSummaryQuery.error.reason ?? 'refused')
      : null;
  const branchCostErrorReason =
    branchCostQuery.isError && branchCostQuery.error.message !== 'stale-session'
      ? (branchCostQuery.error.reason ?? 'refused')
      : null;
  const attendancePayErrorReason =
    attendancePayPreviewQuery.isError && attendancePayPreviewQuery.error.message !== 'stale-session'
      ? (attendancePayPreviewQuery.error.reason ?? 'refused')
      : null;
  const guidedErrorReason =
    guidedStateQuery.isError && guidedStateQuery.error.message !== 'stale-session'
      ? (guidedStateQuery.error.reason ?? 'refused')
      : null;
  const vietqrErrorReason =
    vietqrQuery.isError && vietqrQuery.error.message !== 'stale-session'
      ? (vietqrQuery.error.reason ?? 'refused')
      : null;

  const showMfaBanner = needsMfaStepUp || vietqrErrorReason === 'kernel-step-up';
  const auditDisplay = auditResult ? resolvePayrollCloseAuditDisplay(auditResult) : null;
  const closeHub = closeHubQuery.data ?? null;
  const visibleCloseSteps = closeHub
    ? filterCloseHubStepsForPack(closeHub.steps, effectivePack)
    : [];
  const visibleCloseReadiness = resolveVisibleCloseHubReadiness(visibleCloseSteps);
  const visibleOverallStatus = closeHub
    ? resolveVisibleCloseHubOverallStatus({
        steps: visibleCloseSteps,
        runState: closeHub.gates.runApproval.runState,
        fallbackOverallStatus: closeHub.overallStatus,
        pack: effectivePack,
      })
    : null;
  const visibleBlockingCount = isGlobalMode
    ? visibleCloseSteps.reduce((sum, step) => sum + step.blockingCount, 0)
    : (closeHub?.blockingCount ?? 0);
  const visibleWarningCount = isGlobalMode
    ? visibleCloseSteps.reduce((sum, step) => sum + step.warningCount, 0)
    : (closeHub?.warningCount ?? 0);
  const globalBriefResult = globalBriefState?.data ?? null;
  const globalCheckItems = isGlobalMode
    ? resolveGlobalPayrollCheckDisplayItems({
        brief: selectServerGlobalPayrollBrief(globalBriefState),
        missingPayoutCount:
          bankSummaryQuery.data?.missingAccountCount ??
          closeHub?.gates.disbursementBank.missingBankCount ??
          null,
        // Keep global_net_variance_outlier unavailable until hr.payroll.globalBrief evaluates >=25%
        // same-currency calculated lines (Close Hub uses >20% and includes refused lines).
        varianceAnomalyCount: null,
        run: selectedRun,
      })
    : [];
  const attendancePayPreview = attendancePayPreviewQuery.data ?? null;
  const attendancePayReadiness = attendancePayPreview
    ? resolveAttendancePayReadiness(attendancePayPreview, effectivePack)
    : null;
  const guidedMutationBusy = guidedSyncBusy || guidedApproveBusy || guidedPublishBusy;
  const handleGuidedOpenVietQr = showVietQr ? handleLoadVietQr : undefined;
  const currentGuidedRunId = guidedStateQuery.data?.inputs.run.runId ?? null;
  const currentGuidedFingerprint = guidedStateQuery.data?.inputs.run.fingerprint ?? null;
  const guidedAcceptFlagsValid = isGuidedFlagAckValid(
    guidedFlagAckTarget,
    currentGuidedRunId,
    currentGuidedFingerprint,
  );

  const listHeader = (
    <View style={{ gap: 12 }}>
      {headerContent}

      <View style={{ gap: 6 }}>
        <SectionHeading>
          {isGlobalMode ? t('hr.payrollClose.global.title') : t('hr.payrollClose.title')}
        </SectionHeading>
        <Body tone="muted">
          {isGlobalMode ? t('hr.payrollClose.global.subtitle') : t('hr.payrollClose.subtitle')}
        </Body>
        {isGlobalMode ? (
          <View style={styles.actionsRow}>
            <Badge tone="info" label={t('hr.payrollClose.global.modeBadge')} />
            <Badge
              tone="info"
              label={t('hr.payrollClose.global.currencyBadge', { currency: effectiveCurrency })}
            />
          </View>
        ) : null}
      </View>

      {!gateUnlocked ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.payrollClose.gate.title')}
          </Text>
          <Body>
            {isGlobalMode
              ? t('hr.payrollClose.global.gate.lockedPlaceholder', { currency: effectiveCurrency })
              : t('hr.payrollClose.gate.lockedPlaceholder')}
          </Body>
          <Body tone="muted">{t('hr.payrollClose.gate.privacyHint')}</Body>
          {isReadOnly ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payrollClose.gate.offlineHint')}</Body>
            </Banner>
          ) : null}
          {gateState.lastError === 'biometric-cancelled' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payrollClose.gate.cancelled')}</Body>
            </Banner>
          ) : gateState.lastError === 'no-device-lock' ? (
            <Banner tone="danger">
              <Body tone="danger">{t('hr.payrollClose.gate.noDeviceLock')}</Body>
            </Banner>
          ) : gateState.lastError === 'biometric-error' ? (
            <Banner tone="danger">
              <Body tone="danger">{t('hr.payrollClose.gate.error')}</Body>
            </Banner>
          ) : null}
          {mfaFeedback ? (
            <Banner tone="warn">
              <Body tone="warning">{mfaFeedback}</Body>
            </Banner>
          ) : null}
          <PrimaryButton
            label={
              gateState.status === 'unlocking'
                ? t('hr.payrollClose.gate.unlockingBtn')
                : t('hr.payrollClose.gate.unlockBtn')
            }
            busy={gateState.status === 'unlocking'}
            disabled={isReadOnly || !isActiveTab || !isAppActive}
            onPress={() => void handleUnlock()}
          />
        </View>
      ) : (
        <>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('hr.payrollClose.action.hide')}
              onPress={handleHidePayroll}
            />
            <SecondaryButton
              label={t('hr.payrollClose.action.refresh')}
              disabled={isReadOnly || guidedMutationBusy}
              onPress={handleRefresh}
            />
          </View>

          {runsQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.payrollClose.loading')} />
              <Body tone="muted">{t('hr.payrollClose.loading')}</Body>
            </View>
          ) : runsErrorReason ? (
            <Banner tone="danger">
              <Body tone="danger">{t(payrollCloseFailureMessageKey(runsErrorReason))}</Body>
            </Banner>
          ) : (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.runs.heading')}
              </Text>
              {runs.length === 0 ? (
                <View style={{ gap: 4 }}>
                  <Body>{t('hr.payrollClose.runs.emptyTitle')}</Body>
                  <Body tone="muted">
                    {t('hr.payrollClose.runs.emptyHint', { month: effectiveMonth })}
                  </Body>
                </View>
              ) : (
                <>
                  <View style={styles.actionsRow}>
                    {showNewCurrentMonthChip ? (
                      <ChoiceChip
                        key={NEW_CURRENT_MONTH_RUN_SENTINEL}
                        label={t('hr.payrollClose.runs.newCurrentMonthChip', {
                          month: fallbackMonth,
                        })}
                        selected={isNewCurrentMonth}
                        disabled={guidedMutationBusy}
                        onPress={() => handleSelectRun(NEW_CURRENT_MONTH_RUN_SENTINEL)}
                      />
                    ) : null}
                    {runs.slice(0, 8).map((run) => (
                      <ChoiceChip
                        key={run.id}
                        label={`${run.month} (${t(runStateKey(run.status))})`}
                        selected={!isNewCurrentMonth && selectedRun?.id === run.id}
                        disabled={guidedMutationBusy}
                        onPress={() => handleSelectRun(run.id)}
                      />
                    ))}
                  </View>
                  {selectedRun ? (
                    <View style={{ gap: 6 }}>
                      <View style={styles.row}>
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {t('hr.payrollClose.runs.monthChip', { month: selectedRun.month })}
                        </Text>
                        <Badge
                          tone={runStatusBadgeTone(selectedRun.status)}
                          label={t(runStateKey(selectedRun.status))}
                        />
                      </View>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.runs.summaryMeta', {
                          lines: String(selectedRun.lines),
                          net: formatHrMoney(selectedRun.totals.net, effectiveCurrency, locale),
                        })}
                      </Text>
                      {selectedRun.refused > 0 ? (
                        <Badge
                          tone="danger"
                          label={t('hr.payrollClose.runs.refusedCount', {
                            count: String(selectedRun.refused),
                          })}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </>
              )}
            </View>
          )}

          {deepLinkMissingRun ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.payrollClose.error.runNotFound')}</Body>
            </Banner>
          ) : null}

          {runsQuery.isSuccess ? (
            <HrGuidedPayrollWizardCard
              state={guidedStateQuery.data ?? null}
              aiStatus={guidedAiStatusQuery.data ?? null}
              loading={guidedStateQuery.isPending}
              errorReason={guidedErrorReason}
              locale={locale}
              currency={effectiveCurrency}
              localizationPack={effectivePack}
              isReadOnly={isReadOnly}
              activeStep={guidedStep}
              onSelectStep={handleSelectGuidedStep}
              onReloadState={() => {
                setGuidedSyncResult(null);
                setGuidedBriefState(null);
                setGuidedBriefError(null);
                setGuidedApproveError(null);
                setGuidedApproveErrorReason(null);
                setGuidedPublishResult(null);
                setGuidedPublishError(null);
                void runsQuery.refetch();
                void guidedStateQuery.refetch();
              }}
              onFocusOnboardingBlockers={
                onFocusSelfOnboarding
                  ? () => onFocusSelfOnboarding({ filter: 'payroll_blocking' })
                  : undefined
              }
              onFocusScheduledPayChanges={
                onFocusJobPayChange ? () => onFocusJobPayChange({ filter: 'scheduled' }) : undefined
              }
              syncBusy={guidedSyncBusy}
              syncResult={guidedSyncResult}
              syncError={guidedSyncError}
              onSyncAll={() => void handleGuidedSyncAll()}
              briefBusy={guidedBriefBusy}
              briefResult={selectCurrentGuidedPayrollBrief(
                guidedBriefState,
                currentGuidedRunId,
                currentGuidedFingerprint,
              )}
              briefError={guidedBriefError}
              onGenerateBrief={() => void handleGuidedGenerateBrief()}
              acceptFlags={guidedAcceptFlagsValid}
              onToggleAcceptFlags={() => {
                if (!currentGuidedRunId || !currentGuidedFingerprint) {
                  setGuidedFlagAckTarget(null);
                  return;
                }
                setGuidedFlagAckTarget((prev) =>
                  isGuidedFlagAckValid(prev, currentGuidedRunId, currentGuidedFingerprint)
                    ? null
                    : { runId: currentGuidedRunId, fingerprint: currentGuidedFingerprint },
                );
              }}
              approveBusy={guidedApproveBusy}
              approveError={guidedApproveError}
              approveErrorReason={guidedApproveErrorReason}
              approveSuccessMonth={guidedApproveSuccessMonth}
              onApproveRun={() => void handleGuidedApproveRun()}
              sendEmails={guidedSendEmails}
              onToggleSendEmails={() => setGuidedSendEmails((prev) => !prev)}
              notifyChat={guidedNotifyChat}
              onToggleNotifyChat={() => setGuidedNotifyChat((prev) => !prev)}
              publishBusy={guidedPublishBusy}
              publishResult={guidedPublishResult}
              publishError={guidedPublishError}
              onPublishPayslips={() => void handleGuidedPublishPayslips(false)}
              onRetryFailedEmails={() => void handleGuidedPublishPayslips(true)}
              onOpenVietQr={handleGuidedOpenVietQr}
            />
          ) : null}

          {closeHubQuery.isPending && runsQuery.isSuccess ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.payrollClose.loading')} />
              <Body tone="muted">{t('hr.payrollClose.loading')}</Body>
            </View>
          ) : hubErrorReason ? (
            <Banner tone="danger">
              <Body tone="danger">{t(payrollCloseFailureMessageKey(hubErrorReason))}</Body>
            </Banner>
          ) : closeHub ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.payrollClose.hub.heading', { month: closeHub.month })}
                </Text>
                <Badge
                  tone={overallStatusBadgeTone(visibleOverallStatus ?? closeHub.overallStatus)}
                  label={t(overallStatusKey(visibleOverallStatus ?? closeHub.overallStatus))}
                />
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.payrollClose.hub.entityLabel', { name: closeHub.legalEntityName })}
              </Text>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                {isGlobalMode
                  ? t('hr.payrollClose.global.hub.readinessSummary', {
                      completed: String(visibleCloseReadiness.completed),
                      total: String(visibleCloseReadiness.total),
                      pct: String(visibleCloseReadiness.pct),
                    })
                  : t('hr.payrollClose.hub.readinessSummary', {
                      completed: String(closeHub.completedStagesCount),
                      pct: String(closeHub.readinessPct),
                    })}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.payrollClose.hub.countsSummary', {
                  blocking: String(visibleBlockingCount),
                  warning: String(visibleWarningCount),
                })}
              </Text>

              <View style={[styles.divider, { backgroundColor: palette.border }]} />
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.hub.totalsHeading')}
              </Text>
              <View style={{ gap: 4 }}>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payrollClose.hub.totals.gross')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {formatHrMoney(closeHub.gates.runApproval.totals.gross, effectiveCurrency, locale)}
                  </Text>
                </View>
                {!isGlobalMode ? (
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.payrollClose.hub.totals.employeeInsurance')}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {formatHrMoney(
                        closeHub.gates.runApproval.totals.employeeInsurance,
                        effectiveCurrency,
                        locale,
                      )}
                    </Text>
                  </View>
                ) : null}
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {isGlobalMode
                      ? t('hr.payrollClose.global.totals.withholding')
                      : t('hr.payrollClose.hub.totals.pit')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {formatHrMoney(closeHub.gates.runApproval.totals.pit, effectiveCurrency, locale)}
                  </Text>
                </View>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payrollClose.hub.totals.net')}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {formatHrMoney(closeHub.gates.runApproval.totals.net, effectiveCurrency, locale)}
                  </Text>
                </View>
                <View style={styles.row}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payrollClose.hub.totals.employerCost')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {formatHrMoney(
                      closeHub.gates.runApproval.totals.employerCost,
                      effectiveCurrency,
                      locale,
                    )}
                  </Text>
                </View>
              </View>

              <View style={[styles.divider, { backgroundColor: palette.border }]} />
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {isGlobalMode
                  ? t('hr.payrollClose.global.steps.heading')
                  : t('hr.payrollClose.steps.heading')}
              </Text>
              <View style={{ gap: 8 }}>
                {visibleCloseSteps.map((step) => {
                  const formatted = formatStepDetails(step, closeHub, locale, effectiveCurrency);
                  return (
                    <View
                      key={step.id}
                      style={[
                        styles.banner,
                        { borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                    >
                      <View style={styles.row}>
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                          {formatted.title}
                        </Text>
                        <Badge
                          tone={stepStatusBadgeTone(step.status)}
                          label={t(stepStatusKey(step.status))}
                        />
                      </View>
                      <Text style={[styles.meta, { color: palette.muted }]}>{formatted.detail}</Text>
                      {step.blockingCount > 0 || step.warningCount > 0 ? (
                        <Text style={[styles.meta, { color: palette.warning }]}>
                          {t('hr.payrollClose.steps.counts', {
                            blocking: String(step.blockingCount),
                            warning: String(step.warningCount),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  );
                })}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.payrollClose.steps.webHint')}
                </Text>
              </View>
            </View>
          ) : null}

          {effectiveRunId.length > 0 && runsQuery.isSuccess ? (
            attendancePayPreviewQuery.isPending ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('hr.attendancePay.sync.heading')}
                </Text>
                <ActivityIndicator accessibilityLabel={t('hr.attendancePay.sync.loading')} />
                <Body tone="muted">{t('hr.attendancePay.sync.loading')}</Body>
              </View>
            ) : attendancePayErrorReason ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t(payrollCloseFailureMessageKey(attendancePayErrorReason))}
                </Body>
              </Banner>
            ) : attendancePayPreview && attendancePayReadiness ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                ]}
              >
                <View style={styles.row}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                      {t('hr.attendancePay.sync.heading')}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.attendancePay.sync.subtitle')}
                    </Text>
                  </View>
                  <Badge
                    tone={attendancePayReadiness.tone}
                    label={
                      attendancePayReadiness.status === 'pending_sync'
                        ? t('hr.attendancePay.sync.status.pendingSync', {
                            count: String(attendancePayReadiness.changedLineCount),
                          })
                        : attendancePayReadiness.status === 'attention'
                          ? t('hr.attendancePay.sync.status.attention')
                          : t('hr.attendancePay.sync.status.synced')
                    }
                  />
                </View>

                <View style={styles.actionsRow}>
                  {attendancePayReadiness.nearMissCount > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendancePay.sync.nearMissBadge', {
                        count: String(attendancePayReadiness.nearMissCount),
                      })}
                    />
                  ) : null}
                  {!isGlobalMode && attendancePayReadiness.mealPitCapExceededCount > 0 ? (
                    <Badge
                      tone="warn"
                      label={t('hr.attendancePay.sync.mealCapExceededBadge', {
                        count: String(attendancePayReadiness.mealPitCapExceededCount),
                      })}
                    />
                  ) : null}
                  {attendancePayReadiness.manualOverrideCount > 0 ? (
                    <Badge
                      tone="info"
                      label={t('hr.attendancePay.sync.overrideCount', {
                        count: String(attendancePayReadiness.manualOverrideCount),
                      })}
                    />
                  ) : null}
                  <Badge tone="info" label={t('hr.attendancePay.sync.deterministicBadge')} />
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.attendancePay.sync.qualifiedSummary', {
                    qualified: String(attendancePayReadiness.qualifiedCount),
                    total: String(attendancePayReadiness.employeeCount),
                    forfeited: String(attendancePayReadiness.forfeitedCount),
                  })}
                </Text>

                {attendancePayReadiness.isDraftRun && attendancePayReadiness.changedLineCount > 0 ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('hr.attendancePay.sync.changedLinesHint', {
                        count: String(attendancePayReadiness.changedLineCount),
                      })}
                    </Body>
                  </Banner>
                ) : null}

                {isPositiveDecimalString(attendancePayPreview.totals.computedAttendanceBonusTotal) ||
                isPositiveDecimalString(attendancePayPreview.totals.computedPerDayAllowanceTotal) ? (
                  <View style={{ gap: 4 }}>
                    {isPositiveDecimalString(
                      attendancePayPreview.totals.computedAttendanceBonusTotal,
                    ) ? (
                      <View style={styles.row}>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.attendancePay.sync.bonusTotalLabel')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {formatHrMoney(
                            attendancePayPreview.totals.computedAttendanceBonusTotal,
                            effectiveCurrency,
                            locale,
                          )}
                        </Text>
                      </View>
                    ) : null}
                    {isPositiveDecimalString(
                      attendancePayPreview.totals.computedPerDayAllowanceTotal,
                    ) ? (
                      <>
                        <View style={styles.row}>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.attendancePay.sync.perDayTotalLabel')}
                          </Text>
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {formatHrMoney(
                              attendancePayPreview.totals.computedPerDayAllowanceTotal,
                              effectiveCurrency,
                              locale,
                            )}
                          </Text>
                        </View>
                        {!isGlobalMode ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.attendancePay.sync.perDayTaxSplit', {
                              exempt: formatHrMoney(
                                attendancePayPreview.totals.computedPerDayTaxExemptTotal,
                                effectiveCurrency,
                                locale,
                              ),
                              taxable: formatHrMoney(
                                attendancePayPreview.totals.computedPerDayTaxableTotal,
                                effectiveCurrency,
                                locale,
                              ),
                            })}
                          </Text>
                        ) : null}
                      </>
                    ) : null}
                  </View>
                ) : null}

                {attendancePayReadiness.checks.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <View style={[styles.divider, { backgroundColor: palette.border }]} />
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('hr.attendancePay.sync.checksHeading')}
                    </Text>
                    {attendancePayReadiness.checks.map((check, idx) => (
                      <View
                        key={`${check.code}-${idx}`}
                        style={[
                          styles.banner,
                          {
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                            gap: 4,
                          },
                        ]}
                      >
                        <View style={styles.actionsRow}>
                          <Badge
                            tone={deterministicCheckTone(check.severity)}
                            label={
                              check.severity === 'critical'
                                ? t('hr.branchPayrollCost.checks.severity.critical')
                                : check.severity === 'warn'
                                  ? t('hr.branchPayrollCost.checks.severity.warn')
                                  : t('hr.branchPayrollCost.checks.severity.info')
                            }
                          />
                        </View>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {formatDeterministicCheckSummary(check, locale)}
                        </Text>
                      </View>
                    ))}
                  </View>
                ) : null}

                {attendancePayReadiness.isDraftRun ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.attendancePay.sync.webSyncHint')}
                  </Text>
                ) : null}
              </View>
            ) : null
          ) : null}

          {runsQuery.isSuccess ? (
            <HrBranchPayrollCostCard
              role={role}
              locale={locale}
              baseCurrency={effectiveCurrency}
              branchCost={branchCostQuery.data ?? null}
              errorReason={branchCostErrorReason}
              isReadOnly={isReadOnly}
              onRetry={() => void branchCostQuery.refetch()}
            />
          ) : null}

          {isGlobalMode ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.primary, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.payrollClose.global.ly.heading')}
                </Text>
                <Badge tone="info" label={t('hr.payrollClose.global.ly.zeroCostBadge')} />
              </View>
              <Body tone="muted">{t('hr.payrollClose.global.ly.parityNote')}</Body>
              <View style={styles.actionsRow}>
                {globalCheckItems.map(({ check, unavailable }) => (
                  <Badge
                    key={check.code}
                    tone={unavailable ? 'info' : globalPayrollCheckTone(check)}
                    label={
                      unavailable
                        ? t(globalPayrollCheckUnavailableMessageKey(check.code))
                        : t(globalPayrollCheckCodeMessageKey(check.code), {
                            count: String(check.count),
                          })
                    }
                  />
                ))}
              </View>
              <View style={{ gap: 4 }}>
                {globalCheckItems.map(({ check, unavailable }) => (
                  <Text
                    key={`global-check:${check.code}`}
                    style={[
                      styles.meta,
                      {
                        color:
                          !unavailable && check.severity === 'warn'
                            ? palette.warning
                            : palette.muted,
                      },
                    ]}
                  >
                    {`- ${locale === 'en' ? check.summaryEn : check.summaryVi}`}
                  </Text>
                ))}
              </View>
              <Badge tone="info" label={t('hr.payrollClose.global.ly.privacyBadge')} />
              {globalAiStatusQuery.data?.aiStopped ? (
                <Body tone="muted">{t('hr.payrollClose.ly.aiStoppedHint')}</Body>
              ) : globalAiStatusQuery.data?.aiBudgetSpent ? (
                <Body tone="muted">{t('hr.payrollClose.ly.aiBudgetHint')}</Body>
              ) : null}
              <PrimaryButton
                label={
                  globalBriefBusy
                    ? t('hr.payrollClose.global.ly.busyBtn')
                    : t('hr.payrollClose.global.ly.btn')
                }
                busy={globalBriefBusy}
                disabled={isReadOnly || !selectedRun || globalBriefBusy}
                onPress={() => void handleRunGlobalLyBrief()}
              />
              {globalBriefError ? (
                <Banner tone="warn">
                  <Body tone="warning">{globalBriefError}</Body>
                </Banner>
              ) : null}
              {globalBriefResult ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                  ]}
                >
                  <View style={styles.actionsRow}>
                    <Badge
                      tone={globalBriefResult.ai.ok ? 'warn' : 'info'}
                      label={
                        globalBriefResult.ai.ok
                          ? t('hr.payrollClose.ly.draftBadge')
                          : t('hr.payrollClose.ly.fallbackBadge')
                      }
                    />
                    <Badge
                      tone={globalPayrollBriefAiReasonTone(globalBriefResult.ai.reason)}
                      label={t(globalPayrollBriefAiReasonMessageKey(globalBriefResult.ai.reason))}
                    />
                  </View>
                  <Body>{globalBriefResult.summary}</Body>
                  {globalBriefResult.highlights.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.payrollClose.ly.highlightsTitle')}
                      </Text>
                      {globalBriefResult.highlights.map((line, idx) => (
                        <Text key={`ghl-${idx}`} style={[styles.meta, { color: palette.text }]}>
                          {`- ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  {globalBriefResult.nextActions.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.payrollClose.ly.nextActionsTitle')}
                      </Text>
                      {globalBriefResult.nextActions.map((line, idx) => (
                        <Text key={`gact-${idx}`} style={[styles.meta, { color: palette.text }]}>
                          {`- ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payrollClose.ly.disclaimer')}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.ly.heading')}
              </Text>
              <Badge tone="info" label={t('hr.payrollClose.ly.privacyBadge')} />
              {aiStatusQuery.data?.aiStopped ? (
                <Body tone="muted">{t('hr.payrollClose.ly.aiStoppedHint')}</Body>
              ) : aiStatusQuery.data?.aiBudgetSpent ? (
                <Body tone="muted">{t('hr.payrollClose.ly.aiBudgetHint')}</Body>
              ) : null}
              <PrimaryButton
                label={auditBusy ? t('hr.payrollClose.ly.busyBtn') : t('hr.payrollClose.ly.btn')}
                busy={auditBusy}
                disabled={isReadOnly || closeHubQuery.isPending}
                onPress={() => void handleRunLyAudit()}
              />
              {auditError ? (
                <Banner tone="danger">
                  <Body tone="danger">{auditError}</Body>
                </Banner>
              ) : null}
              {auditDisplay ? (
                <View
                  style={[
                    styles.banner,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                  ]}
                >
                  <View style={styles.actionsRow}>
                    <Badge
                      tone={auditDisplay.isAi ? 'warn' : 'info'}
                      label={
                        auditDisplay.isAi
                          ? t('hr.payrollClose.ly.draftBadge')
                          : t('hr.payrollClose.ly.fallbackBadge')
                      }
                    />
                    <Badge tone="info" label={t(aiModeKey(auditDisplay.aiMode))} />
                  </View>
                  <Body>{auditDisplay.text}</Body>
                  {auditDisplay.highlights.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.payrollClose.ly.highlightsTitle')}
                      </Text>
                      {auditDisplay.highlights.map((line, idx) => (
                        <Text key={`hl-${idx}`} style={[styles.meta, { color: palette.text }]}>
                          {`- ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  {auditDisplay.nextActions.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.payrollClose.ly.nextActionsTitle')}
                      </Text>
                      {auditDisplay.nextActions.map((line, idx) => (
                        <Text key={`act-${idx}`} style={[styles.meta, { color: palette.text }]}>
                          {`- ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.payrollClose.ly.disclaimer')}
                  </Text>
                </View>
              ) : null}
            </View>
          )}

          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.payrollClose.bank.heading')}
            </Text>
            {!isSelectedRunApproved ? (
              <Body tone="muted">
                {isGlobalMode
                  ? t('hr.payrollClose.global.bank.approvedOnlyHint')
                  : t('hr.payrollClose.bank.approvedOnlyHint')}
              </Body>
            ) : bankSummaryQuery.isPending ? (
              <ActivityIndicator accessibilityLabel={t('hr.payrollClose.loading')} />
            ) : bankErrorReason ? (
              <Banner tone="warn">
                <Body tone="warning">{t(payrollCloseFailureMessageKey(bankErrorReason))}</Body>
              </Banner>
            ) : bankSummaryQuery.data ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.body, { color: palette.text }]}>
                  {t('hr.payrollClose.bank.payable', {
                    count: String(bankSummaryQuery.data.totalPayablePeople),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  <Badge
                    tone={bankSummaryQuery.data.missingAccountCount > 0 ? 'danger' : 'success'}
                    label={t('hr.payrollClose.bank.missingAccount', {
                      count: String(bankSummaryQuery.data.missingAccountCount),
                    })}
                  />
                  <Badge
                    tone={bankSummaryQuery.data.missingBankCount > 0 ? 'danger' : 'success'}
                    label={t('hr.payrollClose.bank.missingBank', {
                      count: String(bankSummaryQuery.data.missingBankCount),
                    })}
                  />
                </View>
                {bankSummaryQuery.data.byBank.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('hr.payrollClose.bank.byBankHeading')}
                    </Text>
                    {bankSummaryQuery.data.byBank.map((bank) => (
                      <Text key={bank.bankCode} style={[styles.meta, { color: palette.text }]}>
                        {t('hr.payrollClose.bank.bankRow', {
                          bank: bank.bankShortName,
                          code: bank.bankCode,
                          count: String(bank.count),
                        })}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </View>
            ) : null}
          </View>

          {showMfaBanner ? (
            <Banner tone="warn">
              <Body tone="warning">
                {showVietQr ? t('hr.payrollClose.vietqr.mfaPrompt') : t('stepUp.kernelMfaPrompt')}
              </Body>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={
                  showVietQr
                    ? verifyingMfa
                      ? t('hr.payrollClose.vietqr.mfaVerifyingBtn')
                      : t('hr.payrollClose.vietqr.mfaBtn')
                    : verifyingMfa
                      ? t('stepUp.verifying')
                      : t('stepUp.verifyButton')
                }
                busy={verifyingMfa}
                disabled={isReadOnly}
                onPress={() => void handleVerifyMfa()}
              />
            </Banner>
          ) : null}

          {showVietQr ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.vietqr.heading')}
              </Text>
              <Banner tone="info">
                <Body tone="muted">{t('hr.payrollClose.vietqr.disclaimer')}</Body>
              </Banner>

              {!isSelectedRunApproved ? (
                <Body tone="muted">{t('hr.payrollClose.error.runNotApproved')}</Body>
              ) : (
                <>
                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={
                        vietqrQuery.isFetching
                          ? t('hr.payrollClose.vietqr.loadingBtn')
                          : t('hr.payrollClose.vietqr.loadBtn')
                      }
                      busy={vietqrQuery.isFetching}
                      disabled={isReadOnly}
                      onPress={handleLoadVietQr}
                    />
                    {vietqrData ? (
                      <SecondaryButton
                        label={t('hr.payrollClose.vietqr.hideListBtn')}
                        onPress={handleHideVietQr}
                      />
                    ) : null}
                  </View>

                  {vietqrErrorReason && vietqrErrorReason !== 'kernel-step-up' ? (
                    <Banner
                      tone={
                        vietqrErrorReason === 'vietqr-too-many-people' ||
                        vietqrErrorReason === 'run-not-approved'
                          ? 'warn'
                          : 'danger'
                      }
                    >
                      <Body
                        tone={
                          vietqrErrorReason === 'vietqr-too-many-people' ||
                          vietqrErrorReason === 'run-not-approved'
                            ? 'warning'
                            : 'danger'
                        }
                      >
                        {t(payrollCloseFailureMessageKey(vietqrErrorReason))}
                      </Body>
                    </Banner>
                  ) : null}

                  {vietqrData ? (
                    <View style={{ gap: 8 }}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.payrollClose.vietqr.summaryTotals', {
                          ready: String(vietqrData.readyCount),
                          readyTotal: formatHrMoney(vietqrData.readyTotal, effectiveCurrency, locale),
                          skipped: String(vietqrData.skippedCount),
                          total: formatHrMoney(vietqrData.total, effectiveCurrency, locale),
                        })}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.vietqr.memoLabel', { memo: vietqrData.memo })}
                      </Text>
                      <View style={styles.actionsRow}>
                        <ChoiceChip
                          label={t('hr.payrollClose.vietqr.filterAll', {
                            count: String(vietqrData.items.length),
                          })}
                          selected={vietqrFilter === 'all'}
                          onPress={() => handleSelectVietQrFilter('all')}
                        />
                        <ChoiceChip
                          label={t('hr.payrollClose.vietqr.filterReady', {
                            count: String(vietqrData.readyCount),
                          })}
                          selected={vietqrFilter === 'ready'}
                          onPress={() => handleSelectVietQrFilter('ready')}
                        />
                        <ChoiceChip
                          label={t('hr.payrollClose.vietqr.filterAttention', {
                            count: String(vietqrData.skippedCount),
                          })}
                          selected={vietqrFilter === 'attention'}
                          onPress={() => handleSelectVietQrFilter('attention')}
                        />
                      </View>
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.global.payout.heading')}
              </Text>
              <Banner tone="info">
                <Body tone="muted">
                  {t('hr.payrollClose.global.payout.hint', { currency: effectiveCurrency })}
                </Body>
              </Banner>
            </View>
          )}
        </>
      )}
    </View>
  );

  function renderVietQrRow({ item }: { item: HrPayrollVietQrItem }) {
    const isExpanded = expandedEmployeeId === item.employeeId;
    const isRevealed = isExpanded && revealedAccountIds.has(item.employeeId);
    const activeRunKey = vietqrData?.runId ?? effectiveRunId;
    const isPaid = paidEmployeeIds.has(`${activeRunKey}:${item.employeeId}`);
    const formattedAmount = formatHrMoney(item.amount, effectiveCurrency, locale);
    const bankLabel =
      item.bankShortName && item.bankCode
        ? `${item.bankShortName} (${item.bankCode})`
        : (item.bankShortName ?? item.bankCode ?? t('hr.payrollClose.vietqr.bankUnknown'));
    const rowFeedback =
      copyFeedback && copyFeedback.employeeId === item.employeeId ? copyFeedback : null;

    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
        ]}
      >
        <View style={styles.row}>
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
            {item.displayName}
          </Text>
          <Badge
            tone={vietqrStatusBadgeTone(item.status)}
            label={t(vietqrStatusKey(item.status))}
          />
        </View>

        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>{bankLabel}</Text>
          <Text style={[styles.amount, { color: palette.text }]}>{formattedAmount}</Text>
        </View>

        <Text style={[styles.meta, { color: palette.muted }]}>
          {item.maskedAccount
            ? t('hr.payrollClose.vietqr.maskedAccountLabel', { account: item.maskedAccount })
            : t('hr.payrollClose.vietqr.noAccountLabel')}
        </Text>

        <SecondaryButton
          label={
            isExpanded
              ? t('hr.payrollClose.vietqr.collapseBtn')
              : item.status === 'ready'
                ? t('hr.payrollClose.vietqr.expandBtn')
                : t('hr.payrollClose.vietqr.expandDetailBtn')
          }
          expanded={isExpanded}
          onPress={() => handleToggleExpand(item.employeeId)}
        />

        {isExpanded ? (
          <View style={{ gap: 10, paddingTop: 4 }}>
            <View style={[styles.divider, { backgroundColor: palette.border }]} />

            {item.status === 'ready' && item.qrPayload ? (
              expandedQrBmp && expandedQrBmp.ok ? (
                <View style={{ alignItems: 'center', paddingVertical: 8 }}>
                  <Image
                    source={{ uri: expandedQrBmp.uri }}
                    style={{ width: 220, height: 220 }}
                    resizeMode="contain"
                    accessibilityRole="image"
                    accessibilityLabel={t('hr.payrollClose.vietqr.qrA11y', {
                      name: item.displayName,
                      amount: formattedAmount,
                    })}
                  />
                </View>
              ) : (
                <Banner tone="warn">
                  <Body tone="warning">{t('hr.payrollClose.vietqr.qrUnavailable')}</Body>
                </Banner>
              )
            ) : null}

            {item.accountNumber ? (
              <View style={{ gap: 6 }}>
                <SecondaryButton
                  label={
                    isRevealed
                      ? t('hr.payrollClose.vietqr.hideAccountBtn')
                      : t('hr.payrollClose.vietqr.showAccountBtn')
                  }
                  expanded={isRevealed}
                  onPress={() => handleToggleRevealAccount(item.employeeId)}
                />
                {isRevealed ? (
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.payrollClose.vietqr.revealedAccountLabel', {
                      account: item.accountNumber,
                    })}
                  </Text>
                ) : null}
              </View>
            ) : null}

            <View style={styles.actionsRow}>
              {item.accountNumber ? (
                <SecondaryButton
                  label={t('hr.payrollClose.vietqr.copyAccountBtn')}
                  onPress={() =>
                    void handleCopyField(
                      item.employeeId,
                      item.accountNumber ?? '',
                      'hr.payrollClose.vietqr.fieldAccount',
                    )
                  }
                />
              ) : null}
              <SecondaryButton
                label={t('hr.payrollClose.vietqr.copyAmountBtn')}
                onPress={() =>
                  void handleCopyField(
                    item.employeeId,
                    item.amount,
                    'hr.payrollClose.vietqr.fieldAmount',
                  )
                }
              />
              <SecondaryButton
                label={t('hr.payrollClose.vietqr.copyMemoBtn')}
                onPress={() =>
                  void handleCopyField(
                    item.employeeId,
                    item.memo,
                    'hr.payrollClose.vietqr.fieldMemo',
                  )
                }
              />
              {item.qrPayload ? (
                <SecondaryButton
                  label={t('hr.payrollClose.vietqr.copyPayloadBtn')}
                  onPress={() =>
                    void handleCopyField(
                      item.employeeId,
                      item.qrPayload ?? '',
                      'hr.payrollClose.vietqr.fieldPayload',
                    )
                  }
                />
              ) : null}
            </View>

            <SecondaryButton
              label={t('hr.payrollClose.vietqr.shareBtn')}
              onPress={() => void handleShareItem(item)}
            />

            <CheckboxRow
              label={t('hr.payrollClose.vietqr.markPaidLabel')}
              checked={isPaid}
              onToggle={() => handleTogglePaid(activeRunKey, item.employeeId)}
            />

            {rowFeedback ? (
              <Banner tone={rowFeedback.tone}>
                <Body tone={rowFeedback.tone === 'warn' ? 'warning' : 'normal'}>
                  {rowFeedback.message}
                </Body>
              </Banner>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <FlatList
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      data={gateUnlocked && showVietQr && vietqrData ? visibleVietQrItems : []}
      keyExtractor={(item) => item.employeeId}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={
        gateUnlocked && showVietQr && vietqrData ? (
          <Banner tone="info">
            <Body tone="muted">{t('hr.payrollClose.vietqr.emptyFiltered')}</Body>
          </Banner>
        ) : undefined
      }
      ListFooterComponent={undefined}
      refreshControl={
        gateUnlocked && !isReadOnly ? (
          <RefreshControl
            refreshing={
              (runsQuery.isFetching && !runsQuery.isPending) ||
              (guidedStateQuery.isFetching && !guidedStateQuery.isPending) ||
              (closeHubQuery.isFetching && !closeHubQuery.isPending) ||
              (branchCostQuery.isFetching && !branchCostQuery.isPending) ||
              (attendancePayPreviewQuery.isFetching && !attendancePayPreviewQuery.isPending)
            }
            onRefresh={handleRefresh}
          />
        ) : undefined
      }
      renderItem={renderVietQrRow}
    />
  );
}
