// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39B Staff Daily Expense Approval Queue for Branch Managers (HrTeamConsoleView,
// strict zero salary/payroll queries + branch cap escalation) and Owners/Admins (HrOpsCommandView,
// deterministic Ly risk badges, task-framed Ly brief with 100% AI-off fallback, settlement actions,
// and Web handoff guidance) with 5-trigger cache purge (issue #10653).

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
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY, formatHrMoney, resolveHrCurrency } from './currency.ts';
import { vietnamCurrentMonth } from './model.ts';
import {
  approveHrStaffExpense,
  loadHrStaffExpensesForApproval,
  rejectHrStaffExpense,
  requestHrStaffExpenseBrief,
  settleHrStaffExpenseViaPayroll,
  settleHrStaffExpenseViaVoucher,
} from './staff-expense-actions.ts';
import {
  buildDeterministicStaffExpenseBrief,
  buildDeterministicStaffExpenseChecks,
  canOwnerSettleStaffExpense,
  HR_STAFF_EXPENSE_DECISION_NOTE_MAX,
  hrStaffExpensesQueryKey,
  hrStaffExpensesScopeKey,
  purgeStaffExpenseApprovalQueries,
  staffExpenseBriefAiReasonMessageKey,
  staffExpenseCategoryMessageKey,
  staffExpenseCheckCodeMessageKey,
  staffExpenseFailureMessageKey,
  staffExpenseSettlementModeMessageKey,
  staffExpenseStatusBadgeTone,
  staffExpenseStatusMessageKey,
  summarizeStaffExpensesForMonth,
  type HrStaffExpenseBriefResult,
  type HrStaffExpenseListResult,
  type HrStaffExpenseStatus,
  type HrStaffExpenseView,
  type StaffExpenseFailureReason,
} from './staff-expense-model.ts';

export interface HrStaffExpenseApprovalSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  mode: 'branch' | 'owner';
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  onDecided?: () => void;
}

type ApprovalStatusFilter = 'submitted' | 'approved' | 'rejected' | 'all';
type QueryError = Error & { reason?: StaffExpenseFailureReason };

const APPROVAL_STATUS_FILTERS: readonly ApprovalStatusFilter[] = [
  'submitted',
  'approved',
  'rejected',
  'all',
];

function approvalFilterToStatus(filter: ApprovalStatusFilter): HrStaffExpenseStatus | undefined {
  return filter === 'all' ? undefined : filter;
}

