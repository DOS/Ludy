// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR workspace shell: profile access check, unlinked/viewer/module-off/offline/MFA states,
// extensible sub-tab bar (S33-1..4), and Attendance view host (issue #9479).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import type { HrAttendanceSection, HrDeepLinkRoute } from '../../push/deep-link.ts';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadHrSelfProfile } from './attendance-actions.ts';
import {
  hrAttendanceCorrectionsScopeKey,
  hrTimesheetScopeKey,
  resolveHrDeepLinkTarget,
} from './attendance-ext-model.ts';
import {
  hrOpsBranchGapsScopeKey,
  hrOpsBranchSummaryScopeKey,
  hrTeamBranchGapsScopeKey,
  hrTeamBranchSummaryScopeKey,
  purgeOpsBranchCostQueries,
} from './branch-coverage-model.ts';
import {
  HR_BUDGET_FORECAST_QUERY_PREFIX,
  HR_HEADCOUNT_SLOTS_QUERY_PREFIX,
  hrBudgetForecastScopeKey,
  hrHeadcountSlotsScopeKey,
  purgeBudgetForecastQueries,
  purgeHeadcountSlotsQueries,
} from './budget-forecast-model.ts';
import {
  HR_COMMISSION_APPROVAL_QUERY_PREFIX,
  HR_SELF_COMMISSION_QUERY_PREFIX,
  hrCommissionApprovalScopeKey,
  hrSelfCommissionScopeKey,
  purgeCommissionApprovalQueries,
  purgeSelfCommissionQueries,
} from './commission-model.ts';
import { HrAttendanceView } from './HrAttendanceView.tsx';
import { HrLeaveOtView } from './HrLeaveOtView.tsx';
import { HrOpsCommandView } from './HrOpsCommandView.tsx';
import { HrPayslipsView } from './HrPayslipsView.tsx';
import { HrPeopleDocsView } from './HrPeopleDocsView.tsx';
import { HrSelfGrowthView } from './HrSelfGrowthView.tsx';
import { HrShiftsView } from './HrShiftsView.tsx';
import { HrTeamConsoleView } from './HrTeamConsoleView.tsx';
import { HrTripsAdvanceView } from './HrTripsAdvanceView.tsx';
import {
  clearChildHrQueries as clearJobPayChangeChildHrQueries,
  HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
  HR_JOB_PAY_CHANGE_QUERY_PREFIX,
  HR_LEAVE_CALENDAR_QUERY_PREFIX,
  HR_RECRUITING_PIPELINE_QUERY_PREFIX,
  purgeAttendanceWorkbenchQueries,
  purgeAttendanceWorkbenchQueriesForTrigger,
  purgeJobPayChangeQueries,
  purgeJobPayChangeQueriesForTrigger,
  purgeLeaveCalendarQueries,
  purgeLeaveCalendarQueriesForTrigger,
  purgeRecruitingPipelineQueries,
  purgeRecruitingPipelineQueriesForTrigger,
} from './hr-query-cache.ts';
import {
  hrKioskOfflinePunchScopeKey,
  hrSelfKioskPinStatusScopeKey,
} from './kiosk-model.ts';
import {
  canOpenHrOpsSubTab,
  hrOpsActionFeedScopeKey,
  hrOpsExecutiveScopeKey,
  hrOpsTodayAttendanceWatchesScopeKey,
  hrOpsTodayLeaveWatchesScopeKey,
  hrOpsTodayRecruitingWatchesScopeKey,
  hrOpsTodayWatchesScopeKey,
} from './ops-pulse-model.ts';
import {
  HR_ATTENDANCE_PAY_QUERY_PREFIX,
  HR_BRANCH_PAYROLL_COST_QUERY_PREFIX,
  HR_GLOBAL_PAYROLL_QUERY_PREFIX,
  HR_GUIDED_PAYROLL_QUERY_PREFIX,
  hrGlobalPayrollScopeKey,
  hrGuidedPayrollScopeKey,
  hrSelfAttendancePayScopeKey,
  purgeGlobalPayrollQueries,
  purgeGuidedPayrollQueries,
  purgePayrollCloseQueries,
} from './payroll-close-model.ts';
import {
  resolveHrCurrency,
  resolveHrLocalizationPack,
} from './currency.ts';
import { purgePayslipQueries } from './payslip-gate.ts';
import { canOpenPeopleDocsSubTab } from './people-docs-model.ts';
import { hrRecruitingScopeKey } from './recruiting-model.ts';
import { canOpenSelfGrowthSubTab } from './self-growth-model.ts';
import {
  HR_SELF_ONBOARDING_QUERY_PREFIX,
  hrSelfOnboardingScopeKey,
  purgeSelfOnboardingQueries,
} from './self-onboarding-model.ts';
import {
  HR_SELF_STAFF_EXPENSES_QUERY_PREFIX,
  HR_STAFF_EXPENSES_QUERY_PREFIX,
  hrSelfStaffExpensesScopeKey,
  hrStaffExpensesScopeKey,
  purgeSelfStaffExpenseQueries,
  purgeStaffExpenseApprovalQueries,
} from './staff-expense-model.ts';
import { purgeSalaryAdvanceQueries } from './trips-advance-model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  hrFailureMessageKey,
  hrOrgDetailQueryKey,
  hrOrgDetailScopeKey,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';
