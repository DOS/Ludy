// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR L1 Team Manager Console view: department switcher (with delegation badges),
// 14-day D1..D14 coverage risk strip, annual OT cap watch, 1-tap single/clean-batch approvals
// with self-block guard, and task-framed zero-PII Ly coverage advisor (issue #9482).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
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
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { canAccessHrSelfService } from './model.ts';
import {
  loadHrBranchGapsSummary,
  loadHrSalaryFreeBranchSummary,
} from './branch-coverage-actions.ts';
import {
  branchCoverageTone,
  currentBranchCoverageWindow,
  formatBranchCoveragePct,
  formatBranchDecimalHours,
  hrTeamBranchGapsQueryKey,
  hrTeamBranchGapsScopeKey,
  hrTeamBranchSummaryQueryKey,
  hrTeamBranchSummaryScopeKey,
  type BranchCoverageFailureReason,
  type HrShiftCoverageBranchGapsResult,
  type SalaryFreeBranchSummary,
} from './branch-coverage-model.ts';
import { purgeHeadcountSlotsQueries } from './budget-forecast-model.ts';
import { purgeCommissionApprovalQueries } from './commission-model.ts';
import { DEFAULT_HR_CURRENCY, DEFAULT_HR_LOCALIZATION_PACK, type HrLocalizationPack } from './currency.ts';
import {
  HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
  HR_LEAVE_CALENDAR_QUERY_PREFIX,
  purgeAttendanceWorkbenchQueriesForTrigger,
  purgeLeaveCalendarQueriesForTrigger,
} from './hr-query-cache.ts';
import { HrAttendanceExceptionsCard } from './HrAttendanceExceptionsCard.tsx';
import { HrCommissionApprovalSection } from './HrCommissionApprovalSection.tsx';
import { HrHeadcountSlotsCard } from './HrHeadcountSlotsCard.tsx';
import { HrKioskOfflineQueueSection } from './HrKioskOfflineQueueSection.tsx';
import { HrStaffExpenseApprovalSection } from './HrStaffExpenseApprovalSection.tsx';
import { HrTeamLeaveCalendarCard } from './HrTeamLeaveCalendarCard.tsx';
import { purgeStaffExpenseApprovalQueries } from './staff-expense-model.ts';
import { formatShiftBranchBadge } from './shifts-model.ts';
import {
  loadHrTeamAiStatus,
  loadHrTeamManagerConsole,
  requestHrTeamCoverageAdvice,
  submitHrTeamBatchDecide,
  submitHrTeamSingleDecide,
} from './team-console-actions.ts';
import {
  attentionFlagBadgeTone,
  attentionFlagMessageKey,
  buildCleanBatchSummary,
  buildDepartmentSwitcherModel,
  buildDeterministicCoverageSummary,
  coverageRiskMessageKey,
  coverageRiskTone,
  doesQueueItemOverlapDate,
  filterTeamQueueItems,
  formatOtHoursRatio,
  HR_TEAM_APPROVAL_NOTE_MAX,
  HR_TEAM_BATCH_MAX,
  isCleanBatchItem,
  lyModeBadgeTone,
  lyModeMessageKey,
  otWatchStatusMessageKey,
  otWatchStatusTone,
  queueKindMessageKey,
  summarizeOtWatch,
  TEAM_QUEUE_CATEGORIES,
  TEAM_QUEUE_READINESS_FILTERS,
  teamFailureMessageKey,
  type HrTeamManagerConsoleAiStatusResult,
  type HrTeamManagerConsoleResult,
  type HrTeamManagerCoverageAdviseResult,
  type HrTeamManagerQueueItem,
  type TeamActionFailureReason,
  type TeamQueueCategoryFilter,
  type TeamQueueReadinessFilter,
} from './team-console-model.ts';

interface HrTeamConsoleViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  selfEmployeeId?: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isUnlinkedManager?: boolean;
  initialFocusKioskOffline?: boolean;
  initialFocusKioskHighSkew?: boolean;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

