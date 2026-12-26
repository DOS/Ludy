// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Owner/HR Action Feed (12 categories, 6 bucket chips, weekly brief, safe in-app routing)
// and Executive HR Pulse (6m/12m KPIs, department breakdown, zero-PII Ly executive digest) (issue #9663).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  memo,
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
  FlatList,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import type { LocalAuthPort } from '../../auth/session.ts';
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
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadHrBranchGapsSummary,
  loadHrOwnerBranchLaborCost,
  loadHrSalaryFreeBranchSummary,
} from './branch-coverage-actions.ts';
import {
  branchCoverageTone,
  canViewOwnerBranchLaborCost,
  createBranchCostGate,
  currentBranchCoverageWindow,
  formatBranchCoveragePct,
  formatBranchDecimalHours,
  formatBranchLaborVnd,
  hrOpsBranchCostQueryKey,
  hrOpsBranchGapsQueryKey,
  hrOpsBranchGapsScopeKey,
  hrOpsBranchSummaryQueryKey,
  hrOpsBranchSummaryScopeKey,
  purgeOpsBranchCostQueries,
  type BranchCoverageFailureReason,
  type HrShiftCoverageBranchGapsResult,
  type OwnerBranchLaborCostSummary,
  type SalaryFreeBranchSummary,
} from './branch-coverage-model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import { purgeAttendanceWorkbenchQueriesForTrigger } from './hr-query-cache.ts';
import { hrSelfOnboardingScopeKey } from './self-onboarding-model.ts';
import {
  loadHrOpsActionFeed,
  loadHrOpsExecutiveDashboard,
  loadHrTodayAttendanceWorkbenchWatches,
  loadHrTodayJobPayWatches,
  loadHrTodayLeaveCalendarWatches,
  loadHrTodayRecruitingWatches,
  requestHrOpsExecutiveDigest,
} from './ops-pulse-actions.ts';
import { formatShiftBranchBadge } from './shifts-model.ts';
import { HrAttendanceExceptionsCard } from './HrAttendanceExceptionsCard.tsx';
import { HrKioskOfflineQueueSection } from './HrKioskOfflineQueueSection.tsx';
import {
  actionFeedBucketBadgeMessageKey,
  actionFeedBucketFilterMessageKey,
  actionFeedItemTitleKey,
  actionFeedSeverityMessageKey,
  actionFeedSeverityTone,
  buildDeterministicExecutiveDigest,
  canOpenHrOpsSubTab,
  countForActionFeedBucket,
  executiveDigestAiReasonMessageKey,
  executiveDigestAiReasonTone,
  executiveRunStatusMessageKey,
  executiveRunStatusTone,
  filterActionFeedItems,
  formatActionFeedBriefBullet,
  formatActionFeedDaysHint,
  formatExecutiveDecimal,
  formatExecutivePct,
  formatExecutiveVnd,
  HR_ACTION_FEED_FILTER_BUCKETS,
  HR_ACTION_FEED_WINDOW_DEFAULT,
  HR_ACTION_FEED_WINDOW_PRESETS,
  HR_EXECUTIVE_WINDOW_MONTHS,
  hrOpsActionFeedQueryKey,
  hrOpsActionFeedScopeKey,
  hrOpsExecutiveQueryKey,
  hrOpsExecutiveScopeKey,
  hrOpsTodayAttendanceWatchesQueryKey,
  hrOpsTodayAttendanceWatchesScopeKey,
  hrOpsTodayLeaveWatchesQueryKey,
  hrOpsTodayLeaveWatchesScopeKey,
  hrOpsTodayRecruitingWatchesQueryKey,
  hrOpsTodayRecruitingWatchesScopeKey,
  hrOpsTodayWatchesQueryKey,
  hrOpsTodayWatchesScopeKey,
  mergeActionFeedWithJobPayWatches,
  opsPulseFailureMessageKey,
  resolveActionFeedNavigation,
  type HrActionFeedDisplayItem,
  type HrActionFeedFilterBucket,
  type HrActionFeedResult,
  type HrExecutiveDashboardResult,
  type HrExecutiveDepartmentSummary,
  type HrExecutiveDigestResult,
  type HrExecutiveWindowMonths,
  type HrRecruitingWatchFocus,
  type OpsPulseFailureReason,
} from './ops-pulse-model.ts';

export interface HrOpsPulseSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  canOpenTeam: boolean;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onNavigateHrTab?: (tab: 'team') => void;
  onFocusSelfOnboarding?: (options: { filter: 'payroll_blocking' | 'pending_review' }) => void;
  onFocusJobPayChange?: (options: { filter: 'pending_approval' | 'scheduled' }) => void;
  onOpenGuidedPayroll?: (options: { step: 1 | 2 | 3; runId: string | null }) => void;
  onFocusRecruiting?: (options: { focus: HrRecruitingWatchFocus }) => void;
  onRefresh?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  localAuth?: LocalAuthPort;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

interface ActionFeedCardProps {
  item: HrActionFeedDisplayItem;
  locale: Locale;
  canOpenTeam: boolean;
  onNavigateHrTab?: (tab: 'team') => void;
  onFocusKioskOffline?: (options: { filterHighSkew: boolean }) => void;
  onFocusSelfOnboarding?: (options: { filter: 'payroll_blocking' | 'pending_review' }) => void;
  onFocusJobPayChange?: (options: { filter: 'pending_approval' | 'scheduled' }) => void;
  onFocusAttendanceWorkbench?: (options: {
    focus: 'exceptions' | 'freeze';
    month: string | null;
  }) => void;
  onOpenGuidedPayroll?: (options: { step: 1 | 2 | 3; runId: string | null }) => void;
  onFocusRecruiting?: (options: { focus: HrRecruitingWatchFocus }) => void;
}