import { loadHrTeamManagerConsole } from './team-console-actions.ts';
import {
  canOpenTeamSubTab,
  isUnlinkedTeamManager,
  type HrTeamManagerConsoleResult,
  type TeamActionFailureReason,
} from './team-console-model.ts';

interface HrWorkspaceScreenProps {
  serverUrl: string;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
  initialHrRoute?: HrDeepLinkRoute | null;
  onInitialHrRouteConsumed?: () => void;
}

type HrSubTab =
  | 'attendance'
  | 'shifts'
  | 'requests'
  | 'trips-advance'
  | 'payslips'
  | 'people-docs'
  | 'self-growth'
  | 'team'
  | 'hr-ops';

const HR_SUB_TABS: ReadonlyArray<{ id: HrSubTab; labelKey: MessageKey }> = [
  { id: 'attendance', labelKey: 'hr.tabs.attendance' },
  { id: 'shifts', labelKey: 'hr.tabs.shifts' },
  { id: 'requests', labelKey: 'hr.tabs.requests' },
  { id: 'trips-advance', labelKey: 'hr.tabs.tripsAdvance' },
  { id: 'payslips', labelKey: 'hr.tabs.payslips' },
  { id: 'people-docs', labelKey: 'hr.tabs.peopleDocs' },
  { id: 'self-growth', labelKey: 'hr.tabs.selfGrowth' },
  { id: 'team', labelKey: 'hr.tabs.team' },
  { id: 'hr-ops', labelKey: 'hr.tabs.hrOps' },
];

