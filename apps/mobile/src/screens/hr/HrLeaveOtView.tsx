// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HR Leave & Overtime self-service screen: annual leave/comp-off balances, upcoming holidays,
// single-month leave submit/list/cancel (scope: 'mine'), BHXH fields, and OT live preview + 200h/300h caps (issue #9480).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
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
  CheckboxRow,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import {
  HR_LEAVE_CALENDAR_GC_TIME_MS,
  hrSelfLeavePreviewQueryKey,
  purgeLeaveCalendarQueriesForTrigger,
} from './hr-query-cache.ts';
import { loadHrSelfLeavePreview } from './leave-calendar-actions.ts';
import {
  applyQuickLeavePreset,
  buildSelfLeavePreviewInput,
  coverageRiskBadgeTone,
  coverageRiskLabelKey,
  HR_LEAVE_QUICK_PRESETS,
  leaveCalendarFailureMessageKey,
  leaveKindLabelKeyForPack,
  payrollImpactNoteMessageKey,
  quickLeavePresetMessageKey,
  shouldShowVnBhxhFields,
  type HrLeaveQuickPreset,
  type HrSelfLeavePreviewResult,
  type LeaveCalendarFailureReason,
} from './leave-calendar-model.ts';
import {
  cancelHrSelfLeaveRequest,
  cancelHrSelfOvertime,
  loadHrSelfCompOffBalance,
  loadHrSelfHolidays,
  loadHrSelfLeaveBalance,
  loadHrSelfLeaveRequests,
  loadHrSelfOvertimeList,
  loadHrSelfOvertimePreview,
  submitHrSelfLeaveRequest,
  submitHrSelfOvertime,
  type HrLeaveOtActionOutcome,
} from './leave-ot-actions.ts';
import {
  buildLeaveSubmitInput,
  buildOvertimeSubmitInput,
  canCreditOvertimeToCompOff,
  countEffectiveWorkdaysFromHolidays,
  evaluateAnnualOvertimeCapStatus,
  filterUpcomingHolidays,
  formatHoursDecimal,
  formatLeaveDaysLabel,
  hasInsufficientCompOffBalance,
  HR_BHXH_CERT_MAX,
  HR_LEAVE_NOTE_MAX,
  HR_LEAVE_REQUEST_KINDS,
  HR_OVERTIME_DAY_TYPES,
  HR_OVERTIME_MULTIPLIER_PERCENT,
  HR_OVERTIME_NOTE_MAX,
  hrRequestsQueryKey,
  hrRequestsScopeKey,
  isBhxhLeaveKind,
  isCancellableRequestStatus,
  isOvertimePreviewSyncPending,
  isValidCalendarDate,
  leaveOtFailureMessageKey,
  normalizeDecimalTextInput,
  overtimeDayTypeMessageKey,
  parseOvertimeHoursCenti,
  requestStatusBadgeTone,
  requestStatusMessageKey,
  resetOvertimeDateChangeState,
  stepYear,
  type HrLeaveRequestKind,
  type HrLeaveRequestView,
  type HrOvertimeDayType,
  type HrOvertimeRequestView,
  type HrSelfCompOffBalanceResult,
  type HrSelfHolidayListResult,
  type HrSelfLeaveBalanceResult,
  type HrSelfLeaveSubmitResult,
  type HrSelfOvertimeListResult,
  type HrSelfOvertimePreviewResult,
  type HrSelfOvertimeSubmitResult,
  type LeaveOtFailureReason,
} from './leave-ot-model.ts';
import { stepYearMonth, vietnamCurrentMonth, vietnamTodayDate, type HrSelfProfile } from './model.ts';

interface HrLeaveOtViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  employeeStatus: HrSelfProfile['status'] | null;
  isActiveTab: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth' | 'not-linked' | 'forbidden') => void;
}

type RequestsSectionMode = 'leave' | 'overtime';

const QUICK_LEAVE_DAYS = ['0.5', '1', '2'] as const;
const QUICK_OT_HOURS = ['1', '1.5', '2', '3', '4'] as const;

