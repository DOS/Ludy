// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Stage 39C Sales Commission Approval Queue for L1 Department Managers (HrTeamConsoleView)
// and Owners/Admins (HrOpsCommandView): strict salary isolation, deterministic Ly risk badges,
// optional task-framed Ly brief with 100% AI-off fallback, clawback visual distinction,
// approve confirmation, mandatory-note reject, anti-self-approval guardrails, and 5-trigger cache purge (issue #10858).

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
import { DEFAULT_HR_CURRENCY, resolveHrCurrency } from './currency.ts';
import {
  approveHrCommissionStatementLine,
  loadHrCommissionStatementsForApproval,
  rejectHrCommissionStatementLine,
  requestHrCommissionBrief,
} from './commission-actions.ts';
import {
  buildDeterministicCommissionBrief,
  buildDeterministicCommissionChecks,
  canOwnerManageCommissionQueue,
  commissionBriefAiReasonMessageKey,
  commissionCheckCodeMessageKey,
  commissionFailureMessageKey,
  commissionLineKindBadgeTone,
  commissionLineKindMessageKey,
  commissionSettlementBadgeTone,
  commissionSettlementMessageKey,
  commissionSourceKindMessageKey,
  commissionStatusBadgeTone,
  commissionStatusMessageKey,
  formatCommissionMoney,
  formatCommissionPercent,
  HR_COMMISSION_DECISION_NOTE_MAX,
  hrCommissionApprovalQueryKey,
  hrCommissionApprovalScopeKey,
  isNegativeMoney,
  isNonZeroMoney,
  purgeCommissionApprovalQueries,
  resolveCommissionApprovalVisibleData,
  resolveCommissionBriefFailureAction,
  resolveCommissionLinePermissions,
  type CommissionFailureReason,
  type HrCommissionBriefResult,
  type HrCommissionLineKind,
  type HrCommissionStatementLineView,
  type HrCommissionStatementListResult,
} from './commission-model.ts';
import { stepYearMonth, vietnamCurrentMonth } from './model.ts';

export interface HrCommissionApprovalSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  selfEmployeeId?: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  mode: 'manager' | 'owner';
  departmentId?: string;
  isActive: boolean;
  isReadOnly: boolean;
  refreshSignal?: number;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  onDecided?: () => void;
}

type ApprovalStatusFilter = 'draft' | 'approved' | 'rejected' | 'all';
type ApprovalKindFilter = 'all' | HrCommissionLineKind;
type QueryError = Error & { reason?: CommissionFailureReason };

const APPROVAL_STATUS_FILTERS: readonly ApprovalStatusFilter[] = [
  'draft',
  'approved',
  'rejected',
  'all',
];

const APPROVAL_KIND_FILTERS: readonly ApprovalKindFilter[] = [
  'all',
  'commission',
  'clawback',
  'adjustment',
];