export function HrWorkspaceScreen(props: HrWorkspaceScreenProps) {
  const {
    serverUrl,
    orgSlug,
    orgName,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    isActiveTab = true,
    isReadOnly = false,
    initialHrRoute = null,
    onInitialHrRouteConsumed,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [subTab, setSubTab] = useState<HrSubTab>('attendance');
  const [pendingAttendanceSection, setPendingAttendanceSection] =
    useState<HrAttendanceSection | null>(null);
  const [pendingTimesheetPeriodId, setPendingTimesheetPeriodId] = useState<string | null>(null);
  const [pendingEmployeeId, setPendingEmployeeId] = useState<string | null>(null);
  const [pendingFocusKioskOffline, setPendingFocusKioskOffline] = useState(false);
  const [pendingFocusKioskHighSkew, setPendingFocusKioskHighSkew] = useState(false);
  const [pendingFocusKioskPin, setPendingFocusKioskPin] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [childRevokedReason, setChildRevokedReason] = useState<
    'module-disabled' | 'auth' | 'not-linked' | 'forbidden' | null
  >(null);

  const handleAttendanceSectionConsumed = useCallback(() => {
    setPendingAttendanceSection(null);
    setPendingTimesheetPeriodId(null);
    setPendingFocusKioskPin(false);
  }, []);

  const handleEmployeeConsumed = useCallback(() => {
    setPendingEmployeeId(null);
  }, []);

  const mountedRef = useRef(true);
  const autoSwitchedUnlinkedRef = useRef<string | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    autoSwitchedUnlinkedRef.current = null;
    setSubTab('attendance');
    setPendingAttendanceSection(null);
    setPendingTimesheetPeriodId(null);
    setPendingEmployeeId(null);
    setPendingFocusKioskOffline(false);
    setPendingFocusKioskHighSkew(false);
    setPendingFocusKioskPin(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setChildRevokedReason(null);
    purgeSelfStaffExpenseQueries(qc);
    purgeStaffExpenseApprovalQueries(qc);
    purgeSelfCommissionQueries(qc);
    purgeCommissionApprovalQueries(qc);
    purgeBudgetForecastQueries(qc);
    purgeHeadcountSlotsQueries(qc);
    purgeGlobalPayrollQueries(qc);
    purgeGuidedPayrollQueries(qc);
    purgeSelfOnboardingQueries(qc);
    purgeJobPayChangeQueriesForTrigger(qc, 'org-switch');
    purgeLeaveCalendarQueriesForTrigger(qc, 'org-switch');
    purgeAttendanceWorkbenchQueriesForTrigger(qc, 'org-switch');
    purgeRecruitingPipelineQueriesForTrigger(qc, 'org-switch');
  }, [serverUrl, orgSlug, userId, qc]);

  useEffect(() => {
    if (!isActiveTab) {
      purgeSelfStaffExpenseQueries(qc);
      purgeStaffExpenseApprovalQueries(qc);
      purgeSelfCommissionQueries(qc);
      purgeCommissionApprovalQueries(qc);
      purgeBudgetForecastQueries(qc);
      purgeHeadcountSlotsQueries(qc);
      purgeGlobalPayrollQueries(qc);
      purgeGuidedPayrollQueries(qc);
      purgeSelfOnboardingQueries(qc);
      purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
      purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
      purgeRecruitingPipelineQueriesForTrigger(qc, 'tab-leave');
    }
  }, [isActiveTab, qc]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        purgeSelfStaffExpenseQueries(qc);
        purgeStaffExpenseApprovalQueries(qc);
        purgeSelfCommissionQueries(qc);
        purgeCommissionApprovalQueries(qc);
        purgeBudgetForecastQueries(qc);
        purgeHeadcountSlotsQueries(qc);
        purgeGlobalPayrollQueries(qc);
        purgeGuidedPayrollQueries(qc);
        purgeSelfOnboardingQueries(qc);
        purgeJobPayChangeQueriesForTrigger(qc, 'app-background');
        purgeLeaveCalendarQueriesForTrigger(qc, 'app-background');
        purgeAttendanceWorkbenchQueriesForTrigger(qc, 'app-background');
        purgeRecruitingPipelineQueriesForTrigger(qc, 'app-background');
      }
    });
    return () => subscription.remove();
  }, [qc]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const active =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (!userId || bound === null || bound === userId);
      if (!active) {
        purgeSelfStaffExpenseQueries(qc);
        purgeStaffExpenseApprovalQueries(qc);
        purgeSelfCommissionQueries(qc);
        purgeCommissionApprovalQueries(qc);
        purgeBudgetForecastQueries(qc);
        purgeHeadcountSlotsQueries(qc);
        purgeGlobalPayrollQueries(qc);
        purgeGuidedPayrollQueries(qc);
        purgeSelfOnboardingQueries(qc);
        if (cur.status === 'locked') {
          purgeJobPayChangeQueriesForTrigger(qc, 'lock');
          purgeLeaveCalendarQueriesForTrigger(qc, 'lock');
          purgeAttendanceWorkbenchQueriesForTrigger(qc, 'lock');
          purgeRecruitingPipelineQueriesForTrigger(qc, 'lock');
        } else {
          purgeJobPayChangeQueriesForTrigger(qc, 'session-inactive');
          purgeLeaveCalendarQueriesForTrigger(qc, 'session-inactive');
          purgeAttendanceWorkbenchQueriesForTrigger(qc, 'session-inactive');
          purgeRecruitingPipelineQueriesForTrigger(qc, 'session-inactive');
        }
      }
    });
  }, [serverUrl, orgSlug, userId, qc]);

  const isViewer = !canAccessHrSelfService(role);

  const profileQueryKey = useMemo(
    () => ['hr', 'profile', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  function clearChildHrQueries(includeTeam = true) {
    qc.removeQueries({ queryKey: ['hr', 'attendance', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: hrSelfKioskPinStatusScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrAttendanceCorrectionsScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrTimesheetScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: ['hr', 'shifts', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'shift-open-slots', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'requests', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'trips', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'trip-expenses', serverUrl, orgSlug] });
    purgeSelfStaffExpenseQueries(qc);
    qc.removeQueries({ queryKey: HR_SELF_STAFF_EXPENSES_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrSelfStaffExpensesScopeKey(serverUrl, orgSlug) });
    purgeSelfCommissionQueries(qc);
    qc.removeQueries({ queryKey: HR_SELF_COMMISSION_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrSelfCommissionScopeKey(serverUrl, orgSlug) });
    purgeSalaryAdvanceQueries(qc);
    purgePayrollCloseQueries(qc);
    purgeGlobalPayrollQueries(qc);
    purgeGuidedPayrollQueries(qc);
    qc.removeQueries({ queryKey: HR_GLOBAL_PAYROLL_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrGlobalPayrollScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: HR_GUIDED_PAYROLL_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrGuidedPayrollScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: HR_BRANCH_PAYROLL_COST_QUERY_PREFIX });
    qc.removeQueries({ queryKey: HR_ATTENDANCE_PAY_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrSelfAttendancePayScopeKey(serverUrl, orgSlug) });
    purgeOpsBranchCostQueries(qc);
    purgeBudgetForecastQueries(qc);
    qc.removeQueries({ queryKey: HR_BUDGET_FORECAST_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrBudgetForecastScopeKey(serverUrl, orgSlug) });
    purgeHeadcountSlotsQueries(qc);
    qc.removeQueries({ queryKey: HR_HEADCOUNT_SLOTS_QUERY_PREFIX });
    qc.removeQueries({ queryKey: hrHeadcountSlotsScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: ['hr', 'policies', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'assets', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-profile-changes', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-letters', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-dependents', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-pit-auth', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-certificates', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-emp-docs', serverUrl, orgSlug] });
    qc.removeQueries({ queryKey: ['hr', 'self-kudos', serverUrl, orgSlug] });
    purgePayslipQueries(qc);
    if (includeTeam) {
      qc.removeQueries({ queryKey: ['hr', 'directory', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'absences', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'self-pulse', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'okr', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'appraisal', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'team', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'team-probe', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: ['hr', 'team-ai-status', serverUrl, orgSlug] });
      qc.removeQueries({ queryKey: hrTeamBranchSummaryScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrTeamBranchGapsScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayRecruitingWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrKioskOfflinePunchScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsBranchSummaryScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsBranchGapsScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
      purgeStaffExpenseApprovalQueries(qc);
      qc.removeQueries({ queryKey: HR_STAFF_EXPENSES_QUERY_PREFIX });
      qc.removeQueries({ queryKey: hrStaffExpensesScopeKey(serverUrl, orgSlug) });
      purgeCommissionApprovalQueries(qc);
      qc.removeQueries({ queryKey: HR_COMMISSION_APPROVAL_QUERY_PREFIX });
      qc.removeQueries({ queryKey: hrCommissionApprovalScopeKey(serverUrl, orgSlug) });
      purgeSelfOnboardingQueries(qc);
      qc.removeQueries({ queryKey: HR_SELF_ONBOARDING_QUERY_PREFIX });
      qc.removeQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
      purgeJobPayChangeQueries(qc);
      qc.removeQueries({ queryKey: HR_JOB_PAY_CHANGE_QUERY_PREFIX });
      purgeLeaveCalendarQueries(qc);
      qc.removeQueries({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
      purgeAttendanceWorkbenchQueries(qc);
      qc.removeQueries({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
      purgeRecruitingPipelineQueries(qc);
      qc.removeQueries({ queryKey: HR_RECRUITING_PIPELINE_QUERY_PREFIX });
      clearJobPayChangeChildHrQueries(qc, serverUrl, orgSlug);
      qc.removeQueries({ queryKey: hrOrgDetailScopeKey(serverUrl, orgSlug) });
    }
  }

  function handleChildScopeRevoked(reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') {
    clearChildHrQueries(reason !== 'not-linked');
    if (reason === 'not-linked') {
      const callScope = scopeRef.current;
      setChildRevokedReason('not-linked');
      void profileQuery.refetch().then((res) => {
        if (
          mountedRef.current &&
          scopeRef.current === callScope &&
          res.status === 'success' &&
          res.data?.linked === true
        ) {
          setChildRevokedReason((cur) => (cur === 'not-linked' ? null : cur));
        }
      });
      return;
    }
    setChildRevokedReason(reason);
  }

  const profileQuery = useQuery<HrSelfProfile, Error & { reason?: HrActionFailureReason }>({
    queryKey: profileQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfProfile({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });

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
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          clearChildHrQueries(outcome.reason !== 'not-linked');
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && !isViewer,
    retry: false,
    staleTime: 30_000,
  });

  const orgDetailQueryKey = useMemo(
    () => hrOrgDetailQueryKey(serverUrl, orgSlug, userId),
    [serverUrl, orgSlug, userId],
  );

  const orgDetailQuery = useQuery<
    Awaited<ReturnType<ReturnType<typeof clientFor>['org']['get']>>,
    Error & { reason?: HrActionFailureReason }
  >({
    queryKey: orgDetailQueryKey,
    queryFn: async ({ signal }) => {
      try {
        const value = await client.org.get();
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
        return value;
      } catch (err) {
        if (err instanceof Error && err.message === 'stale-session') {
          throw err;
        }
        const classified = classifyHrActionError(err);
        if (classified.reason === 'auth') {
          void session.reportKernelError(err);
        }
        throw Object.assign(new Error(classified.message ?? classified.reason), {
          reason: classified.reason,
        });
      }
    },
    enabled: !isReadOnly && isActiveTab && !isViewer && Boolean(orgSlug),
    retry: false,
    staleTime: 60_000,
  });

  const isOrgDetailPending = !isViewer && !isReadOnly && Boolean(orgSlug) && orgDetailQuery.isPending;
  const isStaleOrgDetailError =
    orgDetailQuery.isError && orgDetailQuery.error.message === 'stale-session';
  const orgDetailErrorReason =
    orgDetailQuery.isError && !isStaleOrgDetailError
      ? (orgDetailQuery.error.reason ?? 'refused')
      : null;

  // Only resolve currency/pack after org.get succeeds (defaulting to VND/vn only when a
  // successful response omits them); money views stay in loading/error state until then.
  const baseCurrency = resolveHrCurrency(orgDetailQuery.data?.baseCurrency);
  const localizationPack = resolveHrLocalizationPack(orgDetailQuery.data?.localizationPack);

  const isStaleProfileError = profileQuery.isError && profileQuery.error.message === 'stale-session';
  const profileErrorReason =
    profileQuery.isError && !isStaleProfileError ? (profileQuery.error.reason ?? 'refused') : null;
  const profile = profileQuery.data ?? null;

  const teamProbeQuery = useQuery<
    HrTeamManagerConsoleResult | null,
    Error & { reason?: TeamActionFailureReason }
  >({
    queryKey: ['hr', 'team-probe', serverUrl, orgSlug, userId ?? ''] as const,
    queryFn: async ({ signal }) => {
      const outcome = await loadHrTeamManagerConsole({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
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
        if (outcome.reason === 'forbidden') {
          return null;
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      if (outcome.value.managesTeam) {
        qc.setQueryData(['hr', 'team', serverUrl, orgSlug, userId ?? '', ''], outcome.value);
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActiveTab &&
      !isViewer &&
      profile !== null &&
      !profile.linked &&
      profile.managesDepartmentCount === 0 &&
      (childRevokedReason === null || childRevokedReason === 'not-linked') &&
      profileErrorReason === null,
    retry: false,
    staleTime: 15_000,
  });

  const shouldUseTeamProbe =
    profile !== null &&
    !profile.linked &&
    profile.managesDepartmentCount === 0 &&
    profileErrorReason === null;
  const isStaleTeamProbeError =
    teamProbeQuery.isError && teamProbeQuery.error.message === 'stale-session';
  const teamProbeErrorReason =
    shouldUseTeamProbe && teamProbeQuery.isError && !isStaleTeamProbeError
      ? ((teamProbeQuery.error.reason ?? 'refused') as HrActionFailureReason)
      : null;

  const isTeamProbePending = shouldUseTeamProbe && teamProbeQuery.isPending;
  const managesTeamFromProbe = shouldUseTeamProbe && teamProbeQuery.data?.managesTeam === true;
  const unlinkedManager = isUnlinkedTeamManager(profile, managesTeamFromProbe);
  const canOpenTeam = canOpenTeamSubTab({
    role,
    profile,
    managesTeam: managesTeamFromProbe,
  });
  const canOpenAttendance = Boolean(profile?.linked && childRevokedReason !== 'not-linked');
  const canOpenHrOps = canOpenHrOpsSubTab(role);
  const canOpenPeopleDocs = canOpenPeopleDocsSubTab({
    role,
    profile,
    canOpenAttendance,
    canOpenTeam,
  });
  const canOpenSelfGrowth = canOpenSelfGrowthSubTab(role);

  useEffect(() => {
    if (profile === null || profileErrorReason !== null) return;
    if (
      !isViewer &&
      !isReadOnly &&
      unlinkedManager &&
      canOpenTeam &&
      autoSwitchedUnlinkedRef.current !== currentScope
    ) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab('team');
      return;
    }
    if (
      !isViewer &&
      !isReadOnly &&
      !profileQuery.isPending &&
      !isTeamProbePending &&
      !canOpenAttendance &&
      !canOpenTeam &&
      canOpenHrOps &&
      autoSwitchedUnlinkedRef.current !== currentScope
    ) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab('hr-ops');
      return;
    }
    if (
      !isViewer &&
      !isReadOnly &&
      !profileQuery.isPending &&
      !isTeamProbePending &&
      !canOpenAttendance &&
      !canOpenTeam &&
      !canOpenHrOps &&
      canOpenPeopleDocs &&
      autoSwitchedUnlinkedRef.current !== currentScope
    ) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab('people-docs');
      return;
    }
    if (
      !isViewer &&
      !isReadOnly &&
      !isTeamProbePending &&
      !canOpenAttendance &&
      !canOpenTeam &&
      !canOpenHrOps &&
      !canOpenPeopleDocs &&
      canOpenSelfGrowth &&
      autoSwitchedUnlinkedRef.current !== currentScope
    ) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab('self-growth');
    }
  }, [
    profile,
    profileErrorReason,
    profileQuery.isPending,
    isViewer,
    isReadOnly,
    isTeamProbePending,
    unlinkedManager,
    canOpenAttendance,
    canOpenTeam,
    canOpenHrOps,
    canOpenPeopleDocs,
    canOpenSelfGrowth,
    currentScope,
  ]);

  useEffect(() => {
    if (!canOpenHrOps) {
      qc.removeQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayLeaveWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayAttendanceWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsTodayRecruitingWatchesScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsBranchSummaryScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrOpsBranchGapsScopeKey(serverUrl, orgSlug) });
      qc.removeQueries({ queryKey: hrRecruitingScopeKey(serverUrl, orgSlug) });
      purgePayrollCloseQueries(qc);
      purgeGlobalPayrollQueries(qc);
      purgeGuidedPayrollQueries(qc);
      purgeOpsBranchCostQueries(qc);
      purgeBudgetForecastQueries(qc);
      purgeSelfOnboardingQueries(qc);
      purgeJobPayChangeQueriesForTrigger(qc, 'session-inactive');
      purgeRecruitingPipelineQueriesForTrigger(qc, 'session-inactive');
    }
    if (!canOpenHrOps && !canOpenTeam) {
      qc.removeQueries({ queryKey: hrKioskOfflinePunchScopeKey(serverUrl, orgSlug) });
      purgeStaffExpenseApprovalQueries(qc);
      purgeCommissionApprovalQueries(qc);
      purgeHeadcountSlotsQueries(qc);
      purgeAttendanceWorkbenchQueriesForTrigger(qc, 'session-inactive');
    }
    if (subTab === 'hr-ops' && !canOpenHrOps) {
      if (canOpenAttendance) {
        setSubTab('attendance');
      } else if (canOpenTeam) {
        setSubTab('team');
      } else if (canOpenPeopleDocs) {
        setSubTab('people-docs');
      } else if (canOpenSelfGrowth) {
        setSubTab('self-growth');
      }
    }
  }, [
    qc,
    serverUrl,
    orgSlug,
    subTab,
    canOpenHrOps,
    canOpenAttendance,
    canOpenTeam,
    canOpenPeopleDocs,
    canOpenSelfGrowth,
  ]);

  const handleNavigateFromOps = useCallback(
    (tab: 'team') => {
      if (tab === 'team' && canOpenTeam) {
        setSubTab('team');
      }
    },
    [canOpenTeam],
  );

  const waitingForDeepLinkCapabilities =
    profileQuery.isPending || (shouldUseTeamProbe && teamProbeQuery.isPending);

  useEffect(() => {
    if (!initialHrRoute) return;
    const activeOrgSlug = orgSlug.trim().toLowerCase();
    if (!activeOrgSlug || initialHrRoute.orgSlug.trim().toLowerCase() !== activeOrgSlug) {
      onInitialHrRouteConsumed?.();
      return;
    }
    if (isViewer) {
      onInitialHrRouteConsumed?.();
      return;
    }
    if (isReadOnly || waitingForDeepLinkCapabilities) return;
    if (profile === null) {
      if (profileQuery.isError) {
        onInitialHrRouteConsumed?.();
      }
      return;
    }

    const deepLinkEmployeeId = initialHrRoute.employeeId?.trim() ?? '';
    if (deepLinkEmployeeId && canOpenPeopleDocs) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab('people-docs');
      setPendingEmployeeId(deepLinkEmployeeId);
      setPendingAttendanceSection(null);
      setPendingTimesheetPeriodId(null);
      onInitialHrRouteConsumed?.();
      return;
    }

    const target = resolveHrDeepLinkTarget({
      route: initialHrRoute,
      activeOrgSlug: orgSlug,
      canOpenAttendance,
      canOpenTeam,
    });
    if (target) {
      autoSwitchedUnlinkedRef.current = currentScope;
      setSubTab(target.tab);
      setPendingAttendanceSection(target.attendanceSection);
      setPendingTimesheetPeriodId(target.timesheetPeriodId);
      setPendingFocusKioskOffline(Boolean(target.focusKioskOffline));
      setPendingFocusKioskHighSkew(Boolean(target.focusKioskHighSkew));
      setPendingFocusKioskPin(Boolean(target.focusKioskPin));
      setPendingEmployeeId(null);
    }
    onInitialHrRouteConsumed?.();
  }, [
    initialHrRoute,
    orgSlug,
    isViewer,
    isReadOnly,
    waitingForDeepLinkCapabilities,
    profile,
    profileQuery.isError,
    canOpenAttendance,
    canOpenTeam,
    canOpenPeopleDocs,
    currentScope,
    onInitialHrRouteConsumed,
  ]);

  async function handleVerifyMfa() {
    if (isReadOnly || verifyingMfa) return;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== currentScope) return;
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
      setChildRevokedReason(null);
      await qc.invalidateQueries({ queryKey: ['hr'] });
      await Promise.all([profileQuery.refetch(), orgDetailQuery.refetch()]);
      if (!profile?.linked && profile?.managesDepartmentCount === 0) {
        void teamProbeQuery.refetch();
      }
    } finally {
      if (mountedRef.current) setVerifyingMfa(false);
    }
  }

  function handleRetryProfile() {
    if (isReadOnly) return;
    setChildRevokedReason(null);
    setMfaFeedback(null);
    void profileQuery.refetch();
    void orgDetailQuery.refetch();
    if (profile && !profile.linked && profile.managesDepartmentCount === 0) {
      void teamProbeQuery.refetch();
    }
  }

  const effectiveBlockedReason =
    childRevokedReason ?? profileErrorReason ?? teamProbeErrorReason ?? orgDetailErrorReason;
  const fatalBlockedReason =
    effectiveBlockedReason !== null && effectiveBlockedReason !== 'not-linked'
      ? effectiveBlockedReason
      : null;

  const baseHeader = (
    <View style={{ gap: 10 }}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Title>{t('hr.title')}</Title>
          <Body tone="muted">{t('hr.subtitle')}</Body>
        </View>
        {canSwitchOrg && !isReadOnly ? (
          <LinkButton label={t('approvals.orgSwitch')} onPress={onSwitchOrg} />
        ) : null}
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('home.org', { org: orgName })}
      </Text>
    </View>
  );

  if (
    !isViewer &&
    !isReadOnly &&
    fatalBlockedReason === null &&
    profile !== null &&
    !isOrgDetailPending &&
    (!orgSlug || orgDetailQuery.isSuccess) &&
    !isTeamProbePending &&
    ((canOpenAttendance || canOpenTeam || canOpenPeopleDocs || canOpenHrOps) || canOpenSelfGrowth)
  ) {
    const profileDetails = [profile.jobTitle, profile.departmentName, profile.legalEntityName]
      .filter((part): part is string => Boolean(part && part.trim().length > 0))
      .join(' · ');

    const workspaceHeader = (
      <View style={{ gap: 12 }}>
        {baseHeader}

        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
          ]}
        >
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
              {profile.displayName ?? orgName}
            </Text>
            {profile.status === 'ended' ? (
              <Badge tone="warn" label={t('hr.profile.statusEnded')} />
            ) : !profile.linked ? (
              <Badge tone="info" label={t('hr.unlinked.title')} />
            ) : null}
          </View>
          {profileDetails.length > 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>{profileDetails}</Text>
          ) : null}
          {!profile.linked && profile.managesDepartmentCount > 0 ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.unlinked.managerHint', { count: String(profile.managesDepartmentCount) })}
            </Text>
          ) : null}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="tablist"
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          {HR_SUB_TABS.filter((tabItem) =>
            tabItem.id === 'hr-ops'
              ? canOpenHrOps
              : tabItem.id === 'team'
                ? canOpenTeam
                : tabItem.id === 'people-docs'
                  ? canOpenPeopleDocs
                  : tabItem.id === 'self-growth'
                    ? canOpenSelfGrowth
                    : canOpenAttendance,
          ).map((tabItem) => (
            <ChoiceChip
              key={tabItem.id}
              accessibilityRole="tab"
              label={t(tabItem.labelKey)}
              selected={subTab === tabItem.id}
              onPress={() => {
                if (subTab === 'trips-advance' && tabItem.id !== 'trips-advance') {
                  purgeSelfStaffExpenseQueries(qc);
                }
                if (subTab === 'self-growth' && tabItem.id !== 'self-growth') {
                  purgeSelfCommissionQueries(qc);
                }
                if (subTab === 'hr-ops' && tabItem.id !== 'hr-ops') {
                  purgePayrollCloseQueries(qc);
                  purgeGlobalPayrollQueries(qc);
                  purgeGuidedPayrollQueries(qc);
                  purgeOpsBranchCostQueries(qc);
                  purgeBudgetForecastQueries(qc);
                  purgeSelfOnboardingQueries(qc);
                  purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
                  purgeRecruitingPipelineQueriesForTrigger(qc, 'tab-leave');
                }
                if (subTab === 'team' && tabItem.id !== 'team') {
                  purgeHeadcountSlotsQueries(qc);
                }
                if (
                  (subTab === 'requests' || subTab === 'people-docs' || subTab === 'team') &&
                  tabItem.id !== subTab
                ) {
                  purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
                }
                if (
                  (subTab === 'hr-ops' || subTab === 'team') &&
                  tabItem.id !== subTab
                ) {
                  purgeAttendanceWorkbenchQueriesForTrigger(qc, 'tab-leave');
                }
                if (
                  (subTab === 'hr-ops' || subTab === 'team') &&
                  tabItem.id !== 'hr-ops' &&
                  tabItem.id !== 'team'
                ) {
                  purgeStaffExpenseApprovalQueries(qc);
                  purgeCommissionApprovalQueries(qc);
                }
                if (tabItem.id !== 'people-docs') {
                  setPendingEmployeeId(null);
                }
                if (tabItem.id !== 'team') {
                  setPendingFocusKioskOffline(false);
                  setPendingFocusKioskHighSkew(false);
                }
                if (tabItem.id !== 'attendance') {
                  setPendingFocusKioskPin(false);
                }
                setSubTab(tabItem.id);
              }}
            />
          ))}
        </ScrollView>
      </View>
    );

    if (subTab === 'payslips' && canOpenAttendance) {
      return (
        <HrPayslipsView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          isActive={isActiveTab && subTab === 'payslips'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'people-docs' && canOpenPeopleDocs) {
      return (
        <HrPeopleDocsView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          localizationPack={localizationPack}
          employeeLinked={Boolean(profile.linked && childRevokedReason !== 'not-linked')}
          employeeStatus={profile.status}
          managesDepartmentCount={profile.managesDepartmentCount}
          selfHireDate={profile.hireDate}
          selfEndedOn={profile.endedOn}
          selfJobTitle={profile.jobTitle}
          selfDepartmentName={profile.departmentName}
          selfDepartmentManagerName={profile.departmentManagerName}
          selfLegalEntityName={profile.legalEntityName}
          initialEmployeeId={pendingEmployeeId}
          onInitialEmployeeConsumed={handleEmployeeConsumed}
          isActiveTab={isActiveTab && subTab === 'people-docs'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'self-growth' && canOpenSelfGrowth) {
      return (
        <HrSelfGrowthView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          employeeLinked={Boolean(profile.linked && childRevokedReason !== 'not-linked')}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'self-growth'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'hr-ops' && canOpenHrOps) {
      return (
        <HrOpsCommandView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          selfEmployeeId={profile.employeeId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          canOpenTeam={canOpenTeam}
          isActiveTab={isActiveTab && subTab === 'hr-ops'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onNavigateHrTab={handleNavigateFromOps}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'team' && canOpenTeam) {
      return (
        <HrTeamConsoleView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          selfEmployeeId={profile.employeeId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          isUnlinkedManager={unlinkedManager}
          initialFocusKioskOffline={pendingFocusKioskOffline}
          initialFocusKioskHighSkew={pendingFocusKioskHighSkew}
          isActiveTab={isActiveTab && subTab === 'team'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'attendance' && canOpenAttendance) {
      return (
        <HrAttendanceView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          employeeLinked={canOpenAttendance}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'attendance'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          initialSection={pendingAttendanceSection}
          initialTimesheetPeriodId={pendingTimesheetPeriodId}
          initialFocusKioskPin={pendingFocusKioskPin}
          onInitialSectionConsumed={handleAttendanceSectionConsumed}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'shifts' && canOpenAttendance) {
      return (
        <HrShiftsView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'shifts'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'requests' && canOpenAttendance) {
      return (
        <HrLeaveOtView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'requests'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    if (subTab === 'trips-advance' && canOpenAttendance) {
      return (
        <HrTripsAdvanceView
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          baseCurrency={baseCurrency}
          localizationPack={localizationPack}
          employeeStatus={profile.status}
          isActiveTab={isActiveTab && subTab === 'trips-advance'}
          isReadOnly={isReadOnly}
          headerContent={workspaceHeader}
          onScopeRevoked={handleChildScopeRevoked}
        />
      );
    }

    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {workspaceHeader}
        <Banner tone="info">
          <Text style={[styles.cardTitle, { color: palette.text }]}>{t('hr.unlinked.title')}</Text>
          <Body>{t('hr.unlinked.body')}</Body>
          {canOpenTeam ? (
            <PrimaryButton label={t('hr.team.unlinkedOpenTeamBtn')} onPress={() => setSubTab('team')} />
          ) : canOpenHrOps ? (
            <PrimaryButton label={t('hr.ops.openOpsBtn')} onPress={() => setSubTab('hr-ops')} />
          ) : canOpenPeopleDocs ? (
            <PrimaryButton
              label={t('hr.peopleDocs.openBtn')}
              onPress={() => setSubTab('people-docs')}
            />
          ) : canOpenSelfGrowth ? (
            <PrimaryButton
              label={t('hr.selfGrowth.unlinkedOpenGrowthBtn')}
              onPress={() => setSubTab('self-growth')}
            />
          ) : null}
        </Banner>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        !isViewer && !isReadOnly ? (
          <RefreshControl
            refreshing={profileQuery.isFetching && !profileQuery.isPending}
            onRefresh={handleRetryProfile}
          />
        ) : undefined
      }
    >
      {baseHeader}

      {isViewer ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.viewer')}</Body>
        </Banner>
      ) : isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : profileQuery.isPending ||
        isOrgDetailPending ||
        (profile !== null &&
          !profile.linked &&
          profile.managesDepartmentCount === 0 &&
          teamProbeQuery.isPending) ? (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('hr.loading')} />
          <Body tone="muted">{t('hr.loading')}</Body>
        </View>
      ) : effectiveBlockedReason === 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : effectiveBlockedReason !== null && effectiveBlockedReason !== 'not-linked' ? (
        <Banner
          tone={
            effectiveBlockedReason === 'module-disabled'
              ? 'info'
              : effectiveBlockedReason === 'offline' || effectiveBlockedReason === 'forbidden'
                ? 'warn'
                : 'danger'
          }
        >
          <Body
            tone={
              effectiveBlockedReason === 'module-disabled'
                ? 'normal'
                : effectiveBlockedReason === 'offline' || effectiveBlockedReason === 'forbidden'
                  ? 'warning'
                  : 'danger'
            }
          >
            {t(hrFailureMessageKey(effectiveBlockedReason))}
          </Body>
          {effectiveBlockedReason !== 'auth' && effectiveBlockedReason !== 'forbidden' ? (
            <SecondaryButton label={t('home.retry')} onPress={handleRetryProfile} />
          ) : null}
        </Banner>
      ) : (profile && !profile.linked) || effectiveBlockedReason === 'not-linked' ? (
        <Banner tone="info">
          <Text style={[styles.cardTitle, { color: palette.text }]}>{t('hr.unlinked.title')}</Text>
          <Body>{t('hr.unlinked.body')}</Body>
          {profile && profile.managesDepartmentCount > 0 ? (
            <Body tone="muted">
              {t('hr.unlinked.managerHint', { count: String(profile.managesDepartmentCount) })}
            </Body>
          ) : null}
          <SecondaryButton label={t('home.retry')} onPress={handleRetryProfile} />
        </Banner>
      ) : null}
    </ScrollView>
  );
}