export function HrLeaveOtView(props: HrLeaveOtViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    employeeStatus,
    isActiveTab,
    isReadOnly,
    headerContent,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const orgCurrency = resolveHrCurrency(baseCurrency);

  const initialToday = vietnamTodayDate();
  const [section, setSection] = useState<RequestsSectionMode>('leave');
  const [year, setYear] = useState(() => initialToday.slice(0, 4));
  const [showAllHolidays, setShowAllHolidays] = useState(false);

  const [leaveStartOn, setLeaveStartOn] = useState(initialToday);
  const [leaveEndOn, setLeaveEndOn] = useState(initialToday);
  const [leaveKind, setLeaveKind] = useState<HrLeaveRequestKind>('annual_leave');
  const [leaveDays, setLeaveDays] = useState('1');
  const [activePreset, setActivePreset] = useState<HrLeaveQuickPreset | null>('full_day');
  const [presetClampedMonth, setPresetClampedMonth] = useState<string | null>(null);
  const [debouncedLeavePreview, setDebouncedLeavePreview] = useState<{
    startOn: string;
    endOn: string;
    kind: HrLeaveRequestKind;
    days: string;
  }>({
    startOn: initialToday,
    endOn: initialToday,
    kind: 'annual_leave',
    days: '1',
  });
  const [leaveReason, setLeaveReason] = useState('');
  const [hospitalDischargeOn, setHospitalDischargeOn] = useState('');
  const [bhxhCertificateNo, setBhxhCertificateNo] = useState('');
  const [lastLeaveSubmit, setLastLeaveSubmit] = useState<HrSelfLeaveSubmitResult | null>(null);
  const [leaveActionError, setLeaveActionError] = useState<string | null>(null);
  const [leaveActionSuccess, setLeaveActionSuccess] = useState<string | null>(null);

  const [otMonth, setOtMonth] = useState(() => vietnamCurrentMonth());
  const [otWorkDate, setOtWorkDate] = useState(initialToday);
  const [otHours, setOtHours] = useState('2');
  const [otDayType, setOtDayType] = useState<HrOvertimeDayType>('weekday');
  const [otDayTypeManual, setOtDayTypeManual] = useState(false);
  const [otIsNight, setOtIsNight] = useState(false);
  const [otCreditToCompOff, setOtCreditToCompOff] = useState(false);
  const [otReason, setOtReason] = useState('');
  const [lastOtSubmit, setLastOtSubmit] = useState<HrSelfOvertimeSubmitResult | null>(null);
  const [otActionError, setOtActionError] = useState<string | null>(null);
  const [otActionSuccess, setOtActionSuccess] = useState<string | null>(null);

  const [submittingKind, setSubmittingKind] = useState<'leave' | 'ot' | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  function isTenantScopeCurrent(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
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
    const freshToday = vietnamTodayDate();
    inFlightRef.current = false;
    setSection('leave');
    setYear(freshToday.slice(0, 4));
    setShowAllHolidays(false);
    setLeaveStartOn(freshToday);
    setLeaveEndOn(freshToday);
    setLeaveKind('annual_leave');
    setLeaveDays('1');
    setActivePreset('full_day');
    setPresetClampedMonth(null);
    setDebouncedLeavePreview({
      startOn: freshToday,
      endOn: freshToday,
      kind: 'annual_leave',
      days: '1',
    });
    setLeaveReason('');
    setHospitalDischargeOn('');
    setBhxhCertificateNo('');
    purgeLeaveCalendarQueriesForTrigger(qc, 'org-switch');
    setLastLeaveSubmit(null);
    setLeaveActionError(null);
    setLeaveActionSuccess(null);
    setOtMonth(vietnamCurrentMonth());
    setOtWorkDate(freshToday);
    setOtHours('2');
    setOtDayType('weekday');
    setOtDayTypeManual(false);
    setOtIsNight(false);
    setOtCreditToCompOff(false);
    setOtReason('');
    setLastOtSubmit(null);
    setOtActionError(null);
    setOtActionSuccess(null);
    setSubmittingKind(null);
    setCancellingId(null);
    setNeedsMfaStepUp(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
  }, [serverUrl, orgSlug, userId, qc]);

  useEffect(() => {
    if (!isActiveTab) {
      purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
    }
  }, [isActiveTab, qc]);

  useEffect(() => {
    if (localizationPack !== 'vn') {
      setHospitalDischargeOn('');
      setBhxhCertificateNo('');
    }
  }, [localizationPack]);

  useEffect(() => {
    const handle = setTimeout(() => {
      if (mountedRef.current) {
        setDebouncedLeavePreview({
          startOn: leaveStartOn,
          endOn: leaveEndOn,
          kind: leaveKind,
          days: leaveDays,
        });
      }
    }, 250);
    return () => clearTimeout(handle);
  }, [leaveStartOn, leaveEndOn, leaveKind, leaveDays]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  async function runScopedQuery<T>(
    signal: AbortSignal,
    runner: () => Promise<HrLeaveOtActionOutcome<T>>,
  ): Promise<T> {
    const outcome = await runner();
    if (signal.aborted || !isTenantScopeCurrent()) {
      throw new Error('stale-session');
    }
    if (!outcome.ok) {
      if (
        outcome.reason === 'module-disabled' ||
        outcome.reason === 'auth' ||
        outcome.reason === 'not-linked' ||
        outcome.reason === 'forbidden'
      ) {
        onScopeRevoked?.(outcome.reason);
      }
      throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
    }
    return outcome.value;
  }

  const queriesEnabled = !isReadOnly && isActiveTab;

  const leaveBalanceQuery = useQuery<
    HrSelfLeaveBalanceResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'leave-balance', year),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfLeaveBalance(actionDeps, { year })),
    enabled: queriesEnabled,
    retry: false,
    staleTime: 30_000,
  });

  const compOffQuery = useQuery<
    HrSelfCompOffBalanceResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'comp-off'),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfCompOffBalance(actionDeps, { limit: 20 })),
    enabled: queriesEnabled,
    retry: false,
    staleTime: 30_000,
  });

  const holidayYear = Number(year);
  const holidaysQuery = useQuery<
    HrSelfHolidayListResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'holidays', holidayYear),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfHolidays(actionDeps, { year: holidayYear })),
    enabled: queriesEnabled && Number.isInteger(holidayYear),
    retry: false,
    staleTime: 60_000,
  });

  const leaveHolidayYear = isValidCalendarDate(leaveStartOn)
    ? Number(leaveStartOn.trim().slice(0, 4))
    : holidayYear;
  const needsSeparateLeaveYearHolidays =
    Number.isInteger(leaveHolidayYear) &&
    leaveHolidayYear >= 2020 &&
    leaveHolidayYear <= 2100 &&
    leaveHolidayYear !== holidayYear;
  const leaveYearHolidaysQuery = useQuery<
    HrSelfHolidayListResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'holidays', leaveHolidayYear),
    queryFn: ({ signal }) =>
      runScopedQuery(signal, () => loadHrSelfHolidays(actionDeps, { year: leaveHolidayYear })),
    enabled: queriesEnabled && section === 'leave' && needsSeparateLeaveYearHolidays,
    retry: false,
    staleTime: 60_000,
  });

  const leaveRequestsQuery = useQuery<
    HrLeaveRequestView[],
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'leave-list', year),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfLeaveRequests(actionDeps, { year })),
    enabled: queriesEnabled && section === 'leave',
    retry: false,
    staleTime: 15_000,
  });

  const debouncedPreviewBuilt = useMemo(
    () => buildSelfLeavePreviewInput(debouncedLeavePreview),
    [debouncedLeavePreview],
  );

  const leaveSmartPreviewQuery = useQuery<
    HrSelfLeavePreviewResult,
    Error & { reason?: LeaveCalendarFailureReason }
  >({
    queryKey: hrSelfLeavePreviewQueryKey(
      serverUrl,
      orgSlug,
      userId,
      debouncedPreviewBuilt.ok ? debouncedPreviewBuilt.payload.startOn : '',
      debouncedPreviewBuilt.ok ? debouncedPreviewBuilt.payload.endOn : '',
      debouncedPreviewBuilt.ok ? debouncedPreviewBuilt.payload.kind : '',
      debouncedPreviewBuilt.ok ? (debouncedPreviewBuilt.payload.days ?? '') : '',
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadHrSelfLeavePreview(actionDeps, debouncedLeavePreview);
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-linked' ||
          outcome.reason === 'forbidden'
        ) {
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queriesEnabled && section === 'leave' && debouncedPreviewBuilt.ok,
    retry: false,
    staleTime: 0,
    gcTime: HR_LEAVE_CALENDAR_GC_TIME_MS,
  });

  const otListQuery = useQuery<
    HrSelfOvertimeListResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(serverUrl, orgSlug, userId, 'ot-list', otMonth),
    queryFn: ({ signal }) => runScopedQuery(signal, () => loadHrSelfOvertimeList(actionDeps, { month: otMonth })),
    enabled: queriesEnabled && section === 'overtime',
    retry: false,
    staleTime: 15_000,
  });

  const validOtWorkDate = isValidCalendarDate(otWorkDate);
  const parsedOtPreviewHours = parseOvertimeHoursCenti(otHours)?.hours ?? null;

  const otPreviewQuery = useQuery<
    HrSelfOvertimePreviewResult,
    Error & { reason?: LeaveOtFailureReason }
  >({
    queryKey: hrRequestsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      'ot-preview',
      otWorkDate.trim(),
      parsedOtPreviewHours ?? '',
    ),
    queryFn: ({ signal }) =>
      runScopedQuery(signal, () =>
        loadHrSelfOvertimePreview(actionDeps, {
          workDate: otWorkDate,
          hours: parsedOtPreviewHours,
        }),
      ),
    enabled: queriesEnabled && section === 'overtime' && validOtWorkDate,
    retry: false,
    staleTime: 15_000,
  });

  useEffect(() => {
    const preview = otPreviewQuery.data;
    if (!preview || otDayTypeManual || preview.workDate !== otWorkDate.trim()) return;
    setOtDayType(preview.resolvedDayType);
    if (!canCreditOvertimeToCompOff(preview.resolvedDayType)) {
      setOtCreditToCompOff(false);
    }
  }, [otPreviewQuery.data, otDayTypeManual, otWorkDate]);

  const queryErrors = [
    leaveBalanceQuery.isError ? leaveBalanceQuery.error : null,
    compOffQuery.isError ? compOffQuery.error : null,
    holidaysQuery.isError ? holidaysQuery.error : null,
    section === 'leave' && leaveRequestsQuery.isError ? leaveRequestsQuery.error : null,
    section === 'leave' && needsSeparateLeaveYearHolidays && leaveYearHolidaysQuery.isError
      ? leaveYearHolidaysQuery.error
      : null,
    section === 'overtime' && otListQuery.isError ? otListQuery.error : null,
    section === 'overtime' && validOtWorkDate && otPreviewQuery.isError
      ? otPreviewQuery.error
      : null,
  ].filter((err): err is Error & { reason?: LeaveOtFailureReason } => err !== null && err.message !== 'stale-session');

  const leavePreviewMfaRequired =
    section === 'leave' &&
    debouncedPreviewBuilt.ok &&
    leaveSmartPreviewQuery.isError &&
    leaveSmartPreviewQuery.error.message !== 'stale-session' &&
    leaveSmartPreviewQuery.error.reason === 'kernel-step-up';

  const queryMfaRequired =
    queryErrors.some((err) => err.reason === 'kernel-step-up') || leavePreviewMfaRequired;
  const firstNonMfaQueryError = queryErrors.find((err) => err.reason !== 'kernel-step-up') ?? null;

  const today = vietnamTodayDate();
  const isEnded = employeeStatus === 'ended';
  const busy = submittingKind !== null || cancellingId !== null;
  const bhxhVisible = shouldShowVnBhxhFields(leaveKind, localizationPack);
  const effectiveHospitalDischargeOn = bhxhVisible ? hospitalDischargeOn : '';
  const effectiveBhxhCertificateNo = bhxhVisible ? bhxhCertificateNo : '';

  const leaveDraftBuilt = useMemo(
    () =>
      buildLeaveSubmitInput({
        startOn: leaveStartOn,
        endOn: leaveEndOn,
        kind: leaveKind,
        days: leaveDays,
        reason: leaveReason,
        hospitalDischargeOn: effectiveHospitalDischargeOn,
        bhxhCertificateNo: effectiveBhxhCertificateNo,
      }),
    [
      leaveStartOn,
      leaveEndOn,
      leaveKind,
      leaveDays,
      leaveReason,
      effectiveHospitalDischargeOn,
      effectiveBhxhCertificateNo,
    ],
  );

  const otDraftBuilt = useMemo(
    () =>
      buildOvertimeSubmitInput({
        workDate: otWorkDate,
        hours: otHours,
        dayType: otDayType,
        isNight: otIsNight,
        creditToCompOff: otCreditToCompOff,
        reason: otReason,
      }),
    [otWorkDate, otHours, otDayType, otIsNight, otCreditToCompOff, otReason],
  );

  const activeLeaveHolidays = needsSeparateLeaveYearHolidays
    ? (leaveYearHolidaysQuery.data?.holidays ?? [])
    : (holidaysQuery.data?.holidays ?? []);
  const leaveWorkdayMetrics = useMemo(
    () => countEffectiveWorkdaysFromHolidays(leaveStartOn, leaveEndOn, activeLeaveHolidays),
    [leaveStartOn, leaveEndOn, activeLeaveHolidays],
  );

  useEffect(() => {
    if (activePreset !== 'next_mon_fri') return;
    const preview = leaveSmartPreviewQuery.data;
    if (
      preview &&
      preview.startOn === leaveStartOn.trim() &&
      preview.endOn === leaveEndOn.trim() &&
      preview.effectiveWorkdays > 0
    ) {
      const nextDays = String(preview.effectiveWorkdays);
      if (leaveDays !== nextDays) setLeaveDays(nextDays);
      return;
    }
    if (leaveWorkdayMetrics && leaveWorkdayMetrics.workdays > 0) {
      const nextDays = String(leaveWorkdayMetrics.workdays);
      if (leaveDays !== nextDays) setLeaveDays(nextDays);
    }
  }, [
    activePreset,
    leaveSmartPreviewQuery.data,
    leaveWorkdayMetrics,
    leaveStartOn,
    leaveEndOn,
    leaveDays,
  ]);

  const insufficientCompOff =
    leaveKind === 'comp_off' && hasInsufficientCompOffBalance(leaveDays, compOffQuery.data);

  const allHolidays = holidaysQuery.data?.holidays ?? [];
  const upcomingHolidays = useMemo(
    () => filterUpcomingHolidays(allHolidays, today, 6),
    [allHolidays, today],
  );
  const displayedHolidays = showAllHolidays ? allHolidays : upcomingHolidays;

  const leaveRequests = leaveRequestsQuery.data ?? [];
  const otRequests = otListQuery.data?.requests ?? [];

  const ytdCapFromList = otListQuery.data
    ? evaluateAnnualOvertimeCapStatus(
        otListQuery.data.yearActiveHours ?? '0',
        otListQuery.data.annualCapHours ?? 200,
      )
    : null;
  const otPreview = otPreviewQuery.data ?? null;
  const otPreviewSyncPending = isOvertimePreviewSyncPending({
    validWorkDate: validOtWorkDate,
    workDate: otWorkDate,
    dayTypeManual: otDayTypeManual,
    previewWorkDate: otPreview?.workDate,
    isPending: otPreviewQuery.isPending,
    isFetching: otPreviewQuery.isFetching,
  });
  const ytdCapFromPreview = otPreview
    ? evaluateAnnualOvertimeCapStatus(
        otPreview.projectedYtdHours,
        otPreview.annualCapHours,
      )
    : null;
  const otSubmitAnnualCap = lastOtSubmit
    ? evaluateAnnualOvertimeCapStatus(
        lastOtSubmit.yearHoursTotal ?? lastOtSubmit.monthHoursTotal,
        lastOtSubmit.annualCapHours ?? 200,
      )
    : null;

  async function invalidateRequestsQueries() {
    await qc.invalidateQueries({ queryKey: hrRequestsScopeKey(serverUrl, orgSlug) });
    purgeLeaveCalendarQueriesForTrigger(qc, 'tab-leave');
  }

  function handleMutationFailure(
    reason: LeaveOtFailureReason,
    target: 'leave' | 'ot',
  ) {
    if (reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setMfaFeedback(null);
      const msg = t('stepUp.kernelMfaPrompt');
      if (target === 'leave') setLeaveActionError(msg);
      else setOtActionError(msg);
      return;
    }
    if (
      reason === 'module-disabled' ||
      reason === 'auth' ||
      reason === 'not-linked' ||
      reason === 'forbidden'
    ) {
      onScopeRevoked?.(reason);
      return;
    }
    const msg = t(leaveOtFailureMessageKey(reason));
    if (target === 'leave') setLeaveActionError(msg);
    else setOtActionError(msg);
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
      setLeaveActionError(null);
      setOtActionError(null);
      setMfaFeedback(null);
      await invalidateRequestsQueries();
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) setVerifyingMfa(false);
    }
  }

  function handleRefresh() {
    if (isReadOnly) return;
    setLeaveActionError(null);
    setLeaveActionSuccess(null);
    setOtActionError(null);
    setOtActionSuccess(null);
    setMfaFeedback(null);
    void leaveBalanceQuery.refetch();
    void compOffQuery.refetch();
    void holidaysQuery.refetch();
    if (section === 'leave') {
      void leaveRequestsQuery.refetch();
      if (debouncedPreviewBuilt.ok) void leaveSmartPreviewQuery.refetch();
      if (needsSeparateLeaveYearHolidays) void leaveYearHolidaysQuery.refetch();
    } else {
      void otListQuery.refetch();
      if (validOtWorkDate) void otPreviewQuery.refetch();
    }
  }

  async function handleSubmitLeave() {
    if (inFlightRef.current || busy || isReadOnly || isEnded) return;
    if (!leaveDraftBuilt.ok) {
      setLeaveActionError(t(leaveOtFailureMessageKey(leaveDraftBuilt.reason)));
      return;
    }

    inFlightRef.current = true;
    setSubmittingKind('leave');
    setLeaveActionError(null);
    setLeaveActionSuccess(null);
    setLastLeaveSubmit(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrSelfLeaveRequest(actionDeps, {
        startOn: leaveStartOn,
        endOn: leaveEndOn,
        kind: leaveKind,
        days: leaveDays,
        reason: leaveReason,
        hospitalDischargeOn: effectiveHospitalDischargeOn,
        bhxhCertificateNo: effectiveBhxhCertificateNo,
      });
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateRequestsQueries();
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'leave');
        return;
      }
      setLastLeaveSubmit(outcome.value);
      setLeaveReason('');
      setHospitalDischargeOn('');
      setBhxhCertificateNo('');
      setLeaveActionSuccess(
        outcome.value.status === 'pending_l1'
          ? t('hr.requests.leave.submittedL1')
          : t('hr.requests.leave.submittedFinal'),
      );
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

  async function handleCancelLeave(requestId: string) {
    if (inFlightRef.current || busy || isReadOnly) return;
    inFlightRef.current = true;
    setCancellingId(requestId);
    setLeaveActionError(null);
    setLeaveActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await cancelHrSelfLeaveRequest(actionDeps, requestId);
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateRequestsQueries();
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'leave');
        return;
      }
      setLeaveActionSuccess(t('hr.requests.leave.cancelledSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setCancellingId(null);
    }
  }

  async function handleSubmitOvertime() {
    if (inFlightRef.current || busy || isReadOnly || isEnded || otPreviewSyncPending) return;
    if (!otDraftBuilt.ok) {
      setOtActionError(t(leaveOtFailureMessageKey(otDraftBuilt.reason)));
      return;
    }

    inFlightRef.current = true;
    setSubmittingKind('ot');
    setOtActionError(null);
    setOtActionSuccess(null);
    setLastOtSubmit(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await submitHrSelfOvertime(actionDeps, {
        workDate: otWorkDate,
        hours: otHours,
        dayType: otDayType,
        isNight: otIsNight,
        creditToCompOff: canCreditOvertimeToCompOff(otDayType) && otCreditToCompOff,
        reason: otReason,
      });
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateRequestsQueries();
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'ot');
        return;
      }
      setLastOtSubmit(outcome.value);
      setOtReason('');
      setOtCreditToCompOff(false);
      setOtActionSuccess(
        outcome.value.status === 'pending_l1'
          ? t('hr.requests.ot.submittedL1')
          : t('hr.requests.ot.submittedFinal'),
      );
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setSubmittingKind(null);
    }
  }

  async function handleCancelOvertime(requestId: string) {
    if (inFlightRef.current || busy || isReadOnly) return;
    inFlightRef.current = true;
    setCancellingId(requestId);
    setOtActionError(null);
    setOtActionSuccess(null);
    setNeedsMfaStepUp(false);
    setMfaFeedback(null);

    const callScope = scopeRef.current;
    try {
      const outcome = await cancelHrSelfOvertime(actionDeps, requestId);
      if (outcome.ok && isTenantScopeCurrent()) {
        await invalidateRequestsQueries();
      }
      if (!isScopeActive(callScope)) return;
      if (!outcome.ok) {
        handleMutationFailure(outcome.reason, 'ot');
        return;
      }
      setOtActionSuccess(t('hr.requests.ot.cancelledSuccess'));
    } finally {
      if (scopeRef.current === callScope) inFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) setCancellingId(null);
    }
  }

  const leaveBalance = leaveBalanceQuery.data?.balance ?? null;
  const compOff = compOffQuery.data ?? null;
  const isFetchingAny =
    (leaveBalanceQuery.isFetching && !leaveBalanceQuery.isPending) ||
    (leaveRequestsQuery.isFetching && !leaveRequestsQuery.isPending) ||
    (otListQuery.isFetching && !otListQuery.isPending);

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={isFetchingAny} onRefresh={handleRefresh} />
      }
    >
      {headerContent}

      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.requests.title')}</SectionHeading>
          <Body tone="muted">{t('hr.requests.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.requests.refresh')}
          busy={isFetchingAny}
          disabled={isReadOnly}
          onPress={handleRefresh}
        />
      </View>

      {isEnded ? (
        <Banner tone="info">
          <Body tone="muted">{t('hr.requests.employeeEnded')}</Body>
        </Banner>
      ) : null}

      {(queryMfaRequired || needsMfaStepUp) ? (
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

      {firstNonMfaQueryError ? (
        <Banner tone={firstNonMfaQueryError.reason === 'offline' ? 'warn' : 'danger'}>
          <Body tone={firstNonMfaQueryError.reason === 'offline' ? 'warning' : 'danger'}>
            {t(leaveOtFailureMessageKey(firstNonMfaQueryError.reason ?? 'refused'))}
          </Body>
          <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
        </Banner>
      ) : null}

      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
            {t('hr.requests.balance.heading', { year })}
          </Text>
        </View>

        <View style={styles.row}>
          <SecondaryButton
            label="<"
            accessibilityLabel={t('hr.requests.prevYearA11y')}
            disabled={isReadOnly || year <= '2020'}
            onPress={() => setYear((prev) => stepYear(prev, -1))}
          />
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.requests.yearLabel', { year })}
          </Text>
          <SecondaryButton
            label=">"
            accessibilityLabel={t('hr.requests.nextYearA11y')}
            disabled={isReadOnly || year >= '2100'}
            onPress={() => setYear((prev) => stepYear(prev, 1))}
          />
        </View>

        {leaveBalanceQuery.isPending && !isReadOnly ? (
          <View style={{ paddingVertical: 12, alignItems: 'center', gap: 6 }}>
            <ActivityIndicator accessibilityLabel={t('hr.requests.loading')} />
            <Body tone="muted">{t('hr.requests.loading')}</Body>
          </View>
        ) : leaveBalance ? (
          <View style={{ gap: 8 }}>
            <View style={styles.row}>
              <View style={{ minWidth: 110 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.balance.remainingAnnual')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {t('hr.requests.balance.daysUnit', {
                    days: formatLeaveDaysLabel(leaveBalance.remainingAnnualDays, locale),
                  })}
                </Text>
              </View>
              <View style={{ minWidth: 110 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.balance.totalEntitlement')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {t('hr.requests.balance.daysUnit', {
                    days: formatLeaveDaysLabel(leaveBalance.totalEntitlementDays, locale),
                  })}
                </Text>
              </View>
              <View style={{ minWidth: 110 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.balance.takenAnnual')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {t('hr.requests.balance.daysUnit', {
                    days: formatLeaveDaysLabel(leaveBalance.takenAnnualDays, locale),
                  })}
                </Text>
              </View>
            </View>

            <View style={styles.actionsRow}>
              <Badge
                tone="info"
                label={`${t('hr.requests.balance.seniority', { years: String(leaveBalance.seniorityYears) })}: +${formatLeaveDaysLabel(leaveBalance.seniorityDays, locale)}`}
              />
              {leaveBalance.openingDays !== '0' ? (
                <Badge
                  tone="info"
                  label={`${t('hr.requests.balance.openingDays')}: ${formatLeaveDaysLabel(leaveBalance.openingDays, locale)}`}
                />
              ) : null}
              {leaveBalance.personalPaidDays !== '0' ? (
                <Badge
                  tone="info"
                  label={`${t('hr.requests.balance.personalPaid')}: ${formatLeaveDaysLabel(leaveBalance.personalPaidDays, locale)}`}
                />
              ) : null}
              {leaveBalance.exceededAnnualDays !== '0' ? (
                <Badge
                  tone="warn"
                  label={t('hr.requests.balance.exceededAnnual', {
                    days: formatLeaveDaysLabel(leaveBalance.exceededAnnualDays, locale),
                  })}
                />
              ) : null}
            </View>
          </View>
        ) : leaveBalanceQuery.data ? (
          <Body tone="muted">{t('hr.requests.balance.noEmployment')}</Body>
        ) : null}

        {compOff ? (
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.requests.balance.compOffTitle')}
            </Text>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('hr.requests.balance.compOffValue', {
                days: formatLeaveDaysLabel(compOff.availableLeaveDays, locale),
                hours: formatHoursDecimal(compOff.balanceHours, locale),
              })}
            </Text>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.requests.balance.compOffScheduleHint', {
                hours: formatHoursDecimal(compOff.scheduledHoursPerDay, locale),
              })}
            </Text>
          </View>
        ) : null}

        <View style={{ gap: 6, marginTop: 4 }}>
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
              {t('hr.requests.holidays.heading')}
            </Text>
            {allHolidays.length > upcomingHolidays.length || showAllHolidays ? (
              <SecondaryButton
                label={
                  showAllHolidays
                    ? t('hr.requests.holidays.showUpcoming')
                    : t('hr.requests.holidays.showAll', { count: String(allHolidays.length) })
                }
                onPress={() => setShowAllHolidays((prev) => !prev)}
              />
            ) : null}
          </View>

          {displayedHolidays.length === 0 ? (
            <Body tone="muted">{t('hr.requests.holidays.empty', { year })}</Body>
          ) : (
            <View style={{ gap: 6 }}>
              {displayedHolidays.map((holiday) => (
                <View
                  key={`${holiday.date}:${holiday.kind}`}
                  style={[
                    styles.row,
                    {
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      backgroundColor: palette.background,
                    },
                  ]}
                >
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {holiday.name}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {formatDateShort(holiday.date, locale)}
                    </Text>
                  </View>
                  <Badge
                    tone={holiday.kind === 'holiday' ? 'success' : 'warn'}
                    label={
                      holiday.kind === 'holiday'
                        ? t('hr.requests.holidays.kindHoliday')
                        : t('hr.requests.holidays.kindCompWorkday')
                    }
                  />
                </View>
              ))}
            </View>
          )}
        </View>
      </View>

      <View accessibilityRole="tablist" style={styles.actionsRow}>
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.requests.section.leave')}
          selected={section === 'leave'}
          onPress={() => setSection('leave')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.requests.section.overtime')}
          selected={section === 'overtime'}
          onPress={() => setSection('overtime')}
        />
      </View>

      {section === 'leave' ? (
        <View style={{ gap: 12 }}>
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>{t('hr.requests.leave.formHeading')}</SectionHeading>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.leaveCalendar.presets.heading')}
              </Text>
              <View style={styles.actionsRow}>
                {HR_LEAVE_QUICK_PRESETS.map((preset) => (
                  <ChoiceChip
                    key={preset}
                    label={t(quickLeavePresetMessageKey(preset))}
                    selected={activePreset === preset}
                    disabled={busy || isReadOnly}
                    onPress={() => {
                      const applied = applyQuickLeavePreset(preset, today, activeLeaveHolidays);
                      setActivePreset(preset);
                      setLeaveStartOn(applied.startOn);
                      setLeaveEndOn(applied.endOn);
                      setLeaveDays(applied.days);
                      setPresetClampedMonth(
                        applied.clampedToMonth ? applied.startOn.slice(0, 7) : null,
                      );
                    }}
                  />
                ))}
              </View>
              {presetClampedMonth ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.leaveCalendar.presets.clampedMonthHint', { month: presetClampedMonth })}
                </Text>
              ) : null}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.leave.kindLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {HR_LEAVE_REQUEST_KINDS.map((kindItem) => (
                  <ChoiceChip
                    key={kindItem}
                    label={t(leaveKindLabelKeyForPack(kindItem, localizationPack))}
                    selected={leaveKind === kindItem}
                    disabled={busy || isReadOnly}
                    onPress={() => {
                      setLeaveKind(kindItem);
                      if (!shouldShowVnBhxhFields(kindItem, localizationPack)) {
                        setHospitalDischargeOn('');
                        setBhxhCertificateNo('');
                      }
                    }}
                  />
                ))}
              </View>
              {localizationPack === 'global' && isBhxhLeaveKind(leaveKind) ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.leaveCalendar.globalPackNotice')}
                </Text>
              ) : null}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.leave.startOnLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.requests.leave.startOnLabel')}
                value={leaveStartOn}
                onChangeText={(next) => {
                  setActivePreset(null);
                  setPresetClampedMonth(null);
                  setLeaveStartOn(next);
                }}
                maxLength={10}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.leave.endOnLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.requests.leave.endOnLabel')}
                value={leaveEndOn}
                onChangeText={(next) => {
                  setActivePreset(null);
                  setPresetClampedMonth(null);
                  setLeaveEndOn(next);
                }}
                maxLength={10}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.leave.daysLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {QUICK_LEAVE_DAYS.map((preset) => (
                  <ChoiceChip
                    key={preset}
                    label={preset}
                    selected={leaveDays.trim() === preset}
                    disabled={busy || isReadOnly}
                    onPress={() => {
                      setActivePreset(null);
                      setLeaveDays(preset);
                    }}
                  />
                ))}
                {leaveWorkdayMetrics && leaveWorkdayMetrics.workdays > 0 ? (
                  <SecondaryButton
                    label={t('hr.requests.leave.estimateDays', {
                      days: String(leaveWorkdayMetrics.workdays),
                    })}
                    disabled={busy || isReadOnly}
                    onPress={() => {
                      setActivePreset(null);
                      setLeaveDays(String(leaveWorkdayMetrics.workdays));
                    }}
                  />
                ) : null}
              </View>
              <TextInput
                accessibilityLabel={t('hr.requests.leave.daysLabel')}
                value={leaveDays}
                onChangeText={(raw) => {
                  setActivePreset(null);
                  setLeaveDays(normalizeDecimalTextInput(raw, 2));
                }}
                keyboardType="decimal-pad"
                maxLength={6}
                placeholder={t('hr.requests.leave.daysPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            {/* Live Debounced Smart Preview (offline 0-RPC guard) */}
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.leaveCalendar.preview.heading')}
              </Text>

              {isReadOnly ? (
                <Body tone="warning">{t('hr.leaveCalendar.preview.offlineHint')}</Body>
              ) : leaveSmartPreviewQuery.isPending && debouncedPreviewBuilt.ok ? (
                <View style={styles.row}>
                  <ActivityIndicator accessibilityLabel={t('hr.leaveCalendar.preview.loading')} />
                  <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                    {t('hr.leaveCalendar.preview.loading')}
                  </Text>
                </View>
              ) : leaveSmartPreviewQuery.isError &&
                leaveSmartPreviewQuery.error.message !== 'stale-session' ? (
                <Banner tone="warn">
                  <Body tone="warning">
                    {t(
                      leaveCalendarFailureMessageKey(
                        leaveSmartPreviewQuery.error.reason ?? 'refused',
                      ),
                    )}
                  </Body>
                </Banner>
              ) : leaveSmartPreviewQuery.data ? (
                (() => {
                  const preview = leaveSmartPreviewQuery.data;
                  const impact = preview.payrollImpact;
                  const impactCurrency = resolveHrCurrency(impact.currency, orgCurrency);
                  const payrollLine =
                    impact.noteCode === 'unpaid_prorata_estimated' &&
                    impact.estimatedDeductionAmount
                      ? t('hr.leaveCalendar.preview.payroll.unpaid_prorata_estimated', {
                          amount: formatHrMoney(
                            impact.estimatedDeductionAmount,
                            impactCurrency,
                            locale,
                          ),
                          dailyRate: formatHrMoney(
                            impact.dailyRateBasis ?? '0',
                            impactCurrency,
                            locale,
                          ),
                        })
                      : t(payrollImpactNoteMessageKey(impact.noteCode));

                  return (
                    <View style={{ gap: 6 }}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.leaveCalendar.preview.workdaysLine', {
                          workdays: String(preview.effectiveWorkdays),
                          requested: formatLeaveDaysLabel(preview.requestedDays, locale),
                        })}
                      </Text>

                      <View style={styles.actionsRow}>
                        {preview.excludedHolidayCount > 0 ? (
                          <Badge
                            tone="success"
                            label={t('hr.leaveCalendar.preview.holidaysExcluded', {
                              count: String(preview.excludedHolidayCount),
                            })}
                          />
                        ) : null}
                        {preview.compensatoryWorkdayCount > 0 ? (
                          <Badge
                            tone="info"
                            label={t('hr.leaveCalendar.preview.compWorkdays', {
                              count: String(preview.compensatoryWorkdayCount),
                            })}
                          />
                        ) : null}
                        <Badge
                          tone={coverageRiskBadgeTone(preview.teamOverlap.riskLevel)}
                          label={t(coverageRiskLabelKey(preview.teamOverlap.riskLevel))}
                        />
                      </View>

                      {preview.balancePreview.beforeDays !== null &&
                      preview.balancePreview.afterDays !== null ? (
                        <View style={styles.actionsRow}>
                          <Badge
                            tone={preview.balancePreview.exceedsBalance ? 'danger' : 'info'}
                            label={`${t('hr.leaveCalendar.preview.balanceLabel')}: ${t(
                              'hr.leaveCalendar.preview.balanceTransition',
                              {
                                before: formatLeaveDaysLabel(
                                  preview.balancePreview.beforeDays,
                                  locale,
                                ),
                                after: formatLeaveDaysLabel(
                                  preview.balancePreview.afterDays,
                                  locale,
                                ),
                              },
                            )}`}
                          />
                          {preview.balancePreview.carryoverUsedDays !== '0' ? (
                            <Badge
                              tone="info"
                              label={t('hr.leaveCalendar.preview.carryoverUsed', {
                                days: formatLeaveDaysLabel(
                                  preview.balancePreview.carryoverUsedDays,
                                  locale,
                                ),
                              })}
                            />
                          ) : null}
                        </View>
                      ) : null}

                      {preview.kind === 'comp_off' ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {`${t('hr.leaveCalendar.preview.compOffLabel')}: ${t(
                            'hr.leaveCalendar.preview.compOffTransition',
                            {
                              before: formatHoursDecimal(
                                preview.balancePreview.compOffBeforeHours,
                                locale,
                              ),
                              after: formatHoursDecimal(
                                preview.balancePreview.compOffAfterHours,
                                locale,
                              ),
                            },
                          )}`}
                        </Text>
                      ) : null}

                      {preview.balancePreview.exceedsBalance ? (
                        <Body tone="danger">{t('hr.leaveCalendar.preview.exceedsBalance')}</Body>
                      ) : null}

                      <Text style={[styles.meta, { color: palette.text }]}>
                        {`${
                          preview.teamOverlap.departmentName
                            ? t('hr.leaveCalendar.preview.coverageLabel', {
                                dept: preview.teamOverlap.departmentName,
                              })
                            : t('hr.leaveCalendar.preview.coverageNoDept')
                        }: ${t('hr.leaveCalendar.preview.coverageTransition', {
                          before: String(preview.teamOverlap.coveragePctBefore),
                          after: String(preview.teamOverlap.coveragePctAfter),
                          overlapping: String(preview.teamOverlap.overlappingCount),
                          headcount: String(preview.teamOverlap.activeHeadcount),
                        })}`}
                      </Text>

                      {preview.teamOverlap.overlappingMembers.length > 0 ? (
                        <Text style={[styles.meta, { color: palette.warning }]}>
                          {t('hr.leaveCalendar.preview.overlapPeers', {
                            names: preview.teamOverlap.overlappingMembers
                              .map((m) => m.employeeName)
                              .join(', '),
                          })}
                        </Text>
                      ) : null}

                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('hr.leaveCalendar.preview.payrollHeading')}
                      </Text>
                      <Text style={[styles.meta, { color: palette.text }]}>{payrollLine}</Text>

                      {impact.attendanceBonusAtRisk ? (
                        <Body tone="warning">
                          {t('hr.leaveCalendar.preview.attendanceBonusAtRisk')}
                        </Body>
                      ) : null}
                    </View>
                  );
                })()
              ) : null}
            </View>

            {leaveWorkdayMetrics &&
            (leaveWorkdayMetrics.excludedHolidayCount > 0 ||
              leaveWorkdayMetrics.compensatoryWorkdayCount > 0) ? (
              <Banner tone="info">
                <Body>
                  {t('hr.requests.leave.calendarHint', {
                    workdays: String(leaveWorkdayMetrics.workdays),
                    holidays: String(leaveWorkdayMetrics.excludedHolidayCount),
                    compensatory: String(leaveWorkdayMetrics.compensatoryWorkdayCount),
                  })}
                </Body>
              </Banner>
            ) : null}

            {insufficientCompOff ? (
              <Banner tone="warn">
                <Body tone="warning">{t('hr.requests.leave.compOffInsufficientHint')}</Body>
              </Banner>
            ) : null}

            {bhxhVisible ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                ]}
              >
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.leave.hospitalDischargeLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.requests.leave.hospitalDischargeLabel')}
                  value={hospitalDischargeOn}
                  onChangeText={setHospitalDischargeOn}
                  maxLength={10}
                  autoCapitalize="none"
                  autoCorrect={false}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                  ]}
                />

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.leave.bhxhCertificateLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('hr.requests.leave.bhxhCertificateLabel')}
                  value={bhxhCertificateNo}
                  onChangeText={setBhxhCertificateNo}
                  maxLength={HR_BHXH_CERT_MAX}
                  placeholder={t('hr.requests.leave.bhxhCertificatePlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                  ]}
                />
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.leave.reasonLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.requests.leave.reasonLabel')}
                value={leaveReason}
                onChangeText={setLeaveReason}
                maxLength={HR_LEAVE_NOTE_MAX}
                placeholder={t('hr.requests.leave.reasonPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            {!leaveDraftBuilt.ok ? (
              <Body tone="danger">{t(leaveOtFailureMessageKey(leaveDraftBuilt.reason))}</Body>
            ) : null}

            {leaveActionSuccess ? (
              <Banner tone="info">
                <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                  {leaveActionSuccess}
                </Text>
                {lastLeaveSubmit && lastLeaveSubmit.overlapCount > 0 ? (
                  <Body tone="warning">
                    {t('hr.requests.leave.overlapWarning', {
                      count: String(lastLeaveSubmit.overlapCount),
                    })}
                  </Body>
                ) : null}
                {lastLeaveSubmit && (lastLeaveSubmit.excludedHolidayCount ?? 0) > 0 ? (
                  <Body tone="muted">
                    {t('hr.requests.leave.excludedHolidaysFeedback', {
                      count: String(lastLeaveSubmit.excludedHolidayCount ?? 0),
                    })}
                  </Body>
                ) : null}
              </Banner>
            ) : null}

            {leaveActionError ? (
              <Banner tone="danger">
                <Body tone="danger">{leaveActionError}</Body>
              </Banner>
            ) : null}

            <PrimaryButton
              label={
                submittingKind === 'leave'
                  ? t('hr.requests.leave.submitting')
                  : t('hr.requests.leave.submit')
              }
              busy={submittingKind === 'leave'}
              disabled={busy || isReadOnly || isEnded || !leaveDraftBuilt.ok}
              onPress={() => void handleSubmitLeave()}
            />
          </View>

          <View style={{ gap: 8 }}>
            <SectionHeading>{t('hr.requests.leave.listHeading', { year })}</SectionHeading>

            {leaveRequestsQuery.isPending && !isReadOnly ? (
              <ActivityIndicator accessibilityLabel={t('hr.requests.loading')} />
            ) : leaveRequests.length === 0 ? (
              <Banner tone="info">
                <Body tone="muted">{t('hr.requests.leave.listEmpty', { year })}</Body>
              </Banner>
            ) : (
              leaveRequests.map((item) => {
                const cancellable = isCancellableRequestStatus(item.status);
                const dateText =
                  item.startOn === item.endOn
                    ? t('hr.requests.leave.singleDay', {
                        date: formatDateShort(item.startOn, locale),
                        days: formatLeaveDaysLabel(item.days, locale),
                      })
                    : t('hr.requests.leave.dateRange', {
                        start: formatDateShort(item.startOn, locale),
                        end: formatDateShort(item.endOn, locale),
                        days: formatLeaveDaysLabel(item.days, locale),
                      });

                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.surface },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {dateText}
                      </Text>
                      <Badge
                        tone={requestStatusBadgeTone(item.status)}
                        label={t(requestStatusMessageKey(item.status))}
                      />
                    </View>
                    <View style={styles.actionsRow}>
                      <Badge
                        tone="info"
                        label={t(leaveKindLabelKeyForPack(item.kind, localizationPack))}
                      />
                      {localizationPack === 'vn' && item.hospitalDischargeOn ? (
                        <Badge
                          tone="info"
                          label={t('hr.requests.leave.hospitalDischargeMeta', {
                            date: formatDateShort(item.hospitalDischargeOn, locale),
                          })}
                        />
                      ) : null}
                      {localizationPack === 'vn' && item.bhxhCertificateNo ? (
                        <Badge
                          tone="info"
                          label={t('hr.requests.leave.bhxhCertMeta', {
                            code: item.bhxhCertificateNo,
                          })}
                        />
                      ) : null}
                    </View>
                    {item.reason ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{item.reason}</Text>
                    ) : null}
                    {item.decisionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.requests.leave.decisionNote', { note: item.decisionNote })}
                      </Text>
                    ) : null}
                    {cancellable ? (
                      <DangerButton
                        label={
                          cancellingId === item.id
                            ? t('hr.requests.leave.cancelling')
                            : t('hr.requests.leave.cancel')
                        }
                        busy={cancellingId === item.id}
                        disabled={busy || isReadOnly}
                        onPress={() => void handleCancelLeave(item.id)}
                      />
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>{t('hr.requests.ot.summaryHeading')}</SectionHeading>

            <View style={styles.row}>
              <SecondaryButton
                label="<"
                accessibilityLabel={t('hr.requests.ot.prevMonthA11y')}
                disabled={isReadOnly}
                onPress={() => setOtMonth((prev) => stepYearMonth(prev, -1))}
              />
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.requests.ot.monthLabel', { month: otMonth })}
              </Text>
              <SecondaryButton
                label=">"
                accessibilityLabel={t('hr.requests.ot.nextMonthA11y')}
                disabled={isReadOnly}
                onPress={() => setOtMonth((prev) => stepYearMonth(prev, 1))}
              />
            </View>

            {otListQuery.data ? (
              <View style={styles.row}>
                <View style={{ minWidth: 120 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.requests.ot.monthApproved', { month: otMonth })}
                  </Text>
                  <Text style={[styles.amount, { color: palette.text }]}>
                    {t('hr.requests.ot.hoursUnit', {
                      hours: formatHoursDecimal(otListQuery.data.monthApprovedHours, locale),
                    })}
                  </Text>
                </View>
                {ytdCapFromList ? (
                  <View style={{ minWidth: 120 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.requests.ot.ytdProgress')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {t('hr.requests.ot.ytdValue', {
                        hours: formatHoursDecimal(ytdCapFromList.totalHours, locale),
                        cap: String(ytdCapFromList.annualCapHours),
                      })}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {ytdCapFromList?.exceedsAnnualCap ? (
              <Banner tone="danger">
                <Body tone="danger">
                  {t('hr.requests.ot.cap.annualExceeded', {
                    total: formatHoursDecimal(ytdCapFromList.totalHours, locale),
                    cap: String(ytdCapFromList.annualCapHours),
                  })}
                </Body>
              </Banner>
            ) : ytdCapFromList?.nearAnnualCap ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('hr.requests.ot.cap.annualNear', {
                    total: formatHoursDecimal(ytdCapFromList.totalHours, locale),
                    cap: String(ytdCapFromList.annualCapHours),
                    percent: ytdCapFromList.percentLabel,
                  })}
                </Body>
              </Banner>
            ) : null}
          </View>

          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
            ]}
          >
            <SectionHeading>{t('hr.requests.ot.formHeading')}</SectionHeading>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.workDateLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.requests.ot.workDateLabel')}
                value={otWorkDate}
                onChangeText={(nextDate) => {
                  const reset = resetOvertimeDateChangeState();
                  setOtWorkDate(nextDate);
                  setOtDayType(reset.dayType);
                  setOtDayTypeManual(reset.dayTypeManual);
                  setOtCreditToCompOff(reset.creditToCompOff);
                }}
                maxLength={10}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.hoursLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {QUICK_OT_HOURS.map((preset) => (
                  <ChoiceChip
                    key={preset}
                    label={preset}
                    selected={otHours.trim() === preset}
                    disabled={busy || isReadOnly}
                    onPress={() => setOtHours(preset)}
                  />
                ))}
              </View>
              <TextInput
                accessibilityLabel={t('hr.requests.ot.hoursLabel')}
                value={otHours}
                onChangeText={(raw) => setOtHours(normalizeDecimalTextInput(raw, 2))}
                keyboardType="decimal-pad"
                maxLength={5}
                placeholder={t('hr.requests.ot.hoursPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            {otPreviewQuery.isFetching && !otPreview ? (
              <Body tone="muted">{t('hr.requests.ot.previewLoading')}</Body>
            ) : otPreview && ytdCapFromPreview ? (
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                ]}
              >
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.ot.previewHeading')}
                </Text>
                <Body>
                  {t('hr.requests.ot.previewSummary', {
                    month: otPreview.workDate.slice(0, 7),
                    monthTotal: formatHoursDecimal(otPreview.monthHoursTotal, locale),
                    dayTotal: formatHoursDecimal(otPreview.dayHoursTotal, locale),
                    year: otPreview.year,
                    ytdTotal: formatHoursDecimal(otPreview.projectedYtdHours, locale),
                    cap: String(otPreview.annualCapHours),
                    percent: ytdCapFromPreview.percentLabel,
                  })}
                </Body>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.ot.previewDayType', {
                    dayType: t(overtimeDayTypeMessageKey(otPreview.resolvedDayType)),
                  })}
                </Text>
                {otPreview.holidayLabel ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.requests.ot.previewHolidayLabel', {
                      label: otPreview.holidayLabel,
                    })}
                  </Text>
                ) : null}
                {otPreview.resolvedDayType !== otDayType ? (
                  <SecondaryButton
                    label={t('hr.requests.ot.previewUseDetected')}
                    onPress={() => {
                      const detected = otPreview.resolvedDayType;
                      setOtDayType(detected);
                      setOtDayTypeManual(false);
                      if (!canCreditOvertimeToCompOff(detected)) {
                        setOtCreditToCompOff(false);
                      }
                    }}
                  />
                ) : null}
                {otPreview.isCompensatoryWorkday ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('hr.requests.ot.previewCompWorkday', {
                        date: formatDateShort(otPreview.workDate, locale),
                      })}
                    </Body>
                  </Banner>
                ) : null}
                {ytdCapFromPreview.exceedsAnnualCap ? (
                  <Banner tone="danger">
                    <Body tone="danger">
                      {t('hr.requests.ot.cap.annualExceeded', {
                        total: formatHoursDecimal(ytdCapFromPreview.totalHours, locale),
                        cap: String(ytdCapFromPreview.annualCapHours),
                      })}
                    </Body>
                  </Banner>
                ) : ytdCapFromPreview.nearAnnualCap ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('hr.requests.ot.cap.annualNear', {
                        total: formatHoursDecimal(ytdCapFromPreview.totalHours, locale),
                        cap: String(ytdCapFromPreview.annualCapHours),
                        percent: ytdCapFromPreview.percentLabel,
                      })}
                    </Body>
                  </Banner>
                ) : null}
                {otPreview.exceedsMonthlyCap ? (
                  <Banner tone="warn">
                    <Body tone="warning">
                      {t('hr.requests.ot.cap.monthlyExceeded', {
                        total: formatHoursDecimal(otPreview.monthHoursTotal, locale),
                      })}
                    </Body>
                  </Banner>
                ) : null}
                {otPreview.exceedsDailyCap ? (
                  <Banner tone="danger">
                    <Body tone="danger">
                      {t('hr.requests.ot.cap.dailyExceeded', {
                        total: formatHoursDecimal(otPreview.dayHoursTotal, locale),
                      })}
                    </Body>
                  </Banner>
                ) : null}
              </View>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.dayTypeLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {HR_OVERTIME_DAY_TYPES.map((dt) => (
                  <ChoiceChip
                    key={dt}
                    label={t(overtimeDayTypeMessageKey(dt))}
                    selected={otDayType === dt}
                    disabled={busy || isReadOnly}
                    onPress={() => {
                      setOtDayType(dt);
                      setOtDayTypeManual(true);
                      if (!canCreditOvertimeToCompOff(dt)) {
                        setOtCreditToCompOff(false);
                      }
                    }}
                  />
                ))}
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.multiplierHint', {
                  percent: String(HR_OVERTIME_MULTIPLIER_PERCENT[otDayType]),
                })}
              </Text>
            </View>

            <CheckboxRow
              label={t('hr.requests.ot.isNightLabel')}
              checked={otIsNight}
              disabled={busy || isReadOnly}
              onToggle={() => setOtIsNight((prev) => !prev)}
            />

            {canCreditOvertimeToCompOff(otDayType) ? (
              <View style={{ gap: 4 }}>
                <CheckboxRow
                  label={t('hr.requests.ot.creditToCompOffLabel')}
                  checked={otCreditToCompOff}
                  disabled={busy || isReadOnly}
                  onToggle={() => setOtCreditToCompOff((prev) => !prev)}
                />
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.requests.ot.creditToCompOffHint')}
                </Text>
              </View>
            ) : (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.creditToCompOffHint')}
              </Text>
            )}

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.requests.ot.reasonLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.requests.ot.reasonLabel')}
                value={otReason}
                onChangeText={setOtReason}
                maxLength={HR_OVERTIME_NOTE_MAX}
                placeholder={t('hr.requests.ot.reasonPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.background },
                ]}
              />
            </View>

            {!otDraftBuilt.ok ? (
              <Body tone="danger">{t(leaveOtFailureMessageKey(otDraftBuilt.reason))}</Body>
            ) : null}

            {otActionSuccess ? (
              <Banner tone="info">
                <Text style={[styles.body, { color: palette.success, fontWeight: '600' }]}>
                  {otActionSuccess}
                </Text>
                {lastOtSubmit && otSubmitAnnualCap?.exceedsAnnualCap ? (
                  <Body tone="danger">
                    {t('hr.requests.ot.cap.annualExceeded', {
                      total: formatHoursDecimal(otSubmitAnnualCap.totalHours, locale),
                      cap: String(otSubmitAnnualCap.annualCapHours),
                    })}
                  </Body>
                ) : lastOtSubmit && otSubmitAnnualCap?.nearAnnualCap ? (
                  <Body tone="warning">
                    {t('hr.requests.ot.cap.annualNear', {
                      total: formatHoursDecimal(otSubmitAnnualCap.totalHours, locale),
                      cap: String(otSubmitAnnualCap.annualCapHours),
                      percent: otSubmitAnnualCap.percentLabel,
                    })}
                  </Body>
                ) : null}
                {lastOtSubmit?.exceedsMonthlyCap ? (
                  <Body tone="warning">
                    {t('hr.requests.ot.cap.monthlyExceeded', {
                      total: formatHoursDecimal(lastOtSubmit.monthHoursTotal, locale),
                    })}
                  </Body>
                ) : null}
                {lastOtSubmit?.exceedsDailyCap ? (
                  <Body tone="danger">
                    {t('hr.requests.ot.cap.dailyExceeded', {
                      total: formatHoursDecimal(lastOtSubmit.dayHoursTotal, locale),
                    })}
                  </Body>
                ) : null}
              </Banner>
            ) : null}

            {otActionError ? (
              <Banner tone="danger">
                <Body tone="danger">{otActionError}</Body>
              </Banner>
            ) : null}

            <PrimaryButton
              label={
                submittingKind === 'ot'
                  ? t('hr.requests.ot.submitting')
                  : t('hr.requests.ot.submit')
              }
              busy={submittingKind === 'ot'}
              disabled={busy || isReadOnly || isEnded || !otDraftBuilt.ok || otPreviewSyncPending}
              onPress={() => void handleSubmitOvertime()}
            />
          </View>

          <View style={{ gap: 8 }}>
            <SectionHeading>{t('hr.requests.ot.listHeading', { month: otMonth })}</SectionHeading>

            {otListQuery.isPending && !isReadOnly ? (
              <ActivityIndicator accessibilityLabel={t('hr.requests.loading')} />
            ) : otRequests.length === 0 ? (
              <Banner tone="info">
                <Body tone="muted">{t('hr.requests.ot.listEmpty', { month: otMonth })}</Body>
              </Banner>
            ) : (
              otRequests.map((item: HrOvertimeRequestView) => {
                const cancellable = isCancellableRequestStatus(item.status);
                const terminal = item.status === 'cancelled' || item.status === 'rejected';
                const capHours = item.annualCapHours ?? 200;

                return (
                  <View
                    key={item.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.surface },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {`${formatDateShort(item.workDate, locale)} · ${t('hr.requests.ot.hoursUnit', {
                          hours: formatHoursDecimal(item.hours, locale),
                        })}`}
                      </Text>
                      <Badge
                        tone={requestStatusBadgeTone(item.status)}
                        label={t(requestStatusMessageKey(item.status))}
                      />
                    </View>
                    <View style={styles.actionsRow}>
                      <Badge tone="info" label={t(overtimeDayTypeMessageKey(item.dayType))} />
                      {item.isNight ? (
                        <Badge tone="info" label={t('hr.requests.ot.badge.night')} />
                      ) : null}
                      {item.creditToCompOff ? (
                        <Badge tone="success" label={t('hr.requests.ot.badge.compOff')} />
                      ) : null}
                      {!terminal && item.exceedsAnnualCap ? (
                        <Badge
                          tone="danger"
                          label={t('hr.requests.ot.badge.annualExceeded', {
                            cap: String(capHours),
                          })}
                        />
                      ) : !terminal && item.nearAnnualCap ? (
                        <Badge
                          tone="warn"
                          label={t('hr.requests.ot.badge.annualNear', {
                            cap: String(capHours),
                          })}
                        />
                      ) : null}
                      {!terminal && item.exceedsMonthlyCap ? (
                        <Badge tone="warn" label={t('hr.requests.ot.badge.monthlyExceeded')} />
                      ) : null}
                      {!terminal && item.exceedsDailyCap ? (
                        <Badge tone="danger" label={t('hr.requests.ot.badge.dailyExceeded')} />
                      ) : null}
                    </View>
                    {item.reason ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>{item.reason}</Text>
                    ) : null}
                    {item.decisionNote ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.requests.leave.decisionNote', { note: item.decisionNote })}
                      </Text>
                    ) : null}
                    {cancellable ? (
                      <DangerButton
                        label={
                          cancellingId === item.id
                            ? t('hr.requests.ot.cancelling')
                            : t('hr.requests.ot.cancel')
                        }
                        busy={cancellingId === item.id}
                        disabled={busy || isReadOnly}
                        onPress={() => void handleCancelOvertime(item.id)}
                      />
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        </View>
      )}
    </ScrollView>
  );
}