function queueItemKey(item: Pick<HrTeamManagerQueueItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

interface TeamQueueRowProps {
  item: HrTeamManagerQueueItem;
  locale: Locale;
  isRejecting: boolean;
  isCoverageMatch: boolean;
  submittingTarget: string | null;
  busyMutations: boolean;
  rejectNote: string;
  onChangeRejectNote: (next: string) => void;
  onApprove: (item: HrTeamManagerQueueItem) => void;
  onToggleReject: (itemKey: string) => void;
  onConfirmReject: (item: HrTeamManagerQueueItem) => void;
  onCancelReject: () => void;
}

const TeamQueueRow = memo(function TeamQueueRow(props: TeamQueueRowProps) {
  const {
    item,
    locale,
    isRejecting,
    isCoverageMatch,
    submittingTarget,
    busyMutations,
    rejectNote,
    onChangeRejectNote,
    onApprove,
    onToggleReject,
    onConfirmReject,
    onCancelReject,
  } = props;
  const palette = usePalette();
  const itemKey = queueItemKey(item);
  const isClean = isCleanBatchItem(item);
  const extraFlags = item.attentionFlags.filter(
    (flag) => !(flag === 'team_overlap' && item.hasCoverageOverlap),
  );
  const dateText =
    item.dateRange.startOn === item.dateRange.endOn
      ? formatDateShort(item.dateRange.startOn, locale)
      : t('hr.team.queue.dateRange', {
          start: formatDateShort(item.dateRange.startOn, locale),
          end: formatDateShort(item.dateRange.endOn, locale),
        });

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: isCoverageMatch ? palette.primary : palette.border,
          backgroundColor: palette.surface,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {item.employeeName}
        </Text>
        <Badge tone="info" label={t(queueKindMessageKey(item.kind))} />
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {`${item.employeeCode} · ${item.departmentName} · ${dateText}`}
      </Text>

      <Body>{item.summary}</Body>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {formatDateTimeShort(item.submittedAt, locale)}
      </Text>

      <View style={styles.actionsRow}>
        {item.viaDelegation ? (
          <Badge
            tone="info"
            label={
              item.delegatorName
                ? t('hr.team.queue.delegatedBadge', { name: item.delegatorName })
                : t('hr.team.queue.delegatedGenericBadge')
            }
          />
        ) : null}

        {item.isSelfBlocked ? (
          <Badge tone="danger" label={t('hr.team.queue.selfBlockedBadge')} />
        ) : isClean ? (
          <Badge tone="success" label={t('hr.team.queue.cleanBadge')} />
        ) : null}

        {item.hasCoverageOverlap ? (
          <Badge tone="warn" label={t('hr.team.flags.team_overlap')} />
        ) : null}

        {extraFlags.map((flag) => {
          const key = attentionFlagMessageKey(flag);
          return (
            <Badge
              key={flag}
              tone={attentionFlagBadgeTone(flag)}
              label={key ? t(key) : flag}
            />
          );
        })}

        {isCoverageMatch ? (
          <Badge tone="info" label={t('hr.team.queue.coverageMatchBadge')} />
        ) : null}
      </View>

      {item.isSelfBlocked ? (
        <View style={{ gap: 6 }}>
          <Body tone="warning">{t('hr.team.queue.selfBlockedHint')}</Body>
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 120 }}>
              <PrimaryButton label={t('hr.team.queue.approve')} disabled onPress={() => undefined} />
            </View>
            <View style={{ flex: 1, minWidth: 120 }}>
              <SecondaryButton label={t('hr.team.queue.reject')} disabled onPress={() => undefined} />
            </View>
          </View>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <View style={styles.actionsRow}>
            <View style={{ flex: 1, minWidth: 120 }}>
              <PrimaryButton
                label={
                  submittingTarget === `approve:${itemKey}`
                    ? t('hr.team.queue.approving')
                    : t('hr.team.queue.approve')
                }
                busy={submittingTarget === `approve:${itemKey}`}
                disabled={busyMutations}
                onPress={() => onApprove(item)}
              />
            </View>
            <View style={{ flex: 1, minWidth: 120 }}>
              <SecondaryButton
                label={t('hr.team.queue.reject')}
                expanded={isRejecting}
                disabled={busyMutations}
                onPress={() => onToggleReject(itemKey)}
              />
            </View>
          </View>

          {isRejecting ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.queue.rejectNoteLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.team.queue.rejectNoteLabel')}
                value={rejectNote}
                onChangeText={onChangeRejectNote}
                maxLength={HR_TEAM_APPROVAL_NOTE_MAX}
                placeholder={t('hr.team.queue.rejectNotePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  {
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.surface,
                  },
                ]}
              />
              <View style={styles.actionsRow}>
                <View style={{ flex: 1, minWidth: 130 }}>
                  <DangerButton
                    label={
                      submittingTarget === `reject:${itemKey}`
                        ? t('hr.team.queue.rejecting')
                        : t('hr.team.queue.rejectConfirm')
                    }
                    busy={submittingTarget === `reject:${itemKey}`}
                    disabled={busyMutations}
                    onPress={() => onConfirmReject(item)}
                  />
                </View>
                <SecondaryButton
                  label={t('hr.team.queue.rejectCancel')}
                  disabled={busyMutations}
                  onPress={onCancelReject}
                />
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
});

export function HrTeamConsoleView(props: HrTeamConsoleViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    selfEmployeeId = null,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isUnlinkedManager = false,
    initialFocusKioskOffline = false,
    initialFocusKioskHighSkew = false,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>('');
  const [hasManagedTeamInScope, setHasManagedTeamInScope] = useState(false);
  const [knownDeptLegalEntityById, setKnownDeptLegalEntityById] = useState<Record<string, string>>(
    {},
  );
  const [branchWindow, setBranchWindow] = useState(() => currentBranchCoverageWindow());
  const [kioskOfflineRefreshSignal, setKioskOfflineRefreshSignal] = useState(0);
  const [staffExpenseRefreshSignal, setStaffExpenseRefreshSignal] = useState(0);
  const [commissionRefreshSignal, setCommissionRefreshSignal] = useState(0);
  const [headcountSlotsRefreshSignal, setHeadcountSlotsRefreshSignal] = useState(0);
  const [leaveCalendarRefreshSignal, setLeaveCalendarRefreshSignal] = useState(0);
  const [attendanceWorkbenchRefreshSignal, setAttendanceWorkbenchRefreshSignal] = useState(0);
  const [categoryFilter, setCategoryFilter] = useState<TeamQueueCategoryFilter>('all');
  const [readinessFilter, setReadinessFilter] = useState<TeamQueueReadinessFilter>('all');
  const [selectedCoverageDate, setSelectedCoverageDate] = useState<string | null>(null);

  const [cleanConfirmOpen, setCleanConfirmOpen] = useState(false);
  const [cleanConfirmSnapshot, setCleanConfirmSnapshot] = useState<{
    items: HrTeamManagerQueueItem[];
    selfBlockedCount: number;
    overlapCount: number;
    otCapRiskCount: number;
    otherFlaggedCount: number;
    remainingAboveLimitCount: number;
  } | null>(null);
  const [batchNote, setBatchNote] = useState('');
  const [rejectingItemKey, setRejectingItemKey] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');

  const [submittingTarget, setSubmittingTarget] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const [adviseBusy, setAdviseBusy] = useState(false);
  const [adviseError, setAdviseError] = useState<string | null>(null);
  const [adviseNeedsMfa, setAdviseNeedsMfa] = useState(false);
  const [adviseResult, setAdviseResult] = useState<{
    scopeKey: string;
    dataUpdatedAt: number;
    data: HrTeamManagerCoverageAdviseResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const actionInFlightRef = useRef(false);
  const adviseReqRef = useRef(0);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const isStaff = canAccessHrSelfService(role);
  const viewScopeKey = `${currentScope}:${selectedDepartmentId}:${locale}`;
  const viewScopeRef = useRef(viewScopeKey);
  viewScopeRef.current = viewScopeKey;

  function isTenantScopeCurrent(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }

  function isScopeActive(expectedScope: string): boolean {
    return mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    actionInFlightRef.current = false;
    adviseReqRef.current += 1;
    setSelectedDepartmentId('');
    setHasManagedTeamInScope(false);
    setKnownDeptLegalEntityById({});
    setBranchWindow(currentBranchCoverageWindow());
    setCategoryFilter('all');
    setReadinessFilter('all');
    setSelectedCoverageDate(null);
    setCleanConfirmOpen(false);
    setCleanConfirmSnapshot(null);
    setBatchNote('');
    setRejectingItemKey(null);
    setRejectNote('');
    setSubmittingTarget(null);
    setActionSuccess(null);
    setActionError(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setAdviseBusy(false);
    setAdviseError(null);
    setAdviseNeedsMfa(false);
    setAdviseResult(null);
    purgeStaffExpenseApprovalQueries(qc);
    purgeCommissionApprovalQueries(qc);
    purgeHeadcountSlotsQueries(qc);
    purgeLeaveCalendarQueriesForTrigger(qc, 'org-switch');
    purgeAttendanceWorkbenchQueriesForTrigger(qc, 'org-switch');
  }, [serverUrl, orgSlug, userId, qc]);

  useEffect(() => {
    if (!isActiveTab) {
      purgeStaffExpenseApprovalQueries(qc);
      purgeCommissionApprovalQueries(qc);
      purgeHeadcountSlotsQueries(qc);
      purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
    }
  }, [isActiveTab, qc]);

  const consoleQueryKey = useMemo(
    () => ['hr', 'team', serverUrl, orgSlug, userId ?? '', selectedDepartmentId] as const,
    [serverUrl, orgSlug, userId, selectedDepartmentId],
  );

  const consoleQuery = useQuery<
    HrTeamManagerConsoleResult,
    Error & { reason?: TeamActionFailureReason }
  >({
    queryKey: consoleQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamManagerConsole(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        selectedDepartmentId ? { departmentId: selectedDepartmentId } : undefined,
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff,
    retry: false,
    staleTime: 15_000,
  });

  const isStaleConsoleError =
    consoleQuery.isError && consoleQuery.error.message === 'stale-session';
  const consoleErrorReason =
    consoleQuery.isError && !isStaleConsoleError ? (consoleQuery.error.reason ?? null) : null;
  const isAccessDeniedError =
    consoleErrorReason === 'forbidden' ||
    consoleErrorReason === 'auth' ||
    consoleErrorReason === 'module-disabled';
  const data = isAccessDeniedError ? null : (consoleQuery.data ?? null);
  const managesTeam = data?.managesTeam === true;

  const aiStatusQueryKey = useMemo(
    () => ['hr', 'team-ai-status', serverUrl, orgSlug, userId ?? '', selectedDepartmentId] as const,
    [serverUrl, orgSlug, userId, selectedDepartmentId],
  );

  const aiStatusQuery = useQuery<
    HrTeamManagerConsoleAiStatusResult,
    Error & { reason?: TeamActionFailureReason }
  >({
    queryKey: aiStatusQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamAiStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        selectedDepartmentId ? { departmentId: selectedDepartmentId } : undefined,
      );
      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && managesTeam,
    retry: false,
    staleTime: 30_000,
  });

  const teamBranchSummaryQuery = useQuery<
    SalaryFreeBranchSummary | null,
    Error & { reason?: BranchCoverageFailureReason }
  >({
    queryKey: hrTeamBranchSummaryQueryKey(
      serverUrl,
      orgSlug,
      userId,
      branchWindow.dateFrom,
      branchWindow.dateTo,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSalaryFreeBranchSummary(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          dateFrom: branchWindow.dateFrom,
          dateTo: branchWindow.dateTo,
        },
      );
      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        // Department-only managers without branch assignments receive 403 here; hide cleanly.
        if (outcome.reason === 'forbidden') return null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && !isAccessDeniedError,
    retry: false,
    staleTime: 30_000,
  });

  const teamBranchGapsQuery = useQuery<
    HrShiftCoverageBranchGapsResult | null,
    Error & { reason?: BranchCoverageFailureReason }
  >({
    queryKey: hrTeamBranchGapsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      branchWindow.dateFrom,
      branchWindow.dateTo,
      selectedDepartmentId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrBranchGapsSummary(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          dateFrom: branchWindow.dateFrom,
          dateTo: branchWindow.dateTo,
          ...(selectedDepartmentId ? { departmentId: selectedDepartmentId } : {}),
        },
      );
      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!stillActive) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'forbidden') return null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && isStaff && !isAccessDeniedError,
    retry: false,
    staleTime: 30_000,
  });

  const teamBranchSummary = isAccessDeniedError ? null : (teamBranchSummaryQuery.data ?? null);
  const teamBranchGaps = isAccessDeniedError ? null : (teamBranchGapsQuery.data ?? null);
  const hasTeamBranchCoverage =
    (teamBranchSummary !== null && teamBranchSummary.branches.length > 0) ||
    (teamBranchGaps !== null && teamBranchGaps.totalGaps > 0);

  useEffect(() => {
    if (isAccessDeniedError) return;
    if (managesTeam || hasTeamBranchCoverage) {
      setHasManagedTeamInScope(true);
    }
    if (data?.departments && data.departments.length > 0) {
      setKnownDeptLegalEntityById((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const dept of data.departments) {
          if (dept.legalEntityId && next[dept.id] !== dept.legalEntityId) {
            next[dept.id] = dept.legalEntityId;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [isAccessDeniedError, managesTeam, hasTeamBranchCoverage, data?.departments]);

  const selectedDepartmentLegalEntityId = selectedDepartmentId
    ? (data?.departments.find((dept) => dept.id === selectedDepartmentId)?.legalEntityId ??
      knownDeptLegalEntityById[selectedDepartmentId] ??
      '')
    : '';

  const filteredQueue = useMemo(() => {
    if (!data) return [];
    return filterTeamQueueItems(data.pendingQueue, {
      category: categoryFilter,
      readiness: readinessFilter,
      coverageDate: selectedCoverageDate,
    });
  }, [data, categoryFilter, readinessFilter, selectedCoverageDate]);

  const cleanBatch = useMemo(
    () => buildCleanBatchSummary(filteredQueue),
    [filteredQueue],
  );

  const queueBatchSummary = useMemo(
    () => buildCleanBatchSummary(data?.pendingQueue ?? []),
    [data?.pendingQueue],
  );

  const categoryCounts = useMemo(() => {
    const items = data?.pendingQueue ?? [];
    const counts: Record<TeamQueueCategoryFilter, number> = {
      all: items.length,
      leave_request: 0,
      overtime_request: 0,
      attendance_correction: 0,
      shift_swap: 0,
    };
    for (const item of items) {
      counts[item.kind] += 1;
    }
    return counts;
  }, [data?.pendingQueue]);

  const switcher = useMemo(
    () =>
      data
        ? buildDepartmentSwitcherModel({
            departments: data.departments,
            selectedDepartmentId: data.selectedDepartmentId,
          })
        : null,
    [data],
  );

  const otWatchSummary = useMemo(
    () => summarizeOtWatch(data?.otCapWatch ?? []),
    [data?.otCapWatch],
  );

  const visibleAdvise =
    adviseResult &&
    adviseResult.scopeKey === viewScopeKey &&
    adviseResult.dataUpdatedAt === consoleQuery.dataUpdatedAt
      ? adviseResult.data
      : null;

  const activeCleanConfirmItems = useMemo(() => {
    if (!cleanConfirmOpen || !cleanConfirmSnapshot) return [];
    const currentCleanKeys = new Set(cleanBatch.cleanItems.map(queueItemKey));
    return cleanConfirmSnapshot.items.filter((item) =>
      currentCleanKeys.has(queueItemKey(item)),
    );
  }, [cleanConfirmOpen, cleanConfirmSnapshot, cleanBatch.cleanItems]);

  useEffect(() => {
    if (cleanConfirmOpen && activeCleanConfirmItems.length === 0) {
      setCleanConfirmOpen(false);
      setCleanConfirmSnapshot(null);
    }
  }, [cleanConfirmOpen, activeCleanConfirmItems.length]);

  const clearTeamDraftPanels = useCallback(() => {
    adviseReqRef.current += 1;
    setAdviseBusy(false);
    setAdviseResult(null);
    setAdviseError(null);
    setAdviseNeedsMfa(false);
    setCleanConfirmOpen(false);
    setCleanConfirmSnapshot(null);
    setRejectingItemKey(null);
    setRejectNote('');
  }, []);

  useEffect(() => {
    if (!isAccessDeniedError) return;
    setHasManagedTeamInScope(false);
    setKnownDeptLegalEntityById({});
    clearTeamDraftPanels();
  }, [isAccessDeniedError, clearTeamDraftPanels]);

  const handleDepartmentSelect = useCallback(
    (nextDeptId: string) => {
      if (submittingTarget !== null || adviseBusy) return;
      clearTeamDraftPanels();
      setSelectedCoverageDate(null);
      setBatchNote('');
      setActionSuccess(null);
      setActionError(null);
      setNeedsMfaStepUp(false);
      setSelectedDepartmentId(nextDeptId);
    },
    [submittingTarget, adviseBusy, clearTeamDraftPanels],
  );

  const resetCleanConfirmDraft = useCallback(() => {
    setCleanConfirmOpen(false);
    setCleanConfirmSnapshot(null);
  }, []);

  const handleSelectCategoryFilter = useCallback(
    (next: TeamQueueCategoryFilter) => {
      setCategoryFilter(next);
      resetCleanConfirmDraft();
    },
    [resetCleanConfirmDraft],
  );

  const handleSelectReadinessFilter = useCallback(
    (next: TeamQueueReadinessFilter) => {
      setReadinessFilter(next);
      resetCleanConfirmDraft();
    },
    [resetCleanConfirmDraft],
  );

  const handleSelectCoverageDate = useCallback(
    (next: string | null) => {
      setSelectedCoverageDate(next);
      resetCleanConfirmDraft();
    },
    [resetCleanConfirmDraft],
  );

  const handleRefresh = useCallback(() => {
    if (isReadOnly) return;
    clearTeamDraftPanels();
    setActionSuccess(null);
    setActionError(null);
    setMfaFeedback(null);
    setBranchWindow(currentBranchCoverageWindow());
    setKioskOfflineRefreshSignal((prev) => prev + 1);
    setStaffExpenseRefreshSignal((prev) => prev + 1);
    setCommissionRefreshSignal((prev) => prev + 1);
    setHeadcountSlotsRefreshSignal((prev) => prev + 1);
    setLeaveCalendarRefreshSignal((prev) => prev + 1);
    setAttendanceWorkbenchRefreshSignal((prev) => prev + 1);
    void consoleQuery.refetch();
    void teamBranchSummaryQuery.refetch();
    void teamBranchGapsQuery.refetch();
    if (managesTeam) void aiStatusQuery.refetch();
  }, [
    isReadOnly,
    clearTeamDraftPanels,
    consoleQuery,
    teamBranchSummaryQuery,
    teamBranchGapsQuery,
    managesTeam,
    aiStatusQuery,
  ]);

  const handleKioskOfflineDecided = useCallback(() => {
    void consoleQuery.refetch();
  }, [consoleQuery.refetch]);

  const handleLeaveCalendarDecided = useCallback(() => {
    if (isReadOnly) return;
    void consoleQuery.refetch();
    void teamBranchSummaryQuery.refetch();
    void teamBranchGapsQuery.refetch();
    if (managesTeam) void aiStatusQuery.refetch();
  }, [
    isReadOnly,
    consoleQuery,
    teamBranchSummaryQuery,
    teamBranchGapsQuery,
    managesTeam,
    aiStatusQuery,
  ]);

  const handleAttendanceWorkbenchDecided = useCallback(() => {
    if (isReadOnly) return;
    void consoleQuery.refetch();
    void teamBranchSummaryQuery.refetch();
    void teamBranchGapsQuery.refetch();
    if (managesTeam) void aiStatusQuery.refetch();
  }, [
    isReadOnly,
    consoleQuery,
    teamBranchSummaryQuery,
    teamBranchGapsQuery,
    managesTeam,
    aiStatusQuery,
  ]);

  const handleVerifyMfa = useCallback(async () => {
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
      setActionError(null);
      setAdviseNeedsMfa(false);
      setAdviseError(null);
      setMfaFeedback(null);
      await qc.invalidateQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
      await qc.invalidateQueries({ queryKey: hrTeamBranchSummaryScopeKey(serverUrl, orgSlug) });
      await qc.invalidateQueries({ queryKey: hrTeamBranchGapsScopeKey(serverUrl, orgSlug) });
      await consoleQuery.refetch();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }, [isReadOnly, verifyingMfa, qc, serverUrl, orgSlug, consoleQuery]);

  const applyFailureOutcome = useCallback(
    (reason: TeamActionFailureReason) => {
      if (reason === 'kernel-step-up') {
        setNeedsMfaStepUp(true);
        setMfaFeedback(null);
        setActionError(t('stepUp.kernelMfaPrompt'));
        return;
      }
      if (reason === 'module-disabled' || reason === 'auth') {
        onScopeRevoked?.(reason);
        setActionError(t(teamFailureMessageKey(reason)));
        return;
      }
      setActionError(t(teamFailureMessageKey(reason)));
      if (reason === 'conflict' || reason === 'not-found' || reason === 'forbidden') {
        if (reason === 'forbidden') {
          clearTeamDraftPanels();
        }
        void qc.invalidateQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
      }
    },
    [onScopeRevoked, clearTeamDraftPanels, qc, serverUrl, orgSlug],
  );

  const handleBatchApproveClean = useCallback(async () => {
    if (
      !data ||
      activeCleanConfirmItems.length === 0 ||
      actionInFlightRef.current ||
      submittingTarget !== null ||
      isReadOnly
    ) {
      return;
    }
    actionInFlightRef.current = true;
    setSubmittingTarget('clean-batch');
    setActionError(null);
    setActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrTeamBatchDecide(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          items: activeCleanConfirmItems,
          note: batchNote,
        },
      );
      if (outcome.ok && isTenantScopeCurrent()) {
        await qc.invalidateQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: ['hr', 'shifts', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: ['approvals', serverUrl, orgSlug] });
        await qc.invalidateQueries({ queryKey: hrTeamBranchSummaryScopeKey(serverUrl, orgSlug) });
        await qc.invalidateQueries({ queryKey: hrTeamBranchGapsScopeKey(serverUrl, orgSlug) });
        await qc.invalidateQueries({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
        await qc.invalidateQueries({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
      }
      if (!isScopeActive(callScope)) return;

      if (!outcome.ok) {
        applyFailureOutcome(outcome.reason);
        return;
      }

      clearTeamDraftPanels();
      setBatchNote('');
      setLeaveCalendarRefreshSignal((prev) => prev + 1);
      setAttendanceWorkbenchRefreshSignal((prev) => prev + 1);
      setActionSuccess(
        t('hr.team.batch.approvedSuccess', { count: String(outcome.value.processedCount) }),
      );
    } finally {
      if (scopeRef.current === callScope) actionInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
    }
  }, [
    data,
    activeCleanConfirmItems,
    submittingTarget,
    isReadOnly,
    client,
    batchNote,
    qc,
    serverUrl,
    orgSlug,
    applyFailureOutcome,
    clearTeamDraftPanels,
  ]);

  const handleSingleDecision = useCallback(
    async (item: HrTeamManagerQueueItem, decision: 'approve' | 'reject', note?: string) => {
      if (actionInFlightRef.current || submittingTarget !== null || isReadOnly) return;
      if (item.isSelfBlocked) {
        setActionError(t('hr.team.error.selfBlocked'));
        return;
      }

      if (decision === 'approve') {
        setRejectingItemKey(null);
        setRejectNote('');
      }

      const itemKey = queueItemKey(item);
      actionInFlightRef.current = true;
      setSubmittingTarget(`${decision}:${itemKey}`);
      setActionError(null);
      setActionSuccess(null);
      setNeedsMfaStepUp(false);
      setMfaFeedback(null);

      const callScope = scopeRef.current;
      try {
        const outcome = await submitHrTeamSingleDecide(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          {
            item,
            decision,
            ...(decision === 'reject' ? { note } : {}),
          },
        );
        if (outcome.ok && isTenantScopeCurrent()) {
          await qc.invalidateQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
          await qc.invalidateQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
          await qc.invalidateQueries({ queryKey: ['hr', 'shifts', serverUrl, orgSlug] });
          await qc.invalidateQueries({ queryKey: ['approvals', serverUrl, orgSlug] });
          await qc.invalidateQueries({ queryKey: hrTeamBranchSummaryScopeKey(serverUrl, orgSlug) });
          await qc.invalidateQueries({ queryKey: hrTeamBranchGapsScopeKey(serverUrl, orgSlug) });
          await qc.invalidateQueries({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
          await qc.invalidateQueries({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
        }
        if (!isScopeActive(callScope)) return;

        if (!outcome.ok) {
          applyFailureOutcome(outcome.reason);
          return;
        }

        clearTeamDraftPanels();
        setLeaveCalendarRefreshSignal((prev) => prev + 1);
        setAttendanceWorkbenchRefreshSignal((prev) => prev + 1);
        setActionSuccess(
          decision === 'approve'
            ? t('hr.team.queue.singleApprovedSuccess')
            : t('hr.team.queue.singleRejectedSuccess'),
        );
      } finally {
        if (scopeRef.current === callScope) actionInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === callScope) setSubmittingTarget(null);
      }
    },
    [
      submittingTarget,
      isReadOnly,
      client,
      qc,
      serverUrl,
      orgSlug,
      applyFailureOutcome,
      clearTeamDraftPanels,
    ],
  );

  const handleAnalyzeCoverageWithLy = useCallback(async () => {
    if (!data || adviseBusy || isReadOnly) return;
    const callScope = scopeRef.current;
    const callViewScope = viewScopeRef.current;
    const callDataUpdatedAt = consoleQuery.dataUpdatedAt;
    const requestId = ++adviseReqRef.current;
    setAdviseBusy(true);
    setAdviseError(null);
    setAdviseNeedsMfa(false);
    setActionError(null);

    try {
      const outcome = await requestHrTeamCoverageAdvice(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          departmentId: selectedDepartmentId || null,
          asOfDate: data.asOfDate,
          lang: locale,
          withAi: true,
        },
      );
      if (
        !isScopeActive(callScope) ||
        viewScopeRef.current !== callViewScope ||
        adviseReqRef.current !== requestId
      ) {
        return;
      }

      if (outcome.ok) {
        setAdviseResult({
          scopeKey: callViewScope,
          dataUpdatedAt: callDataUpdatedAt,
          data: outcome.value,
        });
        return;
      }

      if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
        applyFailureOutcome(outcome.reason);
        return;
      }

      if (outcome.reason === 'kernel-step-up') {
        setAdviseNeedsMfa(true);
        setAdviseError(t('stepUp.kernelMfaPrompt'));
        return;
      }

      if (outcome.reason === 'forbidden') {
        setAdviseResult(null);
        setAdviseError(t(teamFailureMessageKey('forbidden')));
        void qc.invalidateQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
        return;
      }

      const aiStatus = aiStatusQuery.data;
      const fallbackMode = aiStatus?.aiStopped
        ? 'off'
        : aiStatus?.aiBudgetSpent
          ? 'over_budget'
          : 'error';
      setAdviseError(t(teamFailureMessageKey(outcome.reason)));
      setAdviseResult({
        scopeKey: callViewScope,
        dataUpdatedAt: callDataUpdatedAt,
        data: buildDeterministicCoverageSummary(data, locale, fallbackMode),
      });
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === callScope &&
        adviseReqRef.current === requestId
      ) {
        setAdviseBusy(false);
      }
    }
  }, [
    data,
    consoleQuery.dataUpdatedAt,
    adviseBusy,
    isReadOnly,
    client,
    selectedDepartmentId,
    locale,
    applyFailureOutcome,
    qc,
    serverUrl,
    orgSlug,
    aiStatusQuery.data,
  ]);

  if (!isStaff) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.team.viewerBlocked')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  if (isReadOnly) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const busyMutations = submittingTarget !== null;

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 4 }}>
      {headerContent}

      {isUnlinkedManager ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.team.unlinkedNotice')}</Body>
        </Banner>
      ) : null}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.team.title')}</SectionHeading>
          <Body tone="muted">{t('hr.team.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.team.refresh')}
          busy={consoleQuery.isFetching && !consoleQuery.isPending}
          disabled={isReadOnly || busyMutations}
          onPress={handleRefresh}
        />
      </View>

      {consoleQuery.isPending ? (
        <View style={{ paddingVertical: 20, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.team.loading')} />
          <Body tone="muted">{t('hr.team.loading')}</Body>
        </View>
      ) : null}

      {consoleQuery.isError && !isStaleConsoleError ? (
        <Banner
          tone={
            consoleErrorReason === 'offline' || consoleErrorReason === 'kernel-step-up'
              ? 'warn'
              : 'danger'
          }
        >
          <Body
            tone={
              consoleErrorReason === 'offline' || consoleErrorReason === 'kernel-step-up'
                ? 'warning'
                : 'danger'
            }
          >
            {t(teamFailureMessageKey(consoleErrorReason ?? 'refused'))}
          </Body>
          {consoleErrorReason === 'kernel-step-up' ? (
            <>
              {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                onPress={() => void handleVerifyMfa()}
              />
            </>
          ) : (
            <View style={styles.actionsRow}>
              <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
              {selectedDepartmentId !== '' ? (
                <LinkButton
                  label={t('hr.team.dept.resetAll')}
                  onPress={() => handleDepartmentSelect('')}
                />
              ) : null}
            </View>
          )}
        </Banner>
      ) : null}

      {data && !data.managesTeam && !hasTeamBranchCoverage ? (
        <Banner tone="info">
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.team.nonManager.title')}
          </Text>
          <Body tone="muted">{t('hr.team.nonManager.body')}</Body>
        </Banner>
      ) : null}

      {hasTeamBranchCoverage ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          {(() => {
            const totals = teamBranchSummary?.totals ?? null;
            const totalGaps = Math.max(
              totals?.understaffedCount ?? 0,
              teamBranchGaps?.totalGaps ?? 0,
            );
            const criticalGaps = Math.max(
              totals?.criticalUnderstaffedCount ?? 0,
              teamBranchGaps?.criticalCount ?? 0,
            );
            const coveragePct = totals?.coveragePercent ?? null;
            const otAlertCount = totals?.otCapAlertCount ?? 0;
            const tone = branchCoverageTone({
              coveragePercent: coveragePct,
              criticalUnderstaffedCount: criticalGaps,
              understaffedCount: totalGaps,
            });
            const statusKey =
              tone === 'danger'
                ? 'hr.team.branchCoverage.status.critical'
                : tone === 'warn'
                  ? 'hr.team.branchCoverage.status.warn'
                  : 'hr.team.branchCoverage.status.healthy';
            const dateFrom = teamBranchSummary?.dateFrom ?? teamBranchGaps?.dateFrom ?? branchWindow.dateFrom;
            const dateTo = teamBranchSummary?.dateTo ?? teamBranchGaps?.dateTo ?? branchWindow.dateTo;
            const topGaps = (teamBranchGaps?.gaps ?? []).slice(0, 4);

            return (
              <>
                <View style={styles.row}>
                  <View style={{ flex: 1, gap: 2 }}>
                    <SectionHeading>{t('hr.team.branchCoverage.title')}</SectionHeading>
                    <Body tone="muted">{t('hr.team.branchCoverage.subtitle')}</Body>
                  </View>
                  <Badge tone={tone} label={t(statusKey)} />
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.team.branchCoverage.period', {
                    from: formatDateShort(dateFrom, locale),
                    to: formatDateShort(dateTo, locale),
                  })}
                </Text>

                {totals ? (
                  <View style={styles.actionsRow}>
                    <View
                      style={[
                        styles.card,
                        {
                          flex: 1,
                          minWidth: 140,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          gap: 4,
                        },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.coverage')}
                      </Text>
                      <Text style={[styles.amount, { color: palette.text }]}>
                        {formatBranchCoveragePct(totals.coveragePercent, locale)}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.shiftsRatio', {
                          scheduled: String(totals.scheduledShifts),
                          target: String(totals.targetHeadcountTotal),
                        })}
                      </Text>
                    </View>

                    <View
                      style={[
                        styles.card,
                        {
                          flex: 1,
                          minWidth: 140,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          gap: 4,
                        },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.gaps')}
                      </Text>
                      <Text
                        style={[
                          styles.amount,
                          {
                            color:
                              criticalGaps > 0
                                ? palette.danger
                                : totalGaps > 0
                                  ? palette.warning
                                  : palette.text,
                          },
                        ]}
                      >
                        {String(totalGaps)}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.criticalGaps', {
                          count: String(criticalGaps),
                        })}
                      </Text>
                    </View>

                    <View
                      style={[
                        styles.card,
                        {
                          flex: 1,
                          minWidth: 140,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          gap: 4,
                        },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.otAlerts')}
                      </Text>
                      <Text
                        style={[
                          styles.amount,
                          { color: otAlertCount > 0 ? palette.warning : palette.text },
                        ]}
                      >
                        {String(otAlertCount)}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.otHours', {
                          hours: formatBranchDecimalHours(totals.overtimeHours, locale),
                        })}
                      </Text>
                    </View>

                    <View
                      style={[
                        styles.card,
                        {
                          flex: 1,
                          minWidth: 140,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          gap: 4,
                        },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.branchCoverage.kpi.floater')}
                      </Text>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '700' }]}>
                        {t('hr.team.branchCoverage.kpi.floaterDetail', {
                          borrowed: formatBranchDecimalHours(totals.floaterHoursBorrowed, locale),
                          lent: formatBranchDecimalHours(totals.floaterHoursLent, locale),
                        })}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {totalGaps > 0 || otAlertCount > 0 ? (
                  <Banner tone={criticalGaps > 0 ? 'danger' : 'warn'}>
                    <Body tone={criticalGaps > 0 ? 'danger' : 'warning'}>
                      {t('hr.team.branchCoverage.lyAlert', {
                        gaps: String(totalGaps),
                        ot: String(otAlertCount),
                      })}
                    </Body>
                  </Banner>
                ) : null}

                {teamBranchSummary && teamBranchSummary.branches.length > 0 ? (
                  <View style={{ gap: 8 }}>
                    {teamBranchSummary.branches.map((branch) => {
                      const branchTone = branchCoverageTone({
                        coveragePercent: branch.coveragePercent,
                        criticalUnderstaffedCount: branch.criticalUnderstaffedCount,
                        understaffedCount: branch.understaffedCount,
                      });
                      const branchTitle =
                        formatShiftBranchBadge(branch) ?? branch.workLocationName;
                      return (
                        <View
                          key={branch.workLocationId}
                          style={[
                            styles.card,
                            {
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              gap: 4,
                            },
                          ]}
                        >
                          <View style={styles.row}>
                            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                              {branchTitle}
                            </Text>
                            <Badge
                              tone={branchTone}
                              label={formatBranchCoveragePct(branch.coveragePercent, locale)}
                            />
                          </View>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.team.branchCoverage.branchMeta', {
                              scheduled: String(branch.scheduledShifts),
                              target: String(branch.targetHeadcountTotal),
                              gaps: String(branch.understaffedCount),
                              critical: String(branch.criticalUnderstaffedCount),
                              ot: String(branch.otCapAlertCount),
                            })}
                          </Text>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.team.branchCoverage.branchFloater', {
                              borrowed: formatBranchDecimalHours(
                                branch.floaterHoursBorrowed,
                                locale,
                              ),
                              lent: formatBranchDecimalHours(branch.floaterHoursLent, locale),
                            })}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                ) : null}

                {topGaps.length > 0 ? (
                  <View style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('hr.team.branchCoverage.gapPreviewHeading', {
                        count: String(teamBranchGaps?.totalGaps ?? topGaps.length),
                      })}
                    </Text>
                    {topGaps.map((gap) => (
                      <Text
                        key={`${gap.targetId}:${gap.workDate}`}
                        style={[
                          styles.meta,
                          { color: gap.severity === 'critical' ? palette.danger : palette.warning },
                        ]}
                      >
                        {`• ${t('hr.team.branchCoverage.gapItem', {
                          date: formatDateShort(gap.workDate, locale),
                          shift: `${gap.shiftName} (${gap.shiftCode})`,
                          branch:
                            formatShiftBranchBadge(gap) ??
                            t('hr.team.branchCoverage.branchUnassigned'),
                          shortfall: String(Math.max(gap.shortfallMin, gap.shortfallTarget)),
                        })}`}
                      </Text>
                    ))}
                  </View>
                ) : null}
              </>
            );
          })()}
        </View>
      ) : null}

      {!consoleErrorReason ? (
        <HrTeamLeaveCalendarCard
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          localizationPack={localizationPack}
          defaultDepartmentId={selectedDepartmentId}
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          refreshSignal={leaveCalendarRefreshSignal}
          onDecided={handleLeaveCalendarDecided}
          onScopeRevoked={onScopeRevoked}
        />
      ) : null}

      {!consoleErrorReason && (managesTeam || hasTeamBranchCoverage || hasManagedTeamInScope) ? (
        <HrAttendanceExceptionsCard
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          localizationPack={localizationPack}
          defaultDepartmentId={selectedDepartmentId}
          defaultLegalEntityId={selectedDepartmentLegalEntityId}
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          refreshSignal={attendanceWorkbenchRefreshSignal}
          onDecided={handleAttendanceWorkbenchDecided}
          onScopeRevoked={onScopeRevoked}
        />
      ) : null}

      {!isReadOnly && !consoleErrorReason ? (
        <HrHeadcountSlotsCard
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          departmentId={selectedDepartmentId}
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          refreshSignal={headcountSlotsRefreshSignal}
          onScopeRevoked={onScopeRevoked}
        />
      ) : null}

      {!isReadOnly && !consoleErrorReason ? (
        <HrKioskOfflineQueueSection
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          forceVisible={initialFocusKioskOffline}
          initialHighSkewOnly={initialFocusKioskHighSkew}
          refreshSignal={kioskOfflineRefreshSignal}
          onScopeRevoked={onScopeRevoked}
          onDecided={handleKioskOfflineDecided}
        />
      ) : null}

      {!isReadOnly && !consoleErrorReason ? (
        <HrStaffExpenseApprovalSection
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          mode="branch"
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          refreshSignal={staffExpenseRefreshSignal}
          onScopeRevoked={onScopeRevoked}
        />
      ) : null}

      {!isReadOnly && !consoleErrorReason ? (
        <HrCommissionApprovalSection
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          selfEmployeeId={selfEmployeeId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          mode="manager"
          departmentId={selectedDepartmentId}
          isActive={isActiveTab}
          isReadOnly={isReadOnly}
          refreshSignal={commissionRefreshSignal}
          onScopeRevoked={onScopeRevoked}
        />
      ) : null}

      {data && data.managesTeam && switcher ? (
        <>
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
            ]}
          >
            <View style={styles.actionsRow}>
              {switcher.activeDepartment ? (
                <>
                  <Badge tone="info" label={switcher.activeDepartment.name} />
                  <Badge
                    tone="info"
                    label={t('hr.team.dept.headcountBadge', {
                      count: String(switcher.activeDepartment.activeHeadcount),
                    })}
                  />
                </>
              ) : (
                <Badge
                  tone="info"
                  label={t('hr.team.dept.allBadge', {
                    count: String(data.departments.length),
                  })}
                />
              )}

              {switcher.delegationBadge ? (
                <Badge
                  tone="warn"
                  label={
                    switcher.delegationBadge.kind === 'from'
                      ? t('hr.team.dept.delegatedFromBadge', {
                          name: switcher.delegationBadge.delegatorName,
                        })
                      : switcher.delegationBadge.kind === 'multi'
                        ? t('hr.team.dept.delegatedMultiBadge', {
                            count: String(switcher.delegationBadge.count),
                          })
                        : t('hr.team.dept.delegatedActiveBadge')
                  }
                />
              ) : null}
            </View>

            {switcher.showSwitcher ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.team.dept.heading')}
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.actionsRow}
                >
                  <ChoiceChip
                    label={t('hr.team.dept.allOption', {
                      count: String(switcher.totalPendingCount),
                    })}
                    selected={selectedDepartmentId === ''}
                    disabled={busyMutations || adviseBusy}
                    onPress={() => handleDepartmentSelect('')}
                  />
                  {data.departments.map((dept) => (
                    <ChoiceChip
                      key={dept.id}
                      label={
                        dept.viaDelegation
                          ? t('hr.team.dept.delegatedOption', {
                              name: dept.name,
                              pending: String(dept.pendingCount),
                            })
                          : t('hr.team.dept.directOption', {
                              name: dept.name,
                              pending: String(dept.pendingCount),
                            })
                      }
                      selected={selectedDepartmentId === dept.id}
                      disabled={busyMutations || adviseBusy}
                      onPress={() => handleDepartmentSelect(dept.id)}
                    />
                  ))}
                </ScrollView>
              </View>
            ) : null}
          </View>

          <View style={styles.actionsRow}>
            <View
              style={[
                styles.card,
                {
                  flex: 1,
                  minWidth: 140,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  gap: 4,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.pending')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {String(data.kpis.pendingCount)}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                {
                  flex: 1,
                  minWidth: 140,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  gap: 4,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.clean')}
              </Text>
              <Text
                style={[
                  styles.amount,
                  { color: queueBatchSummary.cleanCount > 0 ? palette.success : palette.text },
                ]}
              >
                {String(queueBatchSummary.cleanCount)}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                {
                  flex: 1,
                  minWidth: 140,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  gap: 4,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.riskDays')}
              </Text>
              <Text
                style={[
                  styles.amount,
                  {
                    color:
                      data.kpis.highRiskDaysCount > 0
                        ? palette.danger
                        : data.kpis.watchDaysCount > 0
                          ? palette.warning
                          : palette.text,
                  },
                ]}
              >
                {String(data.kpis.highRiskDaysCount)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.watchDays', { count: String(data.kpis.watchDaysCount) })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                {
                  flex: 1,
                  minWidth: 140,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  gap: 4,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.otWatch')}
              </Text>
              <Text
                style={[
                  styles.amount,
                  {
                    color:
                      otWatchSummary.exceededCount > 0
                        ? palette.danger
                        : otWatchSummary.totalCount > 0
                          ? palette.warning
                          : palette.text,
                  },
                ]}
              >
                {String(otWatchSummary.totalCount)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.kpis.otExceeded', { count: String(otWatchSummary.exceededCount) })}
              </Text>
            </View>
          </View>

          <View style={{ gap: 8 }}>
            <View style={styles.row}>
              <SectionHeading>{t('hr.team.coverage.title')}</SectionHeading>
              {selectedCoverageDate !== null ? (
                <LinkButton
                  label={t('hr.team.coverage.clearDate', {
                    date: formatDateShort(selectedCoverageDate, locale),
                  })}
                  onPress={() => handleSelectCoverageDate(null)}
                />
              ) : null}
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.actionsRow}
            >
              {data.coverageStrip.map((day) => {
                const isSelected = selectedCoverageDate === day.date;
                const borderColor = isSelected
                  ? palette.primary
                  : day.riskLevel === 'risk'
                    ? palette.danger
                    : day.riskLevel === 'watch'
                      ? palette.warning
                      : palette.border;
                return (
                  <Pressable
                    key={day.date}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    accessibilityLabel={[
                      `${day.dayAlias} ${formatDateShort(day.date, locale)}`,
                      t(coverageRiskMessageKey(day.riskLevel)),
                      t('hr.team.coverage.ratio', { pct: String(day.coveragePct) }),
                      ...(day.projectedCoveragePct < day.coveragePct
                        ? [t('hr.team.coverage.projected', { pct: String(day.projectedCoveragePct) })]
                        : []),
                      t('hr.team.coverage.counts', {
                        approved: String(day.approvedAbsenceCount),
                        pending: String(day.pendingLeaveCount),
                      }),
                    ].join(', ')}
                    onPress={() =>
                      handleSelectCoverageDate(isSelected ? null : day.date)
                    }
                    style={[
                      styles.card,
                      {
                        minHeight: 48,
                        minWidth: 146,
                        padding: 12,
                        gap: 6,
                        borderWidth: isSelected ? 2 : 1,
                        borderColor,
                        backgroundColor: palette.surface,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                        {`${day.dayAlias} · ${formatDateShort(day.date, locale)}`}
                      </Text>
                    </View>
                    <Badge
                      tone={coverageRiskTone(day.riskLevel)}
                      label={t(coverageRiskMessageKey(day.riskLevel))}
                    />
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('hr.team.coverage.ratio', { pct: String(day.coveragePct) })}
                    </Text>
                    {day.projectedCoveragePct < day.coveragePct ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.team.coverage.projected', {
                          pct: String(day.projectedCoveragePct),
                        })}
                      </Text>
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.team.coverage.counts', {
                        approved: String(day.approvedAbsenceCount),
                        pending: String(day.pendingLeaveCount),
                      })}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          <View style={{ gap: 8 }}>
            <PrimaryButton
              label={
                submittingTarget === 'clean-batch'
                  ? t('hr.team.batch.submitting')
                  : t('hr.team.batch.approveButton', {
                      count: String(cleanBatch.submittableCount),
                    })
              }
              busy={submittingTarget === 'clean-batch'}
              disabled={cleanBatch.cleanCount === 0 || busyMutations}
              onPress={() => {
                setActionError(null);
                setActionSuccess(null);
                if (cleanConfirmOpen) {
                  setCleanConfirmOpen(false);
                  setCleanConfirmSnapshot(null);
                } else {
                  setCleanConfirmSnapshot({
                    items: cleanBatch.cleanItems.slice(0, HR_TEAM_BATCH_MAX),
                    selfBlockedCount: cleanBatch.selfBlockedCount,
                    overlapCount: cleanBatch.overlapCount,
                    otCapRiskCount: cleanBatch.otCapRiskCount,
                    otherFlaggedCount: cleanBatch.otherFlaggedCount,
                    remainingAboveLimitCount: cleanBatch.remainingAboveLimitCount,
                  });
                  setCleanConfirmOpen(true);
                }
              }}
            />

            {cleanConfirmOpen && cleanConfirmSnapshot && activeCleanConfirmItems.length > 0 ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.primary, backgroundColor: palette.surface, gap: 10 },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('hr.team.batch.confirmTitle')}
                </Text>
                <Body>
                  {t('hr.team.batch.confirmSummary', {
                    clean: String(activeCleanConfirmItems.length),
                    selfBlocked: String(cleanConfirmSnapshot.selfBlockedCount),
                    overlap: String(cleanConfirmSnapshot.overlapCount),
                    otRisk: String(cleanConfirmSnapshot.otCapRiskCount),
                    flagged: String(cleanConfirmSnapshot.otherFlaggedCount),
                  })}
                </Body>
                {cleanConfirmSnapshot.remainingAboveLimitCount > 0 ? (
                  <Body tone="warning">
                    {t('hr.team.batch.limitNotice', {
                      max: String(HR_TEAM_BATCH_MAX),
                      remaining: String(cleanConfirmSnapshot.remainingAboveLimitCount),
                    })}
                  </Body>
                ) : null}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.team.batch.noteLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.team.batch.noteLabel')}
                  value={batchNote}
                  onChangeText={setBatchNote}
                  maxLength={HR_TEAM_APPROVAL_NOTE_MAX}
                  placeholder={t('hr.team.batch.notePlaceholder')}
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
                  <View style={{ flex: 1, minWidth: 140 }}>
                    <PrimaryButton
                      label={t('hr.team.batch.confirmSubmit', {
                        count: String(activeCleanConfirmItems.length),
                      })}
                      busy={submittingTarget === 'clean-batch'}
                      disabled={busyMutations}
                      onPress={() => void handleBatchApproveClean()}
                    />
                  </View>
                  <SecondaryButton
                    label={t('hr.team.batch.cancel')}
                    disabled={busyMutations}
                    onPress={() => {
                      setCleanConfirmOpen(false);
                      setCleanConfirmSnapshot(null);
                      setBatchNote('');
                    }}
                  />
                </View>
              </View>
            ) : null}
          </View>

          {actionSuccess ? (
            <Banner tone="info">
              <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                {actionSuccess}
              </Text>
            </Banner>
          ) : null}

          {actionError ? (
            <Banner tone={needsMfaStepUp ? 'warn' : 'danger'}>
              <Body tone={needsMfaStepUp ? 'warning' : 'danger'}>{actionError}</Body>
              {needsMfaStepUp && mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              {needsMfaStepUp ? (
                <PrimaryButton
                  label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                  busy={verifyingMfa}
                  onPress={() => void handleVerifyMfa()}
                />
              ) : null}
            </Banner>
          ) : null}

          <View style={{ gap: 8 }}>
            <SectionHeading>
              {t('hr.team.queue.title', { count: String(filteredQueue.length) })}
            </SectionHeading>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.actionsRow}
            >
              {TEAM_QUEUE_CATEGORIES.map((cat) => (
                <ChoiceChip
                  key={cat}
                  label={t(
                    cat === 'all'
                      ? 'hr.team.filters.categoryAll'
                      : (`hr.team.filters.${cat}` as const),
                    { count: String(categoryCounts[cat]) },
                  )}
                  selected={categoryFilter === cat}
                  onPress={() => handleSelectCategoryFilter(cat)}
                />
              ))}
            </ScrollView>

            <View style={styles.actionsRow}>
              {TEAM_QUEUE_READINESS_FILTERS.map((opt) => {
                const count =
                  opt === 'all'
                    ? data.pendingQueue.length
                    : opt === 'clean'
                      ? queueBatchSummary.cleanCount
                      : queueBatchSummary.excludedCount;
                const key =
                  opt === 'all'
                    ? 'hr.team.filters.readinessAll'
                    : opt === 'clean'
                      ? 'hr.team.filters.readinessClean'
                      : 'hr.team.filters.readinessReview';
                return (
                  <ChoiceChip
                    key={opt}
                    label={t(key, { count: String(count) })}
                    selected={readinessFilter === opt}
                    onPress={() => handleSelectReadinessFilter(opt)}
                  />
                );
              })}
            </View>

            {selectedCoverageDate !== null ? (
              <Banner tone="info">
                <View style={styles.row}>
                  <View style={{ flex: 1, minWidth: 160 }}>
                    <Body>
                      {t('hr.team.filters.dateBanner', {
                        date: formatDateShort(selectedCoverageDate, locale),
                        count: String(filteredQueue.length),
                      })}
                    </Body>
                  </View>
                  <LinkButton
                    label={t('hr.team.filters.showAllDates')}
                    onPress={() => handleSelectCoverageDate(null)}
                  />
                </View>
              </Banner>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );

  const listFooter = useMemo(
    () =>
      data && data.managesTeam ? (
        <View style={{ gap: 12, marginTop: 12 }}>
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
          ]}
        >
          <View style={styles.row}>
            <SectionHeading>{t('hr.team.otWatch.title')}</SectionHeading>
            <Badge
              tone={otWatchSummary.totalCount > 0 ? 'warn' : 'info'}
              label={String(otWatchSummary.totalCount)}
            />
          </View>
          {data.otCapWatch.length === 0 ? (
            <Body tone="muted">{t('hr.team.otWatch.empty')}</Body>
          ) : (
            <View style={{ gap: 8 }}>
              {data.otCapWatch.map((watch) => (
                <View
                  key={watch.employeeId}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {watch.employeeName}
                    </Text>
                    <Badge
                      tone={otWatchStatusTone(watch.status)}
                      label={t(otWatchStatusMessageKey(watch.status))}
                    />
                  </View>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {`${watch.employeeCode} · ${watch.departmentName}`}
                  </Text>
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {formatOtHoursRatio(watch.ytdHours, watch.annualCapHours, locale)}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.team.otWatch.utilization', {
                        pct: String(watch.utilizationPct),
                      })}
                    </Text>
                  </View>
                </View>
              ))}
            </View>
          )}
        </View>

        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
          ]}
        >
          <SectionHeading>{t('hr.team.ly.title')}</SectionHeading>
          <Badge tone="info" label={t('hr.team.ly.privacyBadge')} />
          <Body tone="muted">{t('hr.team.ly.humanNotice')}</Body>

          {aiStatusQuery.data &&
          (aiStatusQuery.data.aiStopped || aiStatusQuery.data.aiBudgetSpent) ? (
            <Banner tone="warn">
              <Body tone="warning">
                {aiStatusQuery.data.aiStopped
                  ? t('hr.team.ly.aiStoppedHint')
                  : t('hr.team.ly.aiBudgetHint')}
              </Body>
            </Banner>
          ) : null}

          <PrimaryButton
            label={adviseBusy ? t('hr.team.ly.running') : t('hr.team.ly.button')}
            busy={adviseBusy}
            disabled={adviseBusy || busyMutations}
            onPress={() => void handleAnalyzeCoverageWithLy()}
          />

          {adviseError ? (
            <Banner tone={adviseNeedsMfa || visibleAdvise !== null ? 'warn' : 'danger'}>
              <Body tone={adviseNeedsMfa || visibleAdvise !== null ? 'warning' : 'danger'}>
                {adviseError}
              </Body>
              {adviseNeedsMfa && mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
              {adviseNeedsMfa ? (
                <PrimaryButton
                  label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                  busy={verifyingMfa}
                  onPress={() => void handleVerifyMfa()}
                />
              ) : null}
            </Banner>
          ) : null}

          {visibleAdvise ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
              ]}
            >
              <View style={styles.actionsRow}>
                {visibleAdvise.tainted && visibleAdvise.ai === 'used' ? (
                  <Badge tone="warn" label={t('hr.team.ly.taintedBadge')} />
                ) : null}
                <Badge
                  tone={lyModeBadgeTone(visibleAdvise.ai)}
                  label={t(lyModeMessageKey(visibleAdvise.ai))}
                />
              </View>

              {visibleAdvise.ai !== 'used' ? (
                <Banner tone="info">
                  <Body tone="muted">{t('hr.team.ly.fallbackNotice')}</Body>
                </Banner>
              ) : null}

              <Body>
                {visibleAdvise.ai !== 'used'
                  ? visibleAdvise.deterministicSummary || visibleAdvise.summary
                  : visibleAdvise.summary}
              </Body>

              {visibleAdvise.highlights.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                    {t('hr.team.ly.highlightsTitle')}
                  </Text>
                  {visibleAdvise.highlights.map((line, idx) => (
                    <Text key={`${idx}-${line}`} style={[styles.meta, { color: palette.muted }]}>
                      {`- ${line}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {visibleAdvise.nextActions.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                    {t('hr.team.ly.nextActionsTitle')}
                  </Text>
                  {visibleAdvise.nextActions.map((line, idx) => (
                    <Text key={`${idx}-${line}`} style={[styles.meta, { color: palette.muted }]}>
                      {`- ${line}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.team.ly.disclaimer')}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
      ) : undefined,
    [
      data,
      palette,
      otWatchSummary.totalCount,
      locale,
      aiStatusQuery.data,
      adviseBusy,
      busyMutations,
      handleAnalyzeCoverageWithLy,
      adviseError,
      adviseNeedsMfa,
      mfaFeedback,
      verifyingMfa,
      handleVerifyMfa,
      visibleAdvise,
    ],
  );

  const handleRowApprove = useCallback(
    (item: HrTeamManagerQueueItem) => {
      void handleSingleDecision(item, 'approve');
    },
    [handleSingleDecision],
  );

  const handleRowToggleReject = useCallback((itemKey: string) => {
    setActionError(null);
    setActionSuccess(null);
    setRejectNote('');
    setRejectingItemKey((cur) => (cur === itemKey ? null : itemKey));
  }, []);

  const handleRowConfirmReject = useCallback(
    (item: HrTeamManagerQueueItem) => {
      void handleSingleDecision(item, 'reject', rejectNote);
    },
    [handleSingleDecision, rejectNote],
  );

  const handleRowCancelReject = useCallback(() => {
    setRejectingItemKey(null);
    setRejectNote('');
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={data && data.managesTeam ? filteredQueue : []}
        keyExtractor={(item) => queueItemKey(item)}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={10}
        windowSize={7}
        refreshControl={
          <RefreshControl
            refreshing={consoleQuery.isFetching && !consoleQuery.isPending}
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          data && data.managesTeam && filteredQueue.length === 0 ? (
            <Banner tone="info">
              <Body tone="muted">{t('hr.team.queue.empty')}</Body>
            </Banner>
          ) : undefined
        }
        ListFooterComponent={listFooter}
        renderItem={({ item }) => {
          const itemKey = queueItemKey(item);
          return (
            <TeamQueueRow
              item={item}
              locale={locale}
              isRejecting={rejectingItemKey === itemKey}
              isCoverageMatch={
                selectedCoverageDate !== null &&
                doesQueueItemOverlapDate(item, selectedCoverageDate)
              }
              submittingTarget={submittingTarget}
              busyMutations={busyMutations}
              rejectNote={rejectingItemKey === itemKey ? rejectNote : ''}
              onChangeRejectNote={setRejectNote}
              onApprove={handleRowApprove}
              onToggleReject={handleRowToggleReject}
              onConfirmReject={handleRowConfirmReject}
              onCancelReject={handleRowCancelReject}
            />
          );
        }}
      />
    </View>
  );
}