const ActionFeedCard = memo(function ActionFeedCard(props: ActionFeedCardProps) {
  const {
    item,
    locale,
    canOpenTeam,
    onNavigateHrTab,
    onFocusKioskOffline,
    onFocusSelfOnboarding,
    onFocusJobPayChange,
    onFocusAttendanceWorkbench,
    onOpenGuidedPayroll,
    onFocusRecruiting,
  } = props;
  const palette = usePalette();
  const daysHint = formatActionFeedDaysHint(item.daysRemaining, t);
  const navTarget = resolveActionFeedNavigation(item, { canOpenTeam });
  const dueParts = [
    item.dueDate ? t('hr.ops.feed.dueDate', { date: formatDateShort(item.dueDate, locale) }) : null,
    daysHint,
  ].filter((part): part is string => Boolean(part));

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: item.severity === 'critical' ? palette.danger : palette.border,
          backgroundColor: palette.surface,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {t(actionFeedItemTitleKey(item.id))}
        </Text>
        <Badge
          tone={actionFeedSeverityTone(item.severity)}
          label={t(actionFeedSeverityMessageKey(item.severity))}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t(actionFeedBucketBadgeMessageKey(item.bucket))} />
        <Badge
          tone="info"
          label={t('hr.ops.feed.itemCount', { count: String(item.count) })}
        />
        {navTarget.kind === 'web-only' ? (
          <Badge tone="info" label={t('hr.ops.feed.guidance.webOnlyBadge')} />
        ) : null}
      </View>

      {dueParts.length > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>{dueParts.join(' · ')}</Text>
      ) : null}

      {navTarget.kind === 'in-app' && onNavigateHrTab ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() => onNavigateHrTab(navTarget.targetTab)}
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'kiosk-offline' &&
        onFocusKioskOffline ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() =>
            onFocusKioskOffline({ filterHighSkew: Boolean(navTarget.filterHighSkew) })
          }
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'self-onboarding' &&
        onFocusSelfOnboarding ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() => onFocusSelfOnboarding({ filter: navTarget.onboardingFilter })}
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'job-pay-change' &&
        onFocusJobPayChange ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() => onFocusJobPayChange({ filter: navTarget.changeFilter })}
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'attendance-workbench' &&
        onFocusAttendanceWorkbench ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() =>
            onFocusAttendanceWorkbench({ focus: navTarget.focus, month: navTarget.month })
          }
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'recruiting' &&
        onFocusRecruiting ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() => onFocusRecruiting({ focus: navTarget.recruitingFocus })}
        />
      ) : navTarget.kind === 'in-app-section' &&
        navTarget.section === 'payroll-close' &&
        onOpenGuidedPayroll ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() =>
            onOpenGuidedPayroll({ step: navTarget.guidedStep, runId: navTarget.runId })
          }
        />
      ) : (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t(
            navTarget.kind === 'web-only'
              ? navTarget.guidanceKey
              : 'hr.ops.feed.guidance.general',
          )}
        </Text>
      )}
    </View>
  );
});

const DepartmentPulseCard = memo(function DepartmentPulseCard(props: {
  dept: HrExecutiveDepartmentSummary;
  months: HrExecutiveWindowMonths;
  locale: Locale;
  currency: string;
}) {
  const { dept, months, locale, currency } = props;
  const palette = usePalette();
  const deptName =
    dept.departmentId === null ? t('hr.ops.exec.departments.unassigned') : dept.departmentName;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{deptName}</Text>
        <Badge
          tone="info"
          label={t('hr.ops.exec.departments.headcountBadge', {
            count: String(dept.activeHeadcount),
          })}
        />
      </View>

      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
        {t('hr.ops.exec.departments.latestCost', {
          amount: formatExecutiveVnd(dept.latestEmployerCost, locale, currency),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.latestGrossNet', {
          gross: formatExecutiveVnd(dept.latestGross, locale, currency),
          net: formatExecutiveVnd(dept.latestNet, locale, currency),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.windowCost', {
          months: String(months),
          employer: formatExecutiveVnd(dept.windowEmployerCost, locale, currency),
          gross: formatExecutiveVnd(dept.windowGross, locale, currency),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.windowActivity', {
          hours: formatExecutiveDecimal(dept.windowOvertimeHours, locale),
          hires: String(dept.windowNewHires),
          leavers: String(dept.windowLeavers),
        })}
      </Text>
    </View>
  );
});