export function HrStaffExpenseApprovalSection(props: HrStaffExpenseApprovalSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    mode,
    isActive,
    isReadOnly,
    refreshSignal = 0,
    onScopeRevoked,
    onDecided,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const isOwnerMode = mode === 'owner';
  const canSettle = isOwnerMode && canOwnerSettleStaffExpense(role);

  const [statusFilter, setStatusFilter] = useState<ApprovalStatusFilter>('submitted');
  const [selectedBranchId, setSelectedBranchId] = useState<string>('');
  const [knownBranches, setKnownBranches] = useState<ReadonlyArray<{ id: string; name: string }>>(
    [],
  );
  const [rejectingClaimId, setRejectingClaimId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Inline MFA step-up state for R2 approve / settlePayroll / settleVoucher mutations
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  // Owner Ly risk brief state (tainted: true, humanApprovalRequired: true, 100% deterministic fallback)
  const [briefBusy, setBriefBusy] = useState(false);
  const [briefResult, setBriefResult] = useState<HrStaffExpenseBriefResult | null>(null);
  const [branchAccessConfirmed, setBranchAccessConfirmed] = useState(false);

  const mountedRef = useRef(true);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${mode}`;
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

  const clearTransientState = useCallback((resetLocks = false) => {
    setRejectingClaimId(null);
    setRejectNote('');
    setBriefResult(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
    if (resetLocks) {
      setBusyActionKey(null);
      setBriefBusy(false);
      setVerifyingMfa(false);
    }
  }, []);

  // Trigger 1 (unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeStaffExpenseApprovalQueries(qc);
    };
  }, [qc]);

  // Trigger 1 (tab/sub-tab leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeStaffExpenseApprovalQueries(qc);
      clearTransientState();
      setActionError(null);
      setActionSuccess(null);
    }
    prevActiveRef.current = isActive;
  }, [isActive, qc, clearTransientState]);

  // Trigger 2 (AppState inactive/background)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        purgeStaffExpenseApprovalQueries(qc);
        if (mountedRef.current) {
          clearTransientState();
        }
      }
    });
    return () => subscription.remove();
  }, [qc, clearTransientState]);

  // Trigger 3 (org/user/mode switch)
  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      purgeStaffExpenseApprovalQueries(qc);
      setStatusFilter('submitted');
      setSelectedBranchId('');
      setKnownBranches([]);
      setBranchAccessConfirmed(false);
      setActionError(null);
      setActionSuccess(null);
      clearTransientState(true);
    }
  }, [currentScope, qc, clearTransientState]);

  // Trigger 4 (session lock/revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeStaffExpenseApprovalQueries(qc);
        if (mountedRef.current) {
          setKnownBranches([]);
          setBranchAccessConfirmed(false);
          clearTransientState(true);
        }
      }
    });
  }, [qc, isTenantScopeCurrent, clearTransientState]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  const queryEnabled =
    !isReadOnly && isActive && (mode === 'branch' || canOwnerSettleStaffExpense(role));

  const listQuery = useQuery<HrStaffExpenseListResult | null, QueryError>({
    queryKey: hrStaffExpensesQueryKey(
      serverUrl,
      orgSlug,
      userId,
      mode,
      statusFilter,
      selectedBranchId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrStaffExpensesForApproval(actionDeps, {
        status: approvalFilterToStatus(statusFilter),
        workLocationId: selectedBranchId || undefined,
        limit: 100,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          mode === 'branch' &&
          (outcome.reason === 'forbidden' || outcome.reason === 'branch-forbidden')
        ) {
          // Department-only managers without branch assignments hide this card cleanly.
          return null;
        }
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeStaffExpenseApprovalQueries(qc);
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const { refetch: refetchList } = listQuery;

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (queryEnabled) {
        setActionError(null);
        setActionSuccess(null);
        setMfaFeedback(null);
        setBriefResult(null);
        void refetchList();
      }
    }
  }, [refreshSignal, queryEnabled, refetchList]);

  const data = listQuery.data ?? null;
  const items = data?.items ?? [];

  useEffect(() => {
    if (data !== null) {
      setBranchAccessConfirmed(true);
    }
  }, [data]);

  // Merge discovered branches across queries so selecting one branch never hides other branch chips
  useEffect(() => {
    if (items.length === 0) return;
    setKnownBranches((prev) => {
      const map = new Map<string, string>(prev.map((b) => [b.id, b.name]));
      let changed = false;
      for (const item of items) {
        if (item.workLocationId && item.workLocationName && !map.has(item.workLocationId)) {
          map.set(item.workLocationId, item.workLocationName);
          changed = true;
        }
      }
      if (!changed) return prev;
      return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
    });
  }, [items]);

  const branchOptions = knownBranches;

  const deterministicChecks = useMemo(
    () => briefResult?.checks ?? buildDeterministicStaffExpenseChecks(items),
    [briefResult, items],
  );

  // If owner mode is rendered for a non-owner/non-admin role, never render anything.
  if (isOwnerMode && !canOwnerSettleStaffExpense(role)) {
    return null;
  }

  // In branch mode, hide cleanly while probing before branch access is confirmed or when 403
  // forbidden (non-branch manager). Once confirmed, stay mounted across filter switches and retries.
  if (
    mode === 'branch' &&
    ((!branchAccessConfirmed && listQuery.isPending) ||
      (!listQuery.isPending && !listQuery.isError && data === null))
  ) {
    return null;
  }

  function handleMutationFailure(outcome: { ok: false; reason: StaffExpenseFailureReason }) {
    if (outcome.reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setActionError(null);
      return;
    }
    if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
      purgeStaffExpenseApprovalQueries(qc);
      onScopeRevoked?.(outcome.reason);
      return;
    }
    setActionError(t(staffExpenseFailureMessageKey(outcome.reason)));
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
      await qc.invalidateQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  async function handleApprove(item: HrStaffExpenseView) {
    if (busyActionKey !== null || isReadOnly || !item.canApprove) return;
    if (mode === 'branch' && item.exceedsBranchCap) return;
    const callScope = scopeRef.current;
    setBusyActionKey(`approve:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await approveHrStaffExpense(actionDeps, item.id);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      setActionSuccess(t('hr.staffExpenses.approval.approvedSuccess'));
      setBriefResult(null);
      await qc.invalidateQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleConfirmReject(item: HrStaffExpenseView) {
    if (busyActionKey !== null || isReadOnly || !item.canReject) return;
    const callScope = scopeRef.current;
    setBusyActionKey(`reject:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await rejectHrStaffExpense(actionDeps, item.id, rejectNote);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      setRejectingClaimId(null);
      setRejectNote('');
      setActionSuccess(t('hr.staffExpenses.approval.rejectedSuccess'));
      setBriefResult(null);
      await qc.invalidateQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleSettlePayroll(item: HrStaffExpenseView) {
    if (!canSettle || busyActionKey !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setBusyActionKey(`payroll:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await settleHrStaffExpenseViaPayroll(
        actionDeps,
        { claimId: item.id, settlementMonth: vietnamCurrentMonth() },
        role,
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      setActionSuccess(
        outcome.value.payrollSynced
          ? t('hr.staffExpenses.approval.settledPayrollSuccess', {
              month: outcome.value.settlementMonth,
            })
          : t('hr.staffExpenses.approval.settledPayrollPendingRun', {
              month: outcome.value.settlementMonth,
            }),
      );
      await qc.invalidateQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleSettleVoucher(item: HrStaffExpenseView) {
    if (!canSettle || busyActionKey !== null || isReadOnly) return;
    const callScope = scopeRef.current;
    setBusyActionKey(`voucher:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await settleHrStaffExpenseViaVoucher(
        actionDeps,
        { claimId: item.id, voucherType: 'bank_debit' },
        role,
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      setActionSuccess(
        t('hr.staffExpenses.approval.settledVoucherSuccess', {
          cash: outcome.value.cashAccount,
          expense: outcome.value.expenseAccount,
        }),
      );
      await qc.invalidateQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleRequestLyBrief() {
    if (!isOwnerMode || briefBusy || isReadOnly) return;
    const callScope = scopeRef.current;
    const currentMonth = vietnamCurrentMonth();
    setBriefBusy(true);
    setActionError(null);
    try {
      const outcome = await requestHrStaffExpenseBrief(actionDeps, {
        workLocationId: selectedBranchId || undefined,
        month: currentMonth,
        lang: locale,
      });
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        // 100% deterministic AI-off fallback when AI/brief endpoint is unavailable or throttled
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeStaffExpenseApprovalQueries(qc);
          onScopeRevoked?.(outcome.reason);
          return;
        }
        // Fetch unfiltered claims for the target month so the fallback summary matches the
        // reported period even when the queue is filtered (e.g. submitted-only); if that fails,
        // summarize only loaded claims matching `currentMonth` using exact BigInt minor units.
        const monthSnapshot = await loadHrStaffExpensesForApproval(actionDeps, {
          month: currentMonth,
          workLocationId: selectedBranchId || undefined,
          limit: 200,
        });
        if (!mountedRef.current || scopeRef.current !== callScope) return;
        const fallbackData = monthSnapshot.ok
          ? {
              claims: monthSnapshot.value.items,
              totals: monthSnapshot.value.totals,
              scope: monthSnapshot.value.scope,
            }
          : {
              ...summarizeStaffExpensesForMonth(items, currentMonth),
              scope: data?.scope ?? 'org',
            };
        setBriefResult(
          buildDeterministicStaffExpenseBrief({
            legalEntityId: fallbackData.claims[0]?.legalEntityId ?? items[0]?.legalEntityId ?? '',
            month: currentMonth,
            scope: fallbackData.scope,
            claims: fallbackData.claims,
            totals: fallbackData.totals,
            locale,
            currency,
            reason: outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable',
          }),
        );
        return;
      }
      setBriefResult(outcome.value);
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBriefBusy(false);
      }
    }
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>
          {isOwnerMode
            ? t('hr.staffExpenses.approval.ownerHeading', { count: String(items.length) })
            : t('hr.staffExpenses.approval.branchHeading', { count: String(items.length) })}
        </SectionHeading>
        <Body tone="muted">
          {isOwnerMode
            ? t('hr.staffExpenses.approval.ownerSubtitle')
            : t('hr.staffExpenses.approval.branchSubtitle')}
        </Body>
      </View>

      {/* Status Filter Chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.actionsRow}
      >
        {APPROVAL_STATUS_FILTERS.map((filter) => (
          <ChoiceChip
            key={filter}
            label={
              filter === 'all'
                ? t('hr.staffExpenses.statuses.all')
                : t(staffExpenseStatusMessageKey(filter))
            }
            selected={statusFilter === filter}
            disabled={busyActionKey !== null}
            onPress={() => {
              setStatusFilter(filter);
              setRejectingClaimId(null);
              setRejectNote('');
            }}
          />
        ))}
      </ScrollView>

      {/* Branch Filter Chips (shown only when >1 branch exists in claims or a branch filter is active) */}
      {branchOptions.length > 1 || selectedBranchId !== '' ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.staffExpenses.approval.branchFilterAll')}
            selected={selectedBranchId === ''}
            disabled={busyActionKey !== null}
            onPress={() => {
              setSelectedBranchId('');
              setBriefResult(null);
            }}
          />
          {branchOptions.map((branch) => (
            <ChoiceChip
              key={branch.id}
              label={branch.name}
              selected={selectedBranchId === branch.id}
              disabled={busyActionKey !== null}
              onPress={() => {
                setSelectedBranchId(branch.id);
                setBriefResult(null);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      {/* Owner Deterministic Ly Risk Checks (0 AI cost) + Optional Task-Framed Ly Brief */}
      {isOwnerMode ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
          ]}
        >
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('hr.staffExpenses.ly.checksHeading')}
          </Text>

          <View style={styles.actionsRow}>
            {deterministicChecks.map((check) => (
              <Badge
                key={check.code}
                tone={check.count > 0 ? 'warn' : 'info'}
                label={t(staffExpenseCheckCodeMessageKey(check.code), {
                  count: String(check.count),
                })}
              />
            ))}
          </View>

          {deterministicChecks.every((c) => c.count === 0) ? (
            <Body tone="muted">{t('hr.staffExpenses.ly.checksClean')}</Body>
          ) : null}

          <SecondaryButton
            label={
              briefBusy
                ? t('hr.staffExpenses.ly.briefRunningBtn')
                : t('hr.staffExpenses.ly.briefBtn')
            }
            busy={briefBusy}
            disabled={isReadOnly || briefBusy}
            onPress={() => void handleRequestLyBrief()}
          />

          {briefResult ? (
            <Banner tone="info">
              <View style={styles.actionsRow}>
                <Badge
                  tone={briefResult.ai.ok ? 'info' : 'warn'}
                  label={
                    briefResult.ai.ok
                      ? t('hr.staffExpenses.ly.briefTaintedBadge')
                      : t('hr.staffExpenses.ly.briefDeterministicBadge')
                  }
                />
                <Badge
                  tone="info"
                  label={t(staffExpenseBriefAiReasonMessageKey(briefResult.ai.reason))}
                />
              </View>
              <Body>{briefResult.summary}</Body>
              {briefResult.highlights.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.staffExpenses.ly.briefHighlights')}
                  </Text>
                  {briefResult.highlights.map((line, idx) => (
                    <Body key={`hl-${idx}`} tone="muted">
                      {`• ${line}`}
                    </Body>
                  ))}
                </View>
              ) : null}
              {briefResult.nextActions.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.staffExpenses.ly.briefNextActions')}
                  </Text>
                  {briefResult.nextActions.map((line, idx) => (
                    <Body key={`act-${idx}`} tone="muted">
                      {`• ${line}`}
                    </Body>
                  ))}
                </View>
              ) : null}
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.staffExpenses.ly.briefDisclaimer')}
              </Text>
            </Banner>
          ) : null}
        </View>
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

      {actionError ? (
        <Banner tone="danger">
          <Body tone="danger">{actionError}</Body>
        </Banner>
      ) : null}

      {actionSuccess ? (
        <Banner tone="info">
          <Body>{actionSuccess}</Body>
        </Banner>
      ) : null}

      {listQuery.isPending ||
      (listQuery.isError && listQuery.error.message === 'stale-session') ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.staffExpenses.approval.loading')} />
          <Body tone="muted">{t('hr.staffExpenses.approval.loading')}</Body>
        </View>
      ) : listQuery.isError ? (
        <Banner tone="danger">
          <Body tone="danger">
            {t(staffExpenseFailureMessageKey(listQuery.error.reason ?? 'refused'))}
          </Body>
          <SecondaryButton label={t('home.retry')} onPress={() => void listQuery.refetch()} />
        </Banner>
      ) : items.length === 0 ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.staffExpenses.approval.empty')}</Body>
        </Banner>
      ) : (
        <View style={{ gap: 10 }}>
          {items.map((item) => {
            const isRejecting = rejectingClaimId === item.id;
            const metaParts = [
              t(staffExpenseCategoryMessageKey(item.category)),
              formatDateShort(item.expenseOn, locale),
              item.workLocationName,
              item.departmentName,
              item.vendorName,
              item.invoiceNumber,
            ].filter((part): part is string => Boolean(part && part.trim().length > 0));
            const branchEscalated = mode === 'branch' && item.exceedsBranchCap;
            const selfBlocked =
              item.status === 'submitted' &&
              !item.canApprove &&
              !item.canReject &&
              !branchEscalated;

            return (
              <View
                key={item.id}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {item.employeeName}
                  </Text>
                  <Badge
                    tone={staffExpenseStatusBadgeTone(item.status)}
                    label={t(staffExpenseStatusMessageKey(item.status))}
                  />
                </View>

                <Text style={[styles.amount, { color: palette.text }]}>
                  {formatHrMoney(item.amount, currency, locale)}
                </Text>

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

                {branchEscalated ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {item.branchCapVnd
                        ? t('hr.staffExpenses.approval.capEscalationNotice', {
                            cap: formatHrMoney(item.branchCapVnd, currency, locale),
                          })
                        : t('hr.staffExpenses.approval.capEscalationGeneric')}
                    </Body>
                  </Banner>
                ) : null}

                {selfBlocked ? (
                  <Body tone="warning">{t('hr.staffExpenses.approval.selfBlockedNotice')}</Body>
                ) : null}

                {item.status === 'submitted' && (item.canApprove || item.canReject) ? (
                  <View style={{ gap: 8 }}>
                    <View style={styles.actionsRow}>
                      <View style={{ flex: 1, minWidth: 120 }}>
                        <PrimaryButton
                          label={
                            busyActionKey === `approve:${item.id}`
                              ? t('hr.staffExpenses.approval.approvingBtn')
                              : t('hr.staffExpenses.approval.approveBtn')
                          }
                          busy={busyActionKey === `approve:${item.id}`}
                          disabled={
                            isReadOnly ||
                            busyActionKey !== null ||
                            !item.canApprove ||
                            branchEscalated
                          }
                          onPress={() => void handleApprove(item)}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 120 }}>
                        <SecondaryButton
                          label={t('hr.staffExpenses.approval.rejectBtn')}
                          expanded={isRejecting}
                          disabled={isReadOnly || busyActionKey !== null || !item.canReject}
                          onPress={() => {
                            if (isRejecting) {
                              setRejectingClaimId(null);
                              setRejectNote('');
                            } else {
                              setRejectingClaimId(item.id);
                              setRejectNote('');
                            }
                          }}
                        />
                      </View>
                    </View>

                    {isRejecting ? (
                      <View
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                        ]}
                      >
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.staffExpenses.approval.rejectNoteLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.staffExpenses.approval.rejectNoteLabel')}
                          value={rejectNote}
                          onChangeText={setRejectNote}
                          maxLength={HR_STAFF_EXPENSE_DECISION_NOTE_MAX}
                          placeholder={t('hr.staffExpenses.approval.rejectNotePlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[
                            styles.input,
                            {
                              borderColor: palette.border,
                              color: palette.text,
                              backgroundColor: palette.background,
                            },
                          ]}
                        />
                        <View style={styles.actionsRow}>
                          <View style={{ flex: 1, minWidth: 130 }}>
                            <DangerButton
                              label={
                                busyActionKey === `reject:${item.id}`
                                  ? t('hr.staffExpenses.approval.rejectingBtn')
                                  : t('hr.staffExpenses.approval.rejectConfirmBtn')
                              }
                              busy={busyActionKey === `reject:${item.id}`}
                              disabled={isReadOnly || busyActionKey !== null}
                              onPress={() => void handleConfirmReject(item)}
                            />
                          </View>
                          <SecondaryButton
                            label={t('hr.staffExpenses.approval.rejectCancelBtn')}
                            disabled={busyActionKey !== null}
                            onPress={() => {
                              setRejectingClaimId(null);
                              setRejectNote('');
                            }}
                          />
                        </View>
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {/* Owner/Admin single-tap settlement on approved unsettled claims */}
                {canSettle && item.status === 'approved' && item.settlementMode === null ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.staffExpenses.approval.settleHeading')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <View style={{ flex: 1, minWidth: 140 }}>
                        <SecondaryButton
                          label={
                            busyActionKey === `payroll:${item.id}`
                              ? t('hr.staffExpenses.approval.settlingPayrollBtn')
                              : t('hr.staffExpenses.approval.settlePayrollBtn')
                          }
                          busy={busyActionKey === `payroll:${item.id}`}
                          disabled={isReadOnly || busyActionKey !== null}
                          onPress={() => void handleSettlePayroll(item)}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 140 }}>
                        <SecondaryButton
                          label={
                            busyActionKey === `voucher:${item.id}`
                              ? t('hr.staffExpenses.approval.settlingVoucherBtn')
                              : t('hr.staffExpenses.approval.settleVoucherBtn')
                          }
                          busy={busyActionKey === `voucher:${item.id}`}
                          disabled={isReadOnly || busyActionKey !== null}
                          onPress={() => void handleSettleVoucher(item)}
                        />
                      </View>
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {isOwnerMode ? (
        <Body tone="muted">{t('hr.staffExpenses.approval.webHandoffHint')}</Body>
      ) : null}
    </View>
  );
}