export function HrCommissionApprovalSection(props: HrCommissionApprovalSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    selfEmployeeId = null,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    mode,
    departmentId = '',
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

  const [selectedMonth, setSelectedMonth] = useState<string>(() => vietnamCurrentMonth());
  const [statusFilter, setStatusFilter] = useState<ApprovalStatusFilter>('draft');
  const [kindFilter, setKindFilter] = useState<ApprovalKindFilter>('all');
  const [localDepartmentId, setLocalDepartmentId] = useState<string>('');
  const [knownDepartments, setKnownDepartments] = useState<
    ReadonlyArray<{ id: string; name: string }>
  >([]);

  const [approvingLineId, setApprovingLineId] = useState<string | null>(null);
  const [approveNote, setApproveNote] = useState('');
  const [rejectingLineId, setRejectingLineId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const [briefBusy, setBriefBusy] = useState(false);
  const [briefResult, setBriefResult] = useState<HrCommissionBriefResult | null>(null);
  const [managerAccessConfirmed, setManagerAccessConfirmed] = useState(false);

  const effectiveDepartmentId =
    !isOwnerMode && departmentId.trim().length > 0 ? departmentId.trim() : localDepartmentId;

  const mountedRef = useRef(true);
  const managerAccessConfirmedRef = useRef(managerAccessConfirmed);
  managerAccessConfirmedRef.current = managerAccessConfirmed;
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const briefReqRef = useRef(0);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${mode}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const prevDeptPropRef = useRef(departmentId);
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
    briefReqRef.current += 1;
    setBriefBusy(false);
    setApprovingLineId(null);
    setApproveNote('');
    setRejectingLineId(null);
    setRejectNote('');
    setBriefResult(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);
    if (resetLocks) {
      setBusyActionKey(null);
      setVerifyingMfa(false);
    }
  }, []);

  // Reset stale Ly brief & draft action state whenever parent team switcher changes departmentId
  useEffect(() => {
    if (prevDeptPropRef.current !== departmentId) {
      prevDeptPropRef.current = departmentId;
      briefReqRef.current += 1;
      setBriefBusy(false);
      setLocalDepartmentId('');
      setApprovingLineId(null);
      setApproveNote('');
      setRejectingLineId(null);
      setRejectNote('');
      setBriefResult(null);
      setActionError(null);
      setActionSuccess(null);
    }
  }, [departmentId]);

  // Trigger 1 (unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      purgeCommissionApprovalQueries(qc);
    };
  }, [qc]);

  // Trigger 1 (tab/sub-tab leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeCommissionApprovalQueries(qc);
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
        purgeCommissionApprovalQueries(qc);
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
      purgeCommissionApprovalQueries(qc);
      setSelectedMonth(vietnamCurrentMonth());
      setStatusFilter('draft');
      setKindFilter('all');
      setLocalDepartmentId('');
      setKnownDepartments([]);
      setManagerAccessConfirmed(false);
      setActionError(null);
      setActionSuccess(null);
      clearTransientState(true);
    }
  }, [currentScope, qc, clearTransientState]);

  // Trigger 4 (session lock/revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeCommissionApprovalQueries(qc);
        if (mountedRef.current) {
          setKnownDepartments([]);
          setManagerAccessConfirmed(false);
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
    !isReadOnly && isActive && (mode === 'manager' || canOwnerManageCommissionQueue(role));

  // Fetch the full period snapshot for (selectedMonth, effectiveDepartmentId) unfiltered by
  // status/lineKind so period summary, Art. 102 floor/carryover banner, discovered departments,
  // and deterministic Ly checks (cross-status splits & cancelled lines) stay 100% accurate.
  const listQuery = useQuery<HrCommissionStatementListResult | null, QueryError>({
    queryKey: hrCommissionApprovalQueryKey(
      serverUrl,
      orgSlug,
      userId,
      mode,
      selectedMonth,
      '',
      '',
      effectiveDepartmentId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrCommissionStatementsForApproval(actionDeps, {
        periodMonth: selectedMonth,
        departmentId: effectiveDepartmentId || undefined,
        limit: 500,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          mode === 'manager' &&
          !managerAccessConfirmedRef.current &&
          (outcome.reason === 'forbidden' || outcome.reason === 'department-forbidden')
        ) {
          return null;
        }
        if (
          (outcome.reason === 'forbidden' || outcome.reason === 'department-forbidden') &&
          mountedRef.current
        ) {
          briefReqRef.current += 1;
          setBriefBusy(false);
          setBriefResult(null);
          setApprovingLineId(null);
          setApproveNote('');
          setRejectingLineId(null);
          setRejectNote('');
        }
        if (outcome.reason === 'kernel-step-up' && mountedRef.current) {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeCommissionApprovalQueries(qc);
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      if (mountedRef.current) {
        setNeedsMfaStepUp(false);
      }
      return outcome.value;
    },
    enabled: queryEnabled,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const data = resolveCommissionApprovalVisibleData(listQuery);
  const allItems = data?.items ?? [];
  const summary = data?.summary ?? null;

  // When a period reaches the 500-row cap and a status/kind filter is active, query the server
  // with those filters applied before LIMIT 500 so older matching rows are never truncated.
  const needsServerFilter =
    queryEnabled &&
    data !== null &&
    allItems.length >= 500 &&
    (statusFilter !== 'all' || kindFilter !== 'all');

  const filteredListQuery = useQuery<HrCommissionStatementListResult, QueryError>({
    queryKey: hrCommissionApprovalQueryKey(
      serverUrl,
      orgSlug,
      userId,
      mode,
      selectedMonth,
      statusFilter === 'all' ? '' : statusFilter,
      kindFilter === 'all' ? '' : kindFilter,
      effectiveDepartmentId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrCommissionStatementsForApproval(actionDeps, {
        periodMonth: selectedMonth,
        departmentId: effectiveDepartmentId || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        lineKind: kindFilter === 'all' ? undefined : kindFilter,
        limit: 500,
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          (outcome.reason === 'forbidden' || outcome.reason === 'department-forbidden') &&
          mountedRef.current
        ) {
          briefReqRef.current += 1;
          setBriefBusy(false);
          setBriefResult(null);
          setApprovingLineId(null);
          setApproveNote('');
          setRejectingLineId(null);
          setRejectNote('');
        }
        if (outcome.reason === 'kernel-step-up' && mountedRef.current) {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeCommissionApprovalQueries(qc);
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      if (mountedRef.current) {
        setNeedsMfaStepUp(false);
      }
      return outcome.value;
    },
    enabled: needsServerFilter,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const { refetch: refetchList } = listQuery;
  const { refetch: refetchFilteredList } = filteredListQuery;

  useEffect(() => {
    if (refreshSignal !== lastRefreshSignalRef.current) {
      lastRefreshSignalRef.current = refreshSignal;
      if (queryEnabled) {
        briefReqRef.current += 1;
        setBriefBusy(false);
        setActionError(null);
        setActionSuccess(null);
        setMfaFeedback(null);
        setBriefResult(null);
        void refetchList();
        if (needsServerFilter) {
          void refetchFilteredList();
        }
      }
    }
  }, [refreshSignal, queryEnabled, needsServerFilter, refetchList, refetchFilteredList]);

  const filteredAccessDenied =
    needsServerFilter &&
    filteredListQuery.isError &&
    (filteredListQuery.error.reason === 'forbidden' ||
      filteredListQuery.error.reason === 'department-forbidden');

  const items = useMemo(() => {
    if (needsServerFilter) {
      return filteredListQuery.isError ? [] : (filteredListQuery.data?.items ?? []);
    }
    return allItems.filter(
      (item) =>
        (statusFilter === 'all' || item.status === statusFilter) &&
        (kindFilter === 'all' || item.lineKind === kindFilter),
    );
  }, [
    needsServerFilter,
    filteredListQuery.isError,
    filteredListQuery.data,
    allItems,
    statusFilter,
    kindFilter,
  ]);

  useEffect(() => {
    if (data !== null) {
      setManagerAccessConfirmed(true);
    }
  }, [data]);

  // Preserve discovered departments across filter switches so picking one never hides others.
  useEffect(() => {
    if (allItems.length === 0) return;
    setKnownDepartments((prev) => {
      const map = new Map<string, string>(prev.map((d) => [d.id, d.name]));
      let changed = false;
      for (const item of allItems) {
        if (item.departmentId && item.departmentName && !map.has(item.departmentId)) {
          map.set(item.departmentId, item.departmentName);
          changed = true;
        }
      }
      if (!changed) return prev;
      return Array.from(map.entries()).map(([id, name]) => ({ id, name }));
    });
  }, [allItems]);

  const deterministicChecks = useMemo(
    () => briefResult?.checks ?? buildDeterministicCommissionChecks(allItems),
    [briefResult, allItems],
  );

  // Never render owner mode for non-owner/non-admin roles.
  if (isOwnerMode && !canOwnerManageCommissionQueue(role)) {
    return null;
  }

  // In manager mode, hide cleanly while probing before access is confirmed or when 403 forbidden.
  if (
    mode === 'manager' &&
    ((!managerAccessConfirmed && listQuery.isPending) ||
      (!listQuery.isPending && !listQuery.isError && data === null))
  ) {
    return null;
  }

  function handleMutationFailure(outcome: { ok: false; reason: CommissionFailureReason }) {
    if (outcome.reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setActionError(null);
      return;
    }
    if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
      purgeCommissionApprovalQueries(qc);
      onScopeRevoked?.(outcome.reason);
      return;
    }
    setActionError(t(commissionFailureMessageKey(outcome.reason)));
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
      await qc.invalidateQueries({ queryKey: hrCommissionApprovalScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  async function handleConfirmApprove(item: HrCommissionStatementLineView) {
    const perms = resolveCommissionLinePermissions(item, { role, userId, selfEmployeeId });
    if (busyActionKey !== null || isReadOnly || !perms.canApprove) return;
    const callScope = scopeRef.current;
    setBusyActionKey(`approve:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await approveHrCommissionStatementLine(actionDeps, item.id, approveNote);
      if (!mountedRef.current || scopeRef.current !== callScope || !isTenantScopeCurrent()) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      briefReqRef.current += 1;
      setBriefBusy(false);
      setApprovingLineId(null);
      setApproveNote('');
      setActionSuccess(
        outcome.value.selfApproved
          ? t('hr.commission.approval.approvedSelfSuccess')
          : t('hr.commission.approval.approvedSuccess'),
      );
      setBriefResult(null);
      await qc.invalidateQueries({ queryKey: hrCommissionApprovalScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleConfirmReject(item: HrCommissionStatementLineView) {
    const perms = resolveCommissionLinePermissions(item, { role, userId, selfEmployeeId });
    if (busyActionKey !== null || isReadOnly || !perms.canReject) return;
    if (rejectNote.trim().length === 0) {
      setActionError(t('hr.commission.approval.rejectNoteRequired'));
      return;
    }
    const callScope = scopeRef.current;
    setBusyActionKey(`reject:${item.id}`);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await rejectHrCommissionStatementLine(actionDeps, item.id, rejectNote);
      if (!mountedRef.current || scopeRef.current !== callScope || !isTenantScopeCurrent()) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome);
        return;
      }
      briefReqRef.current += 1;
      setBriefBusy(false);
      setRejectingLineId(null);
      setRejectNote('');
      setActionSuccess(t('hr.commission.approval.rejectedSuccess'));
      setBriefResult(null);
      await qc.invalidateQueries({ queryKey: hrCommissionApprovalScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleRequestLyBrief() {
    if (briefBusy || isReadOnly) return;
    const callScope = scopeRef.current;
    const reqId = ++briefReqRef.current;
    const requestMonth = selectedMonth;
    const requestDeptId = effectiveDepartmentId;
    setBriefBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await requestHrCommissionBrief(actionDeps, {
        periodMonth: requestMonth,
        departmentId: requestDeptId || undefined,
        lang: locale,
      });
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        briefReqRef.current !== reqId ||
        !isActiveRef.current ||
        !isTenantScopeCurrent()
      ) {
        return;
      }
      if (!outcome.ok) {
        const failureAction = resolveCommissionBriefFailureAction(outcome.reason);
        if (failureAction === 'mfa-step-up') {
          setNeedsMfaStepUp(true);
          return;
        }
        if (failureAction === 'revoke-scope') {
          purgeCommissionApprovalQueries(qc);
          onScopeRevoked?.(outcome.reason === 'auth' ? 'auth' : 'module-disabled');
          return;
        }
        if (failureAction === 'access-denied') {
          setBriefResult(null);
          setActionError(t(commissionFailureMessageKey(outcome.reason)));
          void refetchList();
          if (needsServerFilter) {
            void refetchFilteredList();
          }
          return;
        }
        // 100% deterministic AI-off fallback from the already-unfiltered period snapshot.
        const fallbackSummary = summary ?? {
          draftCount: 0,
          approvedCount: 0,
          rejectedCount: 0,
          cancelledCount: 0,
          syncedCount: 0,
          unsyncedApprovedCount: 0,
          eligibleRevenueVnd: '0',
          grossCommissionVnd: '0',
          totalClawbackVnd: '0',
          rawNetVnd: '0',
          payableCommissionVnd: '0',
          carryoverClawbackVnd: '0',
          art102FloorApplied: false,
        };
        setBriefResult(
          buildDeterministicCommissionBrief({
            legalEntityId: data?.legalEntityId ?? '',
            periodMonth: requestMonth,
            scope: isOwnerMode && !requestDeptId ? 'org' : 'department',
            items: allItems,
            summary: fallbackSummary,
            locale,
            currency,
            reason: outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable',
          }),
        );
        return;
      }
      setBriefResult(outcome.value);
    } finally {
      if (mountedRef.current && scopeRef.current === callScope && briefReqRef.current === reqId) {
        setBriefBusy(false);
      }
    }
  }

  const currentMonth = vietnamCurrentMonth();
  const showLocalDepartmentFilter =
    (isOwnerMode || departmentId.trim().length === 0) &&
    (knownDepartments.length > 1 || localDepartmentId !== '');
  const visibleSummary = filteredAccessDenied ? null : summary;
  const showArt102Banner = Boolean(
    visibleSummary &&
      (visibleSummary.art102FloorApplied || isNonZeroMoney(visibleSummary.carryoverClawbackVnd)),
  );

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
            ? t('hr.commission.approval.ownerHeading', { count: String(items.length) })
            : t('hr.commission.approval.managerHeading', { count: String(items.length) })}
        </SectionHeading>
        <Body tone="muted">
          {isOwnerMode
            ? t('hr.commission.approval.ownerSubtitle')
            : t('hr.commission.approval.managerSubtitle')}
        </Body>
      </View>

      {/* Month Switcher (all buttons >= 48px touch target) */}
      <View style={{ gap: 8 }}>
        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
          {t('hr.commission.approval.monthLabel', { month: selectedMonth })}
        </Text>
        <View style={styles.actionsRow}>
          <View style={{ flex: 1, minWidth: 112 }}>
            <SecondaryButton
              label={t('hr.commission.self.prevMonth')}
              accessibilityLabel={t('hr.commission.approval.prevMonthA11y')}
              disabled={busyActionKey !== null || isReadOnly}
              onPress={() => {
                briefReqRef.current += 1;
                setBriefBusy(false);
                setSelectedMonth((cur) => stepYearMonth(cur, -1));
                setApprovingLineId(null);
                setApproveNote('');
                setRejectingLineId(null);
                setRejectNote('');
                setBriefResult(null);
              }}
            />
          </View>
          {selectedMonth !== currentMonth ? (
            <View style={{ flex: 1, minWidth: 112 }}>
              <SecondaryButton
                label={t('hr.commission.self.currentMonth')}
                disabled={busyActionKey !== null || isReadOnly}
                onPress={() => {
                  briefReqRef.current += 1;
                  setBriefBusy(false);
                  setSelectedMonth(currentMonth);
                  setApprovingLineId(null);
                  setApproveNote('');
                  setRejectingLineId(null);
                  setRejectNote('');
                  setBriefResult(null);
                }}
              />
            </View>
          ) : null}
          <View style={{ flex: 1, minWidth: 112 }}>
            <SecondaryButton
              label={t('hr.commission.self.nextMonth')}
              accessibilityLabel={t('hr.commission.approval.nextMonthA11y')}
              disabled={busyActionKey !== null || isReadOnly}
              onPress={() => {
                briefReqRef.current += 1;
                setBriefBusy(false);
                setSelectedMonth((cur) => stepYearMonth(cur, 1));
                setApprovingLineId(null);
                setApproveNote('');
                setRejectingLineId(null);
                setRejectNote('');
                setBriefResult(null);
              }}
            />
          </View>
        </View>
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
                ? t('hr.commission.status.all')
                : t(commissionStatusMessageKey(filter))
            }
            selected={statusFilter === filter}
            disabled={busyActionKey !== null}
            onPress={() => {
              setStatusFilter(filter);
              setApprovingLineId(null);
              setApproveNote('');
              setRejectingLineId(null);
              setRejectNote('');
            }}
          />
        ))}
      </ScrollView>

      {/* Line Kind Filter Chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.actionsRow}
      >
        {APPROVAL_KIND_FILTERS.map((kind) => (
          <ChoiceChip
            key={kind}
            label={
              kind === 'all'
                ? t('hr.commission.approval.kindFilterAll')
                : t(commissionLineKindMessageKey(kind))
            }
            selected={kindFilter === kind}
            disabled={busyActionKey !== null}
            onPress={() => {
              setKindFilter(kind);
              setApprovingLineId(null);
              setApproveNote('');
              setRejectingLineId(null);
              setRejectNote('');
            }}
          />
        ))}
      </ScrollView>

      {/* Department Filter Chips (shown when >1 department exists or active) */}
      {showLocalDepartmentFilter ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.actionsRow}
        >
          <ChoiceChip
            label={t('hr.commission.approval.deptFilterAll')}
            selected={localDepartmentId === ''}
            disabled={busyActionKey !== null}
            onPress={() => {
              briefReqRef.current += 1;
              setBriefBusy(false);
              setLocalDepartmentId('');
              setBriefResult(null);
            }}
          />
          {knownDepartments.map((dept) => (
            <ChoiceChip
              key={dept.id}
              label={dept.name}
              selected={localDepartmentId === dept.id}
              disabled={busyActionKey !== null}
              onPress={() => {
                briefReqRef.current += 1;
                setBriefBusy(false);
                setLocalDepartmentId(dept.id);
                setBriefResult(null);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      {/* Summary & Art. 102 Floor Banner */}
      {visibleSummary ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('hr.commission.approval.summaryBar', {
              payable: formatCommissionMoney(visibleSummary.payableCommissionVnd, locale, currency),
              gross: formatCommissionMoney(visibleSummary.grossCommissionVnd, locale, currency),
              clawback: formatCommissionMoney(visibleSummary.totalClawbackVnd, locale, currency),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.commission.approval.summaryDraftCounts', {
              draft: String(visibleSummary.draftCount),
              approved: String(visibleSummary.approvedCount),
              unsynced: String(visibleSummary.unsyncedApprovedCount),
            })}
          </Text>
          {showArt102Banner ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('hr.commission.approval.art102Notice', {
                  zero: formatCommissionMoney('0', locale, currency),
                  carryover: formatCommissionMoney(
                    visibleSummary.carryoverClawbackVnd,
                    locale,
                    currency,
                  ),
                })}
              </Body>
            </Banner>
          ) : null}
        </View>
      ) : null}

      {/* Deterministic Ly Risk Checks (0 AI cost) + Optional Task-Framed Ly Brief */}
      {!listQuery.isError && !filteredAccessDenied ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
          ]}
        >
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('hr.commission.ly.checksHeading')}
          </Text>

          <View style={styles.actionsRow}>
            {deterministicChecks.map((check) => (
              <Badge
                key={check.code}
                tone={check.count > 0 ? 'warn' : 'info'}
                label={t(commissionCheckCodeMessageKey(check.code), {
                  count: String(check.count),
                })}
              />
            ))}
          </View>

          {deterministicChecks.every((c) => c.count === 0) ? (
            <Body tone="muted">{t('hr.commission.ly.checksClean')}</Body>
          ) : null}

          <SecondaryButton
            label={
              briefBusy ? t('hr.commission.ly.briefRunningBtn') : t('hr.commission.ly.briefBtn')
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
                      ? t('hr.commission.ly.briefTaintedBadge')
                      : t('hr.commission.ly.briefDeterministicBadge')
                  }
                />
                <Badge
                  tone="info"
                  label={t(commissionBriefAiReasonMessageKey(briefResult.ai.reason))}
                />
              </View>
              <Body>{briefResult.summary}</Body>
              {briefResult.highlights.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.commission.ly.briefHighlights')}
                  </Text>
                  {briefResult.highlights.map((line, idx) => (
                    <Body key={`hl-${idx}`} tone="muted">
                      {`- ${line}`}
                    </Body>
                  ))}
                </View>
              ) : null}
              {briefResult.nextActions.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.commission.ly.briefNextActions')}
                  </Text>
                  {briefResult.nextActions.map((line, idx) => (
                    <Body key={`act-${idx}`} tone="muted">
                      {`- ${line}`}
                    </Body>
                  ))}
                </View>
              ) : null}
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.commission.ly.briefDisclaimer')}
              </Text>
            </Banner>
          ) : null}
        </View>
      ) : null}

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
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
      (listQuery.isError && listQuery.error.message === 'stale-session') ||
      (needsServerFilter &&
        (filteredListQuery.isPending ||
          (filteredListQuery.isError && filteredListQuery.error.message === 'stale-session'))) ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.commission.approval.loading')} />
          <Body tone="muted">{t('hr.commission.approval.loading')}</Body>
        </View>
      ) : listQuery.isError && listQuery.error.reason !== 'kernel-step-up' ? (
        <Banner tone="danger">
          <Body tone="danger">
            {t(commissionFailureMessageKey(listQuery.error.reason ?? 'refused'))}
          </Body>
          <SecondaryButton
            label={t('home.retry')}
            disabled={isReadOnly}
            onPress={() => void listQuery.refetch()}
          />
        </Banner>
      ) : needsServerFilter &&
        filteredListQuery.isError &&
        filteredListQuery.error.reason !== 'kernel-step-up' ? (
        <Banner tone="danger">
          <Body tone="danger">
            {t(commissionFailureMessageKey(filteredListQuery.error.reason ?? 'refused'))}
          </Body>
          <SecondaryButton
            label={t('home.retry')}
            disabled={isReadOnly}
            onPress={() => void filteredListQuery.refetch()}
          />
        </Banner>
      ) : items.length === 0 ? (
        <Banner tone="info">
          <Body tone="muted">
            {t('hr.commission.approval.empty', { month: selectedMonth })}
          </Body>
        </Banner>
      ) : (
        <View style={{ gap: 10 }}>
          {items.map((item) => {
            const isClawback = item.lineKind === 'clawback';
            const isNegAmount = isNegativeMoney(item.commissionAmountVnd);
            const perms = resolveCommissionLinePermissions(item, {
              role,
              userId,
              selfEmployeeId,
            });
            const isApproving = approvingLineId === item.id;
            const isRejecting = rejectingLineId === item.id;
            const headerName = item.employeeName ?? item.employeeId;
            const metaParts = [
              item.departmentName,
              item.planName,
              item.sourceOrderNumber
                ? t('hr.commission.line.orderRef', { order: item.sourceOrderNumber })
                : null,
              item.orderDate ? formatDateShort(item.orderDate, locale) : null,
            ].filter((part): part is string => Boolean(part && part.trim().length > 0));

            return (
              <View
                key={item.id}
                style={[
                  styles.card,
                  {
                    borderColor: isClawback ? palette.danger : palette.border,
                    backgroundColor: palette.background,
                    gap: 8,
                  },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {headerName}
                  </Text>
                  <Badge
                    tone={commissionStatusBadgeTone(item.status)}
                    label={t(commissionStatusMessageKey(item.status))}
                  />
                </View>

                <Text
                  style={[
                    styles.amount,
                    { color: isClawback || isNegAmount ? palette.danger : palette.text },
                  ]}
                >
                  {formatCommissionMoney(item.commissionAmountVnd, locale, currency)}
                </Text>

                {metaParts.length > 0 ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {metaParts.join(' · ')}
                  </Text>
                ) : null}

                <View style={styles.actionsRow}>
                  <Badge
                    tone={commissionLineKindBadgeTone(item.lineKind)}
                    label={t(commissionLineKindMessageKey(item.lineKind))}
                  />
                  <Badge
                    tone="info"
                    label={t(commissionSourceKindMessageKey(item.sourceKind))}
                  />
                  <Badge
                    tone={commissionSettlementBadgeTone(item.settlementState)}
                    label={t(commissionSettlementMessageKey(item.settlementState))}
                  />
                  {item.syncedAt ? (
                    <Badge tone="success" label={t('hr.commission.line.syncedBadge')} />
                  ) : item.status === 'approved' ? (
                    <Badge tone="info" label={t('hr.commission.line.unsyncedApprovedBadge')} />
                  ) : null}
                  {perms.isSelfBlocked ? (
                    <Badge tone="danger" label={t('hr.commission.approval.selfBlockedBadge')} />
                  ) : null}
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {[
                    t('hr.commission.line.eligibleRevenue', {
                      amount: formatCommissionMoney(item.eligibleRevenueVnd, locale, currency),
                    }),
                    t('hr.commission.line.splitPct', {
                      pct: formatCommissionPercent(item.splitPct, locale),
                    }),
                    t('hr.commission.line.effectiveRate', {
                      pct: formatCommissionPercent(item.effectiveRatePct, locale),
                    }),
                  ].join(' · ')}
                </Text>

                {item.quotaAttainmentPct ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {item.quotaTargetVnd
                      ? t('hr.commission.line.quotaMeta', {
                          target: formatCommissionMoney(item.quotaTargetVnd, locale, currency),
                          pct: formatCommissionPercent(item.quotaAttainmentPct, locale),
                        })
                      : t('hr.commission.line.quotaAttainmentOnly', {
                          pct: formatCommissionPercent(item.quotaAttainmentPct, locale),
                        })}
                  </Text>
                ) : null}

                {isClawback ? (
                  <Banner tone="warn">
                    <Body tone="warning">{t('hr.commission.approval.clawbackNotice')}</Body>
                  </Banner>
                ) : null}

                {item.note ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.line.note', { note: item.note })}
                  </Text>
                ) : null}

                {item.decisionNote ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.commission.line.decisionNote', { note: item.decisionNote })}
                  </Text>
                ) : null}

                {perms.isSelfBlocked ? (
                  <Body tone="warning">
                    {perms.isSelfOwnLine
                      ? t('hr.commission.approval.selfBlockedOwnLineNotice')
                      : t('hr.commission.approval.selfBlockedCreatedNotice')}
                  </Body>
                ) : perms.isSoleOwnerSelfAdvisory ? (
                  <Body tone="warning">{t('hr.commission.approval.soleOwnerSelfWarning')}</Body>
                ) : null}

                {item.status === 'draft' ? (
                  <View style={{ gap: 8 }}>
                    <View style={styles.actionsRow}>
                      <View style={{ flex: 1, minWidth: 120 }}>
                        <PrimaryButton
                          label={
                            busyActionKey === `approve:${item.id}`
                              ? t('hr.commission.approval.approvingBtn')
                              : t('hr.commission.approval.approveBtn')
                          }
                          busy={busyActionKey === `approve:${item.id}`}
                          disabled={isReadOnly || busyActionKey !== null || !perms.canApprove}
                          onPress={() => {
                            setActionError(null);
                            setActionSuccess(null);
                            setRejectingLineId(null);
                            setRejectNote('');
                            if (isApproving) {
                              setApprovingLineId(null);
                              setApproveNote('');
                            } else {
                              setApprovingLineId(item.id);
                              setApproveNote('');
                            }
                          }}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 120 }}>
                        <SecondaryButton
                          label={t('hr.commission.approval.rejectBtn')}
                          expanded={isRejecting}
                          disabled={isReadOnly || busyActionKey !== null || !perms.canReject}
                          onPress={() => {
                            setActionError(null);
                            setActionSuccess(null);
                            setApprovingLineId(null);
                            setApproveNote('');
                            if (isRejecting) {
                              setRejectingLineId(null);
                              setRejectNote('');
                            } else {
                              setRejectingLineId(item.id);
                              setRejectNote('');
                            }
                          }}
                        />
                      </View>
                    </View>

                    {isApproving && perms.canApprove ? (
                      <View
                        style={[
                          styles.card,
                          {
                            borderColor: isClawback ? palette.danger : palette.primary,
                            backgroundColor: palette.surface,
                            gap: 8,
                          },
                        ]}
                      >
                        <Text style={[styles.cardTitle, { color: palette.text }]}>
                          {isClawback
                            ? t('hr.commission.approval.approveConfirmClawbackTitle')
                            : t('hr.commission.approval.approveConfirmTitle')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.commission.approval.approveNoteLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.commission.approval.approveNoteLabel')}
                          value={approveNote}
                          onChangeText={setApproveNote}
                          maxLength={HR_COMMISSION_DECISION_NOTE_MAX}
                          placeholder={t('hr.commission.approval.approveNotePlaceholder')}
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
                            <PrimaryButton
                              label={
                                busyActionKey === `approve:${item.id}`
                                  ? t('hr.commission.approval.approvingBtn')
                                  : t('hr.commission.approval.approveConfirmBtn')
                              }
                              busy={busyActionKey === `approve:${item.id}`}
                              disabled={isReadOnly || busyActionKey !== null}
                              onPress={() => void handleConfirmApprove(item)}
                            />
                          </View>
                          <SecondaryButton
                            label={t('hr.commission.approval.approveCancelBtn')}
                            disabled={busyActionKey !== null}
                            onPress={() => {
                              setApprovingLineId(null);
                              setApproveNote('');
                            }}
                          />
                        </View>
                      </View>
                    ) : null}

                    {isRejecting && perms.canReject ? (
                      <View
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                        ]}
                      >
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.commission.approval.rejectNoteLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.commission.approval.rejectNoteLabel')}
                          value={rejectNote}
                          onChangeText={setRejectNote}
                          maxLength={HR_COMMISSION_DECISION_NOTE_MAX}
                          placeholder={t('hr.commission.approval.rejectNotePlaceholder')}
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
                                  ? t('hr.commission.approval.rejectingBtn')
                                  : t('hr.commission.approval.rejectConfirmBtn')
                              }
                              busy={busyActionKey === `reject:${item.id}`}
                              disabled={
                                isReadOnly ||
                                busyActionKey !== null ||
                                rejectNote.trim().length === 0
                              }
                              onPress={() => void handleConfirmReject(item)}
                            />
                          </View>
                          <SecondaryButton
                            label={t('hr.commission.approval.rejectCancelBtn')}
                            disabled={busyActionKey !== null}
                            onPress={() => {
                              setRejectingLineId(null);
                              setRejectNote('');
                            }}
                          />
                        </View>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {isOwnerMode ? (
        <Body tone="muted">{t('hr.commission.approval.webHandoffHint')}</Body>
      ) : null}
    </View>
  );
}