export function HrOpsPulseSection(props: HrOpsPulseSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    canOpenTeam,
    isActive,
    isReadOnly,
    headerContent,
    onNavigateHrTab,
    onFocusSelfOnboarding,
    onFocusJobPayChange,
    onOpenGuidedPayroll,
    onFocusRecruiting,
    onRefresh,
    onScopeRevoked,
    localAuth = deviceLocalAuth,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canAccessOps = canOpenHrOpsSubTab(role);
  const canRevealBranchCost = canViewOwnerBranchLaborCost(role);

  const [windowDays, setWindowDays] = useState<number>(HR_ACTION_FEED_WINDOW_DEFAULT);
  const [bucketFilter, setBucketFilter] = useState<HrActionFeedFilterBucket>('total');
  const [months, setMonths] = useState<HrExecutiveWindowMonths>(6);
  const [opsForbidden, setOpsForbidden] = useState(false);
  const [branchWindow, setBranchWindow] = useState(() => currentBranchCoverageWindow());
  const [kioskOfflineFocused, setKioskOfflineFocused] = useState(false);
  const [kioskOfflineHighSkew, setKioskOfflineHighSkew] = useState(false);
  const [kioskOfflineRefreshSignal, setKioskOfflineRefreshSignal] = useState(0);
  const [attendanceWorkbenchFocus, setAttendanceWorkbenchFocus] = useState<{
    focus: 'exceptions' | 'freeze';
    month: string | null;
    signal: number;
  } | null>(null);
  const [attendanceWorkbenchRefreshSignal, setAttendanceWorkbenchRefreshSignal] = useState(0);
  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isBackgrounded = appPhase === 'background';

  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const [digestBusy, setDigestBusy] = useState(false);
  const [digestError, setDigestError] = useState<string | null>(null);
  const [digestNeedsMfa, setDigestNeedsMfa] = useState(false);
  const [digestState, setDigestState] = useState<{
    scopeKey: string;
    dataUpdatedAt: number;
    data: HrExecutiveDigestResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const listRef = useRef<FlatList<HrActionFeedDisplayItem> | null>(null);
  const digestReqRef = useRef(0);
  const revokedNotifiedRef = useRef<string | null>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;
  const isBackgroundedRef = useRef(isBackgrounded);
  isBackgroundedRef.current = isBackgrounded;
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const canRevealCostRef = useRef(canRevealBranchCost && !opsForbidden);
  canRevealCostRef.current = canRevealBranchCost && !opsForbidden;
  const localAuthRef = useRef(localAuth);
  localAuthRef.current = localAuth;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const costScopeKey = `${currentScope}:${role}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const digestScopeKey = `${currentScope}:${months}:${locale}`;
  const digestScopeRef = useRef(digestScopeKey);
  digestScopeRef.current = digestScopeKey;
  const attendanceCardOffsetYRef = useRef(0);

  const notifyScopeRevokedOnce = useCallback(
    (reason: 'module-disabled' | 'auth') => {
      const token = `${scopeRef.current}:${reason}`;
      if (revokedNotifiedRef.current === token) return;
      revokedNotifiedRef.current = token;
      onScopeRevoked?.(reason);
    },
    [onScopeRevoked],
  );

  const isTenantScopeCurrent = useCallback((): boolean => {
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

  const isScopeActive = useCallback(
    (expectedScope: string): boolean => {
      return mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent();
    },
    [isTenantScopeCurrent],
  );

  const branchCostGate = useMemo(
    () =>
      createBranchCostGate({
        authenticate: (prompt) => localAuthRef.current.authenticate(prompt),
        level: () => localAuthRef.current.level(),
        purgeQueries: () => purgeOpsBranchCostQueries(qc),
        isScopeActive: () =>
          mountedRef.current &&
          canRevealCostRef.current &&
          !isReadOnlyRef.current &&
          isActiveRef.current &&
          !isBackgroundedRef.current &&
          isTenantScopeCurrent(),
      }),
    [qc, isTenantScopeCurrent],
  );

  const branchCostGateState = useSyncExternalStore(
    branchCostGate.subscribe,
    branchCostGate.snapshot,
    branchCostGate.snapshot,
  );

  const isBranchCostUnlocked =
    canRevealBranchCost &&
    !opsForbidden &&
    !isReadOnly &&
    isActive &&
    isAppActive &&
    branchCostGateState.status === 'unlocked' &&
    branchCostGateState.scopeKey === costScopeKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      branchCostGate.lock('tab-leave');
    };
  }, [branchCostGate]);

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
        branchCostGate.lock('app-background');
      } else if (nextPhase === 'inactive' && branchCostGate.snapshot().status === 'unlocked') {
        branchCostGate.lock('app-background');
      }
    });
    return () => subscription.remove();
  }, [branchCostGate]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        branchCostGate.lock('session-inactive');
      }
    });
  }, [branchCostGate, isTenantScopeCurrent]);

  useEffect(() => {
    branchCostGate.syncContext({
      scopeKey: costScopeKey,
      isActiveTab: isActive && canRevealBranchCost && !opsForbidden,
      isAppActive,
      isBackgrounded,
      isSessionActive: !isReadOnly && isTenantScopeCurrent(),
    });
  }, [
    branchCostGate,
    costScopeKey,
    isActive,
    canRevealBranchCost,
    opsForbidden,
    isAppActive,
    isBackgrounded,
    isReadOnly,
    isTenantScopeCurrent,
  ]);

  useEffect(() => {
    digestReqRef.current += 1;
    revokedNotifiedRef.current = null;
    setWindowDays(HR_ACTION_FEED_WINDOW_DEFAULT);
    setBucketFilter('total');
    setMonths(6);
    setOpsForbidden(false);
    setBranchWindow(currentBranchCoverageWindow());
    setKioskOfflineFocused(false);
    setKioskOfflineHighSkew(false);
    setAttendanceWorkbenchFocus(null);
    attendanceCardOffsetYRef.current = 0;
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setDigestBusy(false);
    setDigestError(null);
    setDigestNeedsMfa(false);
    setDigestState(null);
    branchCostGate.lock('org-switch');
  }, [serverUrl, orgSlug, userId, branchCostGate]);

  useEffect(() => {
    if (!opsForbidden) return;
    digestReqRef.current += 1;
    setDigestBusy(false);
    setDigestState(null);
    setDigestNeedsMfa(false);
    branchCostGate.lock('session-inactive');
    void qc.cancelQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsTodayWatchesScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsTodayRecruitingWatchesScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsBranchSummaryScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsBranchGapsScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsTodayWatchesScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsTodayRecruitingWatchesScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsBranchSummaryScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsBranchGapsScopeKey(serverUrl, orgSlug) });
    purgeOpsBranchCostQueries(qc);
    purgeAttendanceWorkbenchQueriesForTrigger(qc, 'session-inactive');
  }, [opsForbidden, qc, serverUrl, orgSlug, branchCostGate]);

  useEffect(() => {
    digestReqRef.current += 1;
    setDigestBusy(false);
    setDigestError(null);
    setDigestNeedsMfa(false);
    setDigestState(null);
  }, [months, locale]);

  const actionFeedQueryKey = useMemo(
    () => hrOpsActionFeedQueryKey(serverUrl, orgSlug, userId, windowDays),
    [serverUrl, orgSlug, userId, windowDays],
  );

  const actionFeedQuery = useQuery<
    HrActionFeedResult,
    Error & { reason?: OpsPulseFailureReason }
  >({
    queryKey: actionFeedQueryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOpsActionFeed(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { windowDays },
      );

      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        } else if (outcome.reason === 'forbidden' && isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }

      if (!canOpenHrOpsSubTab(outcome.value.callerRole)) {
        if (isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error('forbidden'), { reason: 'forbidden' as const });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const todayJobPayWatchesQuery = useQuery<HrActionFeedDisplayItem[]>({
    queryKey: hrOpsTodayWatchesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTodayJobPayWatches({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        return [];
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActive &&
      canAccessOps &&
      !opsForbidden &&
      Boolean(onFocusJobPayChange),
    retry: false,
    staleTime: 30_000,
  });

  const todayLeaveCalendarWatchesQuery = useQuery<HrActionFeedDisplayItem[]>({
    queryKey: hrOpsTodayLeaveWatchesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTodayLeaveCalendarWatches({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        return [];
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const todayAttendanceWatchesQuery = useQuery<HrActionFeedDisplayItem[]>({
    queryKey: hrOpsTodayAttendanceWatchesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTodayAttendanceWorkbenchWatches({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        return [];
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const todayRecruitingWatchesQuery = useQuery<HrActionFeedDisplayItem[]>({
    queryKey: hrOpsTodayRecruitingWatchesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTodayRecruitingWatches({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        return [];
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActive &&
      canAccessOps &&
      !opsForbidden &&
      Boolean(onFocusRecruiting),
    retry: false,
    staleTime: 30_000,
  });

  const executiveQueryKey = useMemo(
    () => hrOpsExecutiveQueryKey(serverUrl, orgSlug, userId, months),
    [serverUrl, orgSlug, userId, months],
  );

  const executiveQuery = useQuery<
    HrExecutiveDashboardResult,
    Error & { reason?: OpsPulseFailureReason }
  >({
    queryKey: executiveQueryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOpsExecutiveDashboard(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { months },
      );

      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        } else if (outcome.reason === 'forbidden' && isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const opsBranchSummaryQuery = useQuery<
    SalaryFreeBranchSummary | null,
    Error & { reason?: BranchCoverageFailureReason }
  >({
    queryKey: hrOpsBranchSummaryQueryKey(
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
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'forbidden') return null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const opsBranchGapsQuery = useQuery<
    HrShiftCoverageBranchGapsResult | null,
    Error & { reason?: BranchCoverageFailureReason }
  >({
    queryKey: hrOpsBranchGapsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      branchWindow.dateFrom,
      branchWindow.dateTo,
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
        },
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'forbidden') return null;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const opsBranchCostQuery = useQuery<
    OwnerBranchLaborCostSummary | null,
    Error & { reason?: BranchCoverageFailureReason }
  >({
    queryKey: hrOpsBranchCostQueryKey(
      serverUrl,
      orgSlug,
      userId,
      branchWindow.dateFrom,
      branchWindow.dateTo,
    ),
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOwnerBranchLaborCost(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          dateFrom: branchWindow.dateFrom,
          dateTo: branchWindow.dateTo,
        },
        role,
      );
      const snap = branchCostGate.snapshot();
      if (
        signal.aborted ||
        !isTenantScopeCurrent() ||
        snap.status !== 'unlocked' ||
        snap.scopeKey !== costScopeKey
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          branchCostGate.lock('session-inactive');
          notifyScopeRevokedOnce(outcome.reason);
        } else if (outcome.reason === 'forbidden') {
          branchCostGate.lock('session-inactive');
          if (isScopeActive(callScope)) {
            setOpsForbidden(true);
          }
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: isBranchCostUnlocked,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

  const isStaleFeedError =
    actionFeedQuery.isError && actionFeedQuery.error.message === 'stale-session';
  const feedErrorReason =
    actionFeedQuery.isError && !isStaleFeedError ? (actionFeedQuery.error.reason ?? 'refused') : null;

  const isStaleExecError =
    executiveQuery.isError && executiveQuery.error.message === 'stale-session';
  const execErrorReason =
    executiveQuery.isError && !isStaleExecError ? (executiveQuery.error.reason ?? 'refused') : null;

  const accessDeniedReason: 'forbidden' | 'auth' | 'module-disabled' | null =
    !canAccessOps || opsForbidden
      ? 'forbidden'
      : ([feedErrorReason, execErrorReason].find(
          (reason): reason is 'forbidden' | 'auth' | 'module-disabled' =>
            reason === 'forbidden' || reason === 'auth' || reason === 'module-disabled',
        ) ?? null);
  const isAccessDenied = accessDeniedReason !== null;

  const feedData = isAccessDenied ? null : (actionFeedQuery.data ?? null);
  const execData = isAccessDenied ? null : (executiveQuery.data ?? null);
  const branchSummaryData = isAccessDenied ? null : (opsBranchSummaryQuery.data ?? null);
  const branchGapsData = isAccessDenied ? null : (opsBranchGapsQuery.data ?? null);
  const branchCostData =
    isAccessDenied || !isBranchCostUnlocked ? null : (opsBranchCostQuery.data ?? null);
  const hasOpsBranchCoverage =
    (branchSummaryData !== null && branchSummaryData.branches.length > 0) ||
    (branchGapsData !== null && branchGapsData.totalGaps > 0);

  const isStaleBranchCostError =
    opsBranchCostQuery.isError && opsBranchCostQuery.error.message === 'stale-session';
  const branchCostErrorReason =
    isBranchCostUnlocked && opsBranchCostQuery.isError && !isStaleBranchCostError
      ? (opsBranchCostQuery.error.reason ?? 'refused')
      : null;

  const needsMfa =
    !isAccessDenied &&
    (feedErrorReason === 'kernel-step-up' ||
      execErrorReason === 'kernel-step-up' ||
      branchCostErrorReason === 'kernel-step-up');

  const mergedActionFeed = useMemo(() => {
    if (!feedData) return null;
    const watches = isAccessDenied
      ? []
      : [
          ...(todayAttendanceWatchesQuery.data ?? []),
          ...(todayRecruitingWatchesQuery.data ?? []),
          ...(todayLeaveCalendarWatchesQuery.data ?? []),
          ...(todayJobPayWatchesQuery.data ?? []),
        ];
    return mergeActionFeedWithJobPayWatches(feedData.items, feedData.bucketCounts, watches);
  }, [
    feedData,
    isAccessDenied,
    todayAttendanceWatchesQuery.data,
    todayRecruitingWatchesQuery.data,
    todayLeaveCalendarWatchesQuery.data,
    todayJobPayWatchesQuery.data,
  ]);

  const filteredFeedItems = useMemo(() => {
    if (!mergedActionFeed) return [];
    return filterActionFeedItems(mergedActionFeed.items, bucketFilter);
  }, [mergedActionFeed, bucketFilter]);

  const visibleDigest =
    !isAccessDenied &&
    digestState &&
    digestState.scopeKey === digestScopeKey &&
    digestState.dataUpdatedAt === executiveQuery.dataUpdatedAt
      ? digestState.data
      : null;

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !canAccessOps || opsForbidden) return;
    setMfaFeedback(null);
    setDigestError(null);
    setDigestNeedsMfa(false);
    setBranchWindow(currentBranchCoverageWindow());
    setKioskOfflineRefreshSignal((prev) => prev + 1);
    setAttendanceWorkbenchRefreshSignal((prev) => prev + 1);
    onRefresh?.();
    void actionFeedQuery.refetch();
    if (onFocusJobPayChange) {
      void todayJobPayWatchesQuery.refetch();
    }
    void todayLeaveCalendarWatchesQuery.refetch();
    void todayAttendanceWatchesQuery.refetch();
    if (onFocusRecruiting) {
      void todayRecruitingWatchesQuery.refetch();
    }
    void executiveQuery.refetch();
    void opsBranchSummaryQuery.refetch();
    void opsBranchGapsQuery.refetch();
    void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
    if (isBranchCostUnlocked) {
      void opsBranchCostQuery.refetch();
    }
  }, [
    isReadOnly,
    canAccessOps,
    opsForbidden,
    onFocusJobPayChange,
    onFocusRecruiting,
    actionFeedQuery.refetch,
    todayJobPayWatchesQuery.refetch,
    todayLeaveCalendarWatchesQuery.refetch,
    todayAttendanceWatchesQuery.refetch,
    todayRecruitingWatchesQuery.refetch,
    executiveQuery.refetch,
    opsBranchSummaryQuery.refetch,
    opsBranchGapsQuery.refetch,
    onRefresh,
    qc,
    serverUrl,
    orgSlug,
    isBranchCostUnlocked,
    opsBranchCostQuery.refetch,
  ]);

  const handleUnlockBranchCost = useCallback(() => {
    if (!canRevealBranchCost || opsForbidden || isReadOnly) return;
    void branchCostGate.unlock(
      costScopeKey,
      t('hr.ops.branchCoverage.cost.unlockPrompt', { currency }),
    );
  }, [canRevealBranchCost, opsForbidden, isReadOnly, branchCostGate, costScopeKey, currency]);

  const handleHideBranchCost = useCallback(() => {
    branchCostGate.lock('user-hide');
  }, [branchCostGate]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa || !canAccessOps || opsForbidden) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!isScopeActive(callScope)) return;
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
      setDigestNeedsMfa(false);
      await qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
      await qc.invalidateQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
      await qc.invalidateQueries({ queryKey: hrOpsBranchSummaryScopeKey(serverUrl, orgSlug) });
      await qc.invalidateQueries({ queryKey: hrOpsBranchGapsScopeKey(serverUrl, orgSlug) });
      if (isBranchCostUnlocked) {
        void opsBranchCostQuery.refetch();
      }
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [
    isReadOnly,
    verifyingMfa,
    canAccessOps,
    opsForbidden,
    isScopeActive,
    qc,
    serverUrl,
    orgSlug,
    isBranchCostUnlocked,
    opsBranchCostQuery.refetch,
  ]);

  const handleRequestDigest = useCallback(async () => {
    if (!canAccessOps || opsForbidden || isReadOnly || digestBusy || !execData) return;
    const callScope = scopeRef.current;
    const callDigestScope = digestScopeRef.current;
    const snapshotUpdatedAt = executiveQuery.dataUpdatedAt;
    const reqId = digestReqRef.current + 1;
    digestReqRef.current = reqId;

    setDigestBusy(true);
    setDigestError(null);
    setDigestNeedsMfa(false);

    try {
      const outcome = await requestHrOpsExecutiveDigest(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          legalEntityId: execData.legalEntityId,
          months,
          asOfMonth: execData.asOfMonth,
          lang: locale,
        },
      );

      if (
        !isScopeActive(callScope) ||
        digestReqRef.current !== reqId ||
        digestScopeRef.current !== callDigestScope
      ) {
        return;
      }

      if (outcome.ok) {
        setDigestState({
          scopeKey: callDigestScope,
          dataUpdatedAt: snapshotUpdatedAt,
          data: outcome.value,
        });
        return;
      }

      if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
        notifyScopeRevokedOnce(outcome.reason);
        return;
      }
      if (outcome.reason === 'kernel-step-up') {
        setDigestNeedsMfa(true);
        return;
      }
      if (outcome.reason === 'forbidden') {
        setOpsForbidden(true);
        setDigestState(null);
        setDigestError(t('hr.ops.error.forbidden'));
        return;
      }
      if (outcome.reason === 'offline') {
        setDigestError(t('hr.error.offline'));
        return;
      }
      if (outcome.reason === 'validation') {
        setDigestError(t('hr.ops.error.validation'));
        return;
      }

      const fallbackReason = outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
      setDigestState({
        scopeKey: callDigestScope,
        dataUpdatedAt: snapshotUpdatedAt,
        data: buildDeterministicExecutiveDigest(execData, locale, fallbackReason, currency),
      });
    } finally {
      if (mountedRef.current && digestReqRef.current === reqId) {
        setDigestBusy(false);
      }
    }
  }, [
    canAccessOps,
    opsForbidden,
    isReadOnly,
    digestBusy,
    execData,
    executiveQuery.dataUpdatedAt,
    client,
    months,
    locale,
    currency,
    isScopeActive,
    notifyScopeRevokedOnce,
  ]);

  const handleFocusKioskOffline = useCallback((options: { filterHighSkew: boolean }) => {
    setKioskOfflineFocused(true);
    setKioskOfflineHighSkew(options.filterHighSkew);
  }, []);

  const handleFocusAttendanceWorkbench = useCallback(
    (options: { focus: 'exceptions' | 'freeze'; month: string | null }) => {
      setAttendanceWorkbenchFocus((prev) => ({
        focus: options.focus,
        month: options.month,
        signal: (prev?.signal ?? 0) + 1,
      }));
      listRef.current?.scrollToOffset({
        offset: Math.max(0, attendanceCardOffsetYRef.current),
        animated: true,
      });
    },
    [],
  );

  const handleAttendanceWorkbenchDecided = useCallback(() => {
    void actionFeedQuery.refetch();
    void todayAttendanceWatchesQuery.refetch();
  }, [actionFeedQuery.refetch, todayAttendanceWatchesQuery.refetch]);

  const handleFocusSelfOnboarding = useCallback(
    (options: { filter: 'payroll_blocking' | 'pending_review' }) => {
      onFocusSelfOnboarding?.(options);
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
    },
    [onFocusSelfOnboarding],
  );

  const handleFocusJobPayChange = useCallback(
    (options: { filter: 'pending_approval' | 'scheduled' }) => {
      onFocusJobPayChange?.(options);
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
    },
    [onFocusJobPayChange],
  );

  const handleKioskOfflineDecided = useCallback(() => {
    void actionFeedQuery.refetch();
  }, [actionFeedQuery.refetch]);

  const renderFeedItem = useCallback(
    ({ item }: { item: HrActionFeedDisplayItem }) => (
      <ActionFeedCard
        item={item}
        locale={locale}
        canOpenTeam={canOpenTeam}
        onNavigateHrTab={onNavigateHrTab}
        onFocusKioskOffline={handleFocusKioskOffline}
        onFocusSelfOnboarding={onFocusSelfOnboarding ? handleFocusSelfOnboarding : undefined}
        onFocusJobPayChange={onFocusJobPayChange ? handleFocusJobPayChange : undefined}
        onFocusAttendanceWorkbench={handleFocusAttendanceWorkbench}
        onOpenGuidedPayroll={onOpenGuidedPayroll}
        onFocusRecruiting={onFocusRecruiting}
      />
    ),
    [
      locale,
      canOpenTeam,
      onNavigateHrTab,
      handleFocusKioskOffline,
      onFocusSelfOnboarding,
      handleFocusSelfOnboarding,
      onFocusJobPayChange,
      handleFocusJobPayChange,
      handleFocusAttendanceWorkbench,
      onOpenGuidedPayroll,
      onFocusRecruiting,
    ],
  );

  const feedKeyExtractor = useCallback((item: HrActionFeedDisplayItem) => item.id, []);

  if (!canAccessOps) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.ops.error.forbidden')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const isRefreshing =
    (actionFeedQuery.isFetching && !actionFeedQuery.isPending) ||
    (executiveQuery.isFetching && !executiveQuery.isPending) ||
    (opsBranchSummaryQuery.isFetching && !opsBranchSummaryQuery.isPending) ||
    (opsBranchGapsQuery.isFetching && !opsBranchGapsQuery.isPending);

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      {headerContent}

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : null}

      {isAccessDenied ? (
        <Banner tone="warn">
          <Body tone="warning">{t(opsPulseFailureMessageKey(accessDeniedReason))}</Body>
        </Banner>
      ) : null}

      {needsMfa ? (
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

      {!isAccessDenied && !isReadOnly ? (
        <View
          onLayout={(event) => {
            attendanceCardOffsetYRef.current = event.nativeEvent.layout.y;
          }}
        >
          <HrAttendanceExceptionsCard
            serverUrl={serverUrl}
            orgSlug={orgSlug}
            userId={userId}
            locale={locale}
            localizationPack={localizationPack}
            focusedMonth={attendanceWorkbenchFocus?.month ?? null}
            focusFreeze={attendanceWorkbenchFocus?.focus === 'freeze'}
            focusSignal={attendanceWorkbenchFocus?.signal ?? 0}
            isActive={isActive}
            isReadOnly={isReadOnly}
            refreshSignal={attendanceWorkbenchRefreshSignal}
            onDecided={handleAttendanceWorkbenchDecided}
            onScopeRevoked={notifyScopeRevokedOnce}
          />
        </View>
      ) : null}

      {!isAccessDenied && !isReadOnly ? (
        <View style={{ gap: 10 }}>
          <View style={styles.row}>
            <View style={{ flex: 1, gap: 2 }}>
              <SectionHeading>{t('hr.ops.feed.title')}</SectionHeading>
              <Body tone="muted">
                {t('hr.ops.feed.subtitle', { days: String(feedData?.windowDays ?? windowDays) })}
              </Body>
            </View>
            <Badge tone="info" label={t('hr.ops.feed.zeroCostBadge')} />
          </View>

          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.ops.feed.windowLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {HR_ACTION_FEED_WINDOW_PRESETS.map((days) => (
                <ChoiceChip
                  key={days}
                  label={t('hr.ops.feed.windowOption', { days: String(days) })}
                  selected={windowDays === days}
                  onPress={() => setWindowDays(days)}
                />
              ))}
            </View>
          </View>

          {actionFeedQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.ops.loading')} />
              <Body tone="muted">{t('hr.ops.loading')}</Body>
            </View>
          ) : feedErrorReason && feedErrorReason !== 'kernel-step-up' ? (
            <Banner tone="danger">
              <Body tone="danger">{t(opsPulseFailureMessageKey(feedErrorReason))}</Body>
              <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
            </Banner>
          ) : feedData ? (
            <View style={{ gap: 10 }}>
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.ops.feed.brief.heading')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.ops.feed.asOfDate', {
                      date: formatDateShort(feedData.todayVn, locale),
                    })}
                  </Text>
                </View>

                {feedData.weeklyBrief.length === 0 ? (
                  <Body tone="muted">{t('hr.ops.feed.brief.empty')}</Body>
                ) : (
                  <View style={{ gap: 4 }}>
                    {feedData.weeklyBrief.map((bullet) => (
                      <Text
                        key={`${bullet.key}:${bullet.bucket}`}
                        style={[styles.body, { color: palette.text }]}
                      >
                        {`• ${formatActionFeedBriefBullet(bullet, locale, t)}`}
                      </Text>
                    ))}
                  </View>
                )}
              </View>

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                accessibilityRole="tablist"
                accessibilityLabel={t('hr.ops.feed.bucketFilterA11y')}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                {HR_ACTION_FEED_FILTER_BUCKETS.map((bucket) => (
                  <ChoiceChip
                    key={bucket}
                    accessibilityRole="tab"
                    label={t(actionFeedBucketFilterMessageKey(bucket), {
                      count: String(
                        countForActionFeedBucket(
                          mergedActionFeed?.bucketCounts ?? feedData.bucketCounts,
                          bucket,
                        ),
                      ),
                    })}
                    selected={bucketFilter === bucket}
                    onPress={() => setBucketFilter(bucket)}
                  />
                ))}
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const listEmpty =
    !isAccessDenied && !isReadOnly && feedData !== null && filteredFeedItems.length === 0 ? (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
        ]}
      >
        <Body tone="muted">
          {bucketFilter === 'total'
            ? t('hr.ops.feed.emptyAll')
            : t('hr.ops.feed.emptyBucket')}
        </Body>
        {bucketFilter !== 'total' ? (
          <SecondaryButton
            label={t('hr.ops.feed.buckets.total', {
              count: String(
                (mergedActionFeed?.bucketCounts ?? feedData.bucketCounts).total,
              ),
            })}
            onPress={() => setBucketFilter('total')}
          />
        ) : null}
      </View>
    ) : undefined;

  const listFooter =
    !isAccessDenied && !isReadOnly ? (
      <View style={{ gap: 12, marginTop: 18 }}>
        <HrKioskOfflineQueueSection
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          isActive={isActive}
          isReadOnly={isReadOnly}
          forceVisible={kioskOfflineFocused}
          initialHighSkewOnly={kioskOfflineHighSkew}
          refreshSignal={kioskOfflineRefreshSignal}
          onScopeRevoked={notifyScopeRevokedOnce}
          onDecided={handleKioskOfflineDecided}
        />

        {hasOpsBranchCoverage ? (
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            {(() => {
              const totals = branchSummaryData?.totals ?? null;
              const totalGaps = Math.max(
                totals?.understaffedCount ?? 0,
                branchGapsData?.totalGaps ?? 0,
              );
              const criticalGaps = Math.max(
                totals?.criticalUnderstaffedCount ?? 0,
                branchGapsData?.criticalCount ?? 0,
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
                  ? 'hr.ops.branchCoverage.status.critical'
                  : tone === 'warn'
                    ? 'hr.ops.branchCoverage.status.warn'
                    : 'hr.ops.branchCoverage.status.healthy';
              const dateFrom =
                branchSummaryData?.dateFrom ?? branchGapsData?.dateFrom ?? branchWindow.dateFrom;
              const dateTo =
                branchSummaryData?.dateTo ?? branchGapsData?.dateTo ?? branchWindow.dateTo;

              return (
                <>
                  <View style={styles.row}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <SectionHeading>{t('hr.ops.branchCoverage.title')}</SectionHeading>
                      <Body tone="muted">{t('hr.ops.branchCoverage.subtitle')}</Body>
                    </View>
                    <Badge tone={tone} label={t(statusKey)} />
                  </View>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.ops.branchCoverage.period', {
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
                          {t('hr.ops.branchCoverage.kpi.coverage')}
                        </Text>
                        <Text style={[styles.amount, { color: palette.text }]}>
                          {formatBranchCoveragePct(totals.coveragePercent, locale)}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.ops.branchCoverage.kpi.shiftsRatio', {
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
                          {t('hr.ops.branchCoverage.kpi.gaps')}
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
                          {t('hr.ops.branchCoverage.kpi.criticalGaps', {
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
                          {t('hr.ops.branchCoverage.kpi.otAlerts')}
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
                          {t('hr.ops.branchCoverage.kpi.otHours', {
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
                          {t('hr.ops.branchCoverage.kpi.floater')}
                        </Text>
                        <Text style={[styles.body, { color: palette.text, fontWeight: '700' }]}>
                          {t('hr.ops.branchCoverage.kpi.floaterDetail', {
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
                        {t('hr.ops.branchCoverage.lyAlert', {
                          gaps: String(totalGaps),
                          ot: String(otAlertCount),
                        })}
                      </Body>
                    </Banner>
                  ) : null}

                  {branchSummaryData && branchSummaryData.branches.length > 0 ? (
                    <View style={{ gap: 8 }}>
                      {branchSummaryData.branches.map((branch) => {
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
                              {t('hr.ops.branchCoverage.branchMeta', {
                                scheduled: String(branch.scheduledShifts),
                                target: String(branch.targetHeadcountTotal),
                                gaps: String(branch.understaffedCount),
                                critical: String(branch.criticalUnderstaffedCount),
                                ot: String(branch.otCapAlertCount),
                              })}
                            </Text>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('hr.ops.branchCoverage.branchFloater', {
                                borrowed: formatBranchDecimalHours(
                                  branch.floaterHoursBorrowed,
                                  locale,
                                ),
                                lent: formatBranchDecimalHours(branch.floaterHoursLent, locale),
                                otHours: formatBranchDecimalHours(branch.overtimeHours, locale),
                              })}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  ) : null}

                  {canRevealBranchCost && branchSummaryData && branchSummaryData.branches.length > 0 ? (
                    <View
                      style={[
                        styles.card,
                        {
                          borderColor: palette.primary,
                          backgroundColor: palette.background,
                          gap: 8,
                        },
                      ]}
                    >
                      <View style={styles.row}>
                        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                          {t('hr.ops.branchCoverage.cost.title', { currency })}
                        </Text>
                        <Badge
                          tone="info"
                          label={t('hr.ops.branchCoverage.cost.ownerOnlyBadge')}
                        />
                      </View>

                      {!isBranchCostUnlocked ? (
                        <View style={{ gap: 8 }}>
                          <Body tone="muted">
                            {t('hr.ops.branchCoverage.cost.lockedNotice', { currency })}
                          </Body>
                          {branchCostGateState.lastError ? (
                            <Banner tone="warn">
                              <Body tone="warning">
                                {branchCostGateState.lastError === 'no-device-lock'
                                  ? t('hr.ops.branchCoverage.cost.error.noDeviceLock')
                                  : branchCostGateState.lastError === 'biometric-cancelled'
                                    ? t('hr.ops.branchCoverage.cost.error.cancelled')
                                    : t('hr.ops.branchCoverage.cost.error.failed')}
                              </Body>
                            </Banner>
                          ) : null}
                          <PrimaryButton
                            label={
                              branchCostGateState.status === 'unlocking'
                                ? t('hr.ops.branchCoverage.cost.unlocking')
                                : t('hr.ops.branchCoverage.cost.unlockButton', { currency })
                            }
                            busy={branchCostGateState.status === 'unlocking'}
                            disabled={isReadOnly || branchCostGateState.status === 'unlocking'}
                            onPress={handleUnlockBranchCost}
                          />
                        </View>
                      ) : (
                        <View style={{ gap: 8 }}>
                          <View style={styles.actionsRow}>
                            <SecondaryButton
                              label={t('hr.ops.branchCoverage.cost.hideButton')}
                              onPress={handleHideBranchCost}
                            />
                          </View>

                          {opsBranchCostQuery.isPending ? (
                            <View style={{ paddingVertical: 8, alignItems: 'center', gap: 6 }}>
                              <ActivityIndicator
                                accessibilityLabel={t('hr.ops.branchCoverage.cost.loading')}
                              />
                              <Body tone="muted">
                                {t('hr.ops.branchCoverage.cost.loading')}
                              </Body>
                            </View>
                          ) : branchCostErrorReason ? (
                            <Banner tone={branchCostErrorReason === 'kernel-step-up' ? 'warn' : 'danger'}>
                              <Body
                                tone={branchCostErrorReason === 'kernel-step-up' ? 'warning' : 'danger'}
                              >
                                {t(opsPulseFailureMessageKey(branchCostErrorReason))}
                              </Body>
                            </Banner>
                          ) : !branchCostData ? (
                            <Body tone="muted">
                              {t('hr.ops.branchCoverage.cost.unavailable')}
                            </Body>
                          ) : (
                            <View style={{ gap: 6 }}>
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('hr.ops.branchCoverage.cost.totalLabel')}
                              </Text>
                              <Text style={[styles.amount, { color: palette.text }]}>
                                {formatBranchLaborVnd(
                                  branchCostData.totals.estimatedTotalLaborCostVnd,
                                  locale,
                                  currency,
                                )}
                              </Text>
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('hr.ops.branchCoverage.cost.breakdown', {
                                  normal: formatBranchLaborVnd(
                                    branchCostData.totals.estimatedNormalCostVnd,
                                    locale,
                                    currency,
                                  ),
                                  ot: formatBranchLaborVnd(
                                    branchCostData.totals.estimatedOvertimeCostVnd,
                                    locale,
                                    currency,
                                  ),
                                })}
                              </Text>

                              {branchCostData.totals.employeesMissingWageRateCount > 0 ? (
                                <Banner tone="warn">
                                  <Body tone="warning">
                                    {t('hr.ops.branchCoverage.cost.missingRateWarning', {
                                      missing: String(
                                        branchCostData.totals.employeesMissingWageRateCount,
                                      ),
                                      priced: String(
                                        branchCostData.totals.employeesWithWageRateCount,
                                      ),
                                    })}
                                  </Body>
                                </Banner>
                              ) : null}

                              {branchCostData.branches.map((branchCost) => (
                                <Text
                                  key={`cost:${branchCost.workLocationId}`}
                                  style={[styles.meta, { color: palette.text }]}
                                >
                                  {`• ${t('hr.ops.branchCoverage.cost.branchLine', {
                                    branch:
                                      formatShiftBranchBadge(branchCost) ??
                                      branchCost.workLocationName,
                                    total: formatBranchLaborVnd(
                                      branchCost.laborCost.estimatedTotalLaborCostVnd,
                                      locale,
                                      currency,
                                    ),
                                    normal: formatBranchLaborVnd(
                                      branchCost.laborCost.estimatedNormalCostVnd,
                                      locale,
                                      currency,
                                    ),
                                    ot: formatBranchLaborVnd(
                                      branchCost.laborCost.estimatedOvertimeCostVnd,
                                      locale,
                                      currency,
                                    ),
                                  })}`}
                                </Text>
                              ))}

                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('hr.ops.branchCoverage.cost.commentaryNote')}
                              </Text>
                            </View>
                          )}
                        </View>
                      )}
                    </View>
                  ) : null}
                </>
              );
            })()}
          </View>
        ) : null}

        <View style={[styles.divider, { backgroundColor: palette.border }]} />

        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <SectionHeading>{t('hr.ops.exec.title')}</SectionHeading>
            <Body tone="muted">{t('hr.ops.exec.subtitle')}</Body>
          </View>
          <Badge tone="info" label={t('hr.ops.exec.deterministicBadge')} />
        </View>

        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.ops.exec.windowLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {HR_EXECUTIVE_WINDOW_MONTHS.map((m) => (
              <ChoiceChip
                key={m}
                label={m === 6 ? t('hr.ops.exec.window6m') : t('hr.ops.exec.window12m')}
                selected={months === m}
                onPress={() => setMonths(m)}
              />
            ))}
          </View>
        </View>

        {executiveQuery.isPending ? (
          <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('hr.ops.exec.loading')} />
            <Body tone="muted">{t('hr.ops.exec.loading')}</Body>
          </View>
        ) : execErrorReason && execErrorReason !== 'kernel-step-up' ? (
          <Banner tone="danger">
            <Body tone="danger">{t(opsPulseFailureMessageKey(execErrorReason))}</Body>
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          </Banner>
        ) : execData ? (
          <View style={{ gap: 12 }}>
            <View style={styles.actionsRow}>
              <Badge tone="info" label={execData.legalEntityName} />
              <Badge
                tone="info"
                label={t('hr.ops.exec.asOfBadge', { month: execData.asOfMonth })}
              />
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.headcount')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {String(execData.kpis.activeHeadcount)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.headcountMeta', {
                  hires: String(execData.kpis.newHiresCount),
                  leavers: String(execData.kpis.leaversCount),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.turnover')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutivePct(execData.kpis.turnoverRatePct, locale)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.turnoverMeta', {
                  leavers: String(execData.kpis.leaversCount),
                  start: String(execData.kpis.startHeadcount),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                  {t('hr.ops.exec.kpi.payroll')}
                </Text>
                <Badge
                  tone={executiveRunStatusTone(execData.kpis.latestPayrollStatus)}
                  label={t(executiveRunStatusMessageKey(execData.kpis.latestPayrollStatus))}
                />
              </View>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutiveVnd(execData.kpis.payrollEmployerCostTotal, locale, currency)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {execData.kpis.latestPayrollMonth
                  ? t('hr.ops.exec.kpi.payrollMonth', { month: execData.kpis.latestPayrollMonth })
                  : t('hr.ops.exec.kpi.payrollNoRun')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.payrollGross', {
                  amount: formatExecutiveVnd(execData.kpis.payrollGrossTotal, locale, currency),
                })}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.payrollNet', {
                  amount: formatExecutiveVnd(execData.kpis.payrollNetTotal, locale, currency),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.leave')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutiveVnd(execData.kpis.leaveLiabilityAmount, locale, currency)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.leaveMeta', {
                  days: formatExecutiveDecimal(execData.kpis.remainingLeaveDaysTotal, locale),
                  employees: String(execData.kpis.leaveLiabilityEmployees),
                })}
              </Text>
            </View>

            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('hr.ops.exec.departments.title', { months: String(execData.windowMonths) })}
              </SectionHeading>
              {execData.departments.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface },
                  ]}
                >
                  <Body tone="muted">{t('hr.ops.exec.departments.empty')}</Body>
                </View>
              ) : (
                execData.departments.map((dept) => (
                  <DepartmentPulseCard
                    key={dept.departmentId ?? 'unassigned'}
                    dept={dept}
                    months={execData.windowMonths}
                    locale={locale}
                    currency={currency}
                  />
                ))
              )}
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.primary, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.ops.digest.title')}
                </Text>
                {visibleDigest ? (
                  <Badge
                    tone={executiveDigestAiReasonTone(visibleDigest.ai.reason)}
                    label={t(executiveDigestAiReasonMessageKey(visibleDigest.ai.reason))}
                  />
                ) : null}
              </View>

              <Badge tone="info" label={t('hr.ops.digest.privacyBadge')} />
              <Body tone="muted">{t('hr.ops.digest.humanNotice')}</Body>

              <PrimaryButton
                label={digestBusy ? t('hr.ops.digest.running') : t('hr.ops.digest.button')}
                busy={digestBusy}
                disabled={isReadOnly || digestBusy}
                onPress={() => void handleRequestDigest()}
              />

              {digestNeedsMfa ? (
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

              {digestError ? (
                <Banner tone="danger">
                  <Body tone="danger">{digestError}</Body>
                </Banner>
              ) : null}

              {visibleDigest ? (
                <View
                  accessibilityLiveRegion="polite"
                  style={{ gap: 8, paddingTop: 4 }}
                >
                  <View style={styles.actionsRow}>
                    {visibleDigest.ai.ok ? (
                      <Badge tone="warn" label={t('hr.ops.digest.taintedBadge')} />
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.ops.digest.asOfMeta', {
                        month: visibleDigest.asOfMonth,
                        months: String(visibleDigest.windowMonths),
                      })}
                    </Text>
                  </View>

                  {!visibleDigest.ai.ok ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.ops.digest.deterministicNotice')}
                    </Text>
                  ) : null}

                  <Body>{visibleDigest.summary}</Body>

                  {visibleDigest.highlights.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.ops.digest.highlightsTitle')}
                      </Text>
                      {visibleDigest.highlights.map((line, idx) => (
                        <Text
                          key={`${idx}:${line.slice(0, 24)}`}
                          style={[styles.body, { color: palette.text }]}
                        >
                          {`• ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    ) : undefined;

  return (
    <FlatList
      ref={listRef}
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      data={isAccessDenied || isReadOnly ? [] : filteredFeedItems}
      keyExtractor={feedKeyExtractor}
      renderItem={renderFeedItem}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        !isReadOnly ? (
          <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
        ) : undefined
      }
    />
  );
}
