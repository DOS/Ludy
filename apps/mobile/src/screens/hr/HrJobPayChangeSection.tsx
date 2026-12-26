// SPDX-License-Identifier: AGPL-3.0-only
// Owner/Admin Mobile Job & Pay Changes, Live Before/After Preview (VN + Global),
// Inline Ly 5 Deterministic Risk Checks + Optional Task-Framed Brief, 1-Tap MFA Approve/Reject,
// Scheduled Cancel/Apply Due, and Employee Lifecycle Timeline (Stage 43 S43-4, issue #12521).
// Uses @ludy/client types only, shared minHeight: 48 primitives, strict #1210 Vy-only compliance,
// gcTime: 0, and 5-trigger sensitive cache purge.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, ScrollView, Text, TextInput, View } from 'react-native';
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
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  type HrLocalizationPack,
} from './currency.ts';
import {
  HR_JOB_PAY_CHANGE_GC_TIME_MS,
  HR_JOB_PAY_CHANGE_QUERY_PREFIX,
  hrJobPayChangeDepartmentsQueryKey,
  hrJobPayChangeEmployeesQueryKey,
  hrJobPayChangeListQueryKey,
  hrJobPayChangeLocationsQueryKey,
  hrJobPayChangeQueueLocationsQueryKey,
  purgeJobPayChangeQueriesForTrigger,
  type JobPayChangeCachePurgeTrigger,
} from './hr-query-cache.ts';
import { HrEmployeeTimelineSheet } from './HrEmployeeTimelineSheet.tsx';
import {
  applyDueJobPayChanges,
  approveJobPayChange,
  cancelJobPayChange,
  createJobPayChange,
  loadJobPayChangeDepartments,
  loadJobPayChangeEmployees,
  loadJobPayChangeLocations,
  loadJobPayChanges,
  previewJobPayChange,
  rejectJobPayChange,
  requestJobPayChangeBrief,
} from './job-pay-change-actions.ts';
import {
  buildBeforeAfterComparisonRows,
  buildDeterministicJobPayChangeBrief,
  buildJobPayChangePreviewInput,
  canManageJobPayChanges,
  canSubmitApproveForRole,
  collectJobPayChangeRateLines,
  countJobPayChangesByStatus,
  createEmptyJobPayChangeDraft,
  filterDepartmentsForEntity,
  filterJobPayChanges,
  filterManagerCandidates,
  firstOfNextMonthIso,
  formatJobPayDeltaPct,
  formatJobPayOptionalMoney,
  formatJobPaySignedDelta,
  HR_JOB_PAY_ADDENDUM_NUMBER_MAX,
  HR_JOB_PAY_ADDENDUM_SUMMARY_MAX,
  HR_JOB_PAY_CHANGE_KINDS,
  HR_JOB_PAY_CHANGE_PAY_BASES,
  HR_JOB_PAY_CHANGE_QUEUE_FILTERS,
  HR_JOB_PAY_JOB_TITLE_MAX,
  HR_JOB_PAY_LIST_DEFAULT_LIMIT,
  HR_JOB_PAY_NOTE_MAX,
  HR_JOB_PAY_REASON_CODE_MAX,
  jobPayBasisMessageKey,
  jobPayBriefAiReasonMessageKey,
  jobPayBriefAiReasonTone,
  jobPayChangeFailureMessageKey,
  jobPayChangeKindMessageKey,
  jobPayChangeStatusMessageKey,
  jobPayChangeStatusTone,
  jobPayCheckCodeMessageKey,
  jobPayCheckSeverityMessageKey,
  jobPayCheckSeverityTone,
  jobPayQueueFilterMessageKey,
  jobPayQueueFilterTabLabelKey,
  jobPayRiskFindingMessageKey,
  resetJobPayChangeDraftAfterCreate,
  shouldBumpMutationEpochForPurgeTrigger,
  shouldFallbackToDeterministicJobPayBrief,
  type HrJobPayChangeBriefResult,
  type HrJobPayChangeListResult,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeQueueFilter,
  type HrJobPayChangeView,
  type HrJobPayDepartmentListResult,
  type HrJobPayEmployeeListResult,
  type HrJobPayWorkLocationListResult,
  type JobPayChangeDraftForm,
  type JobPayChangeFailureReason,
} from './job-pay-change-model.ts';
import { vietnamTodayDate } from './model.ts';

export interface HrJobPayChangeSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  selfEmployeeId?: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isActive: boolean;
  isReadOnly: boolean;
  focusedFilter?: 'pending_approval' | 'scheduled' | null;
  focusSignal?: number;
  refreshSignal?: number;
  onDecided?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrJobPayChangeSection(props: HrJobPayChangeSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    selfEmployeeId = null,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isActive,
    isReadOnly,
    focusedFilter = null,
    focusSignal = 0,
    refreshSignal = 0,
    onDecided,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canManage = canManageJobPayChanges(role);
  const currency = resolveHrCurrency(baseCurrency);
  const resolvedPack = resolveHrLocalizationPack(localizationPack);
  const todayIso = vietnamTodayDate();

  const [queueFilter, setQueueFilter] = useState<HrJobPayChangeQueueFilter>(
    focusedFilter ?? 'pending_approval',
  );
  const [selectedEmployeeId, setSelectedEmployeeId] = useState('');
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [managerSearch, setManagerSearch] = useState('');
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<JobPayChangeDraftForm>(() =>
    createEmptyJobPayChangeDraft('', firstOfNextMonthIso(todayIso)),
  );

  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewResult, setPreviewResult] = useState<HrJobPayChangePreviewResult | null>(null);
  const [draftBriefBusy, setDraftBriefBusy] = useState(false);
  const [draftBrief, setDraftBrief] = useState<HrJobPayChangeBriefResult | null>(null);

  const [submittingCreate, setSubmittingCreate] = useState(false);
  const [busyChangeId, setBusyChangeId] = useState<string | null>(null);
  const [rejectingChangeId, setRejectingChangeId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState('');
  const [savedBriefs, setSavedBriefs] = useState<Record<string, HrJobPayChangeBriefResult>>({});
  const [briefLoadingChangeId, setBriefLoadingChangeId] = useState<string | null>(null);

  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState === 'active');

  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const draftVersionRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const lastRefreshSignalRef = useRef(refreshSignal);
  const revokedNotifiedRef = useRef<string | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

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

  const isRequestFresh = useCallback(
    (expectedEpoch: number, expectedScope: string): boolean =>
      mountedRef.current &&
      requestEpochRef.current === expectedEpoch &&
      scopeRef.current === expectedScope &&
      isTenantScopeCurrent(),
    [isTenantScopeCurrent],
  );

  const isMutationFresh = useCallback(
    (expectedMutationEpoch: number, expectedScope: string): boolean =>
      mountedRef.current &&
      mutationEpochRef.current === expectedMutationEpoch &&
      scopeRef.current === expectedScope &&
      isTenantScopeCurrent(),
    [isTenantScopeCurrent],
  );

  const notifyScopeRevokedOnce = useCallback(
    (reason: 'module-disabled' | 'auth') => {
      const token = `${scopeRef.current}:${reason}`;
      if (revokedNotifiedRef.current === token) return;
      revokedNotifiedRef.current = token;
      onScopeRevoked?.(reason);
    },
    [onScopeRevoked],
  );

  const invalidateStage43Queries = useCallback(() => {
    void qc.invalidateQueries({
      queryKey: [...HR_JOB_PAY_CHANGE_QUERY_PREFIX, 'list', serverUrl, orgSlug],
    });
    void qc.invalidateQueries({
      queryKey: [...HR_JOB_PAY_CHANGE_QUERY_PREFIX, 'timeline', serverUrl, orgSlug],
    });
  }, [qc, serverUrl, orgSlug]);

  const wipeVolatileStateAndPurge = useCallback(
    (trigger: JobPayChangeCachePurgeTrigger) => {
      requestEpochRef.current += 1;
      draftVersionRef.current += 1;
      purgeJobPayChangeQueriesForTrigger(qc, trigger);
      setPreviewBusy(false);
      setPreviewResult(null);
      setDraftBriefBusy(false);
      setDraftBrief(null);
      setRejectingChangeId(null);
      setRejectNote('');
      setSavedBriefs({});
      setBriefLoadingChangeId(null);
      setTimelineOpen(false);
      if (shouldBumpMutationEpochForPurgeTrigger(trigger)) {
        mutationEpochRef.current += 1;
        setSubmittingCreate(false);
        setBusyChangeId(null);
        setVerifyingMfa(false);
        setMfaFeedback(null);
        setNeedsMfa(false);
      }
      if (trigger === 'org-switch' || trigger === 'session-inactive' || trigger === 'lock') {
        setSelectedEmployeeId('');
        setEmployeeSearch('');
        setManagerSearch('');
        setFormOpen(false);
        setDraft(createEmptyJobPayChangeDraft('', firstOfNextMonthIso(vietnamTodayDate())));
        setActionSuccess(null);
        setActionError(null);
      }
    },
    [qc],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestEpochRef.current += 1;
      mutationEpochRef.current += 1;
      purgeJobPayChangeQueriesForTrigger(qc, 'tab-leave');
    };
  }, [qc]);

  // Trigger 1: org-switch
  useEffect(() => {
    revokedNotifiedRef.current = null;
    wipeVolatileStateAndPurge('org-switch');
  }, [serverUrl, orgSlug, userId, wipeVolatileStateAndPurge]);

  // Trigger 2: tab-leave (or unauthorized)
  useEffect(() => {
    if (!isActive || !canManage) {
      wipeVolatileStateAndPurge('tab-leave');
    }
  }, [isActive, canManage, wipeVolatileStateAndPurge]);

  // Trigger 3: app-background
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'background' || nextState === 'inactive') {
        setIsAppActive(false);
        wipeVolatileStateAndPurge('app-background');
      } else if (nextState === 'active') {
        setIsAppActive(true);
      }
    });
    return () => subscription.remove();
  }, [wipeVolatileStateAndPurge]);

  // Trigger 4 & 5: lock / session-inactive
  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      if (cur.status === 'locked') {
        wipeVolatileStateAndPurge('lock');
        return;
      }
      if (!isTenantScopeCurrent()) {
        wipeVolatileStateAndPurge('session-inactive');
      }
    });
  }, [isTenantScopeCurrent, wipeVolatileStateAndPurge]);

  useEffect(() => {
    if (focusedFilter) {
      setQueueFilter(focusedFilter);
    }
  }, [focusedFilter, focusSignal]);

  const serverStatusFilter = queueFilter === 'all' ? undefined : queueFilter;

  const changesQuery = useQuery<
    HrJobPayChangeListResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeListQueryKey(serverUrl, orgSlug, userId, queueFilter),
    queryFn: async ({ signal }) => {
      const outcome = await loadJobPayChanges(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
        serverStatusFilter ? { status: serverStatusFilter } : undefined,
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && canManage,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const employeesQuery = useQuery<
    HrJobPayEmployeeListResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeEmployeesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadJobPayChangeEmployees(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && canManage,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const allChanges = useMemo(() => changesQuery.data?.items ?? [], [changesQuery.data?.items]);

  const hasDepartmentRefInQueue = useMemo(
    () => allChanges.some((c) => Boolean(c.newDepartmentId || c.previousDepartmentId)),
    [allChanges],
  );
  const queueLocationEntityIds = useMemo(() => {
    const ids = new Set<string>();
    for (const c of allChanges) {
      if ((c.newHomeLocationId || c.previousHomeLocationId) && c.legalEntityId) {
        ids.add(c.legalEntityId);
      }
    }
    return Array.from(ids).sort();
  }, [allChanges]);
  const queueLocationEntityIdsKey = queueLocationEntityIds.join(',');

  const departmentsQuery = useQuery<
    HrJobPayDepartmentListResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeDepartmentsQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      const outcome = await loadJobPayChangeDepartments(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActive &&
      isAppActive &&
      canManage &&
      (formOpen || hasDepartmentRefInQueue),
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const employees = employeesQuery.data ?? [];
  const selectedEmployee = useMemo(
    () => employees.find((emp) => emp.id === selectedEmployeeId) ?? null,
    [employees, selectedEmployeeId],
  );
  const isSelectedEmployeeEnded = selectedEmployee?.status === 'ended';
  const targetLegalEntityId = selectedEmployee?.legalEntityId ?? null;

  const locationsQuery = useQuery<
    HrJobPayWorkLocationListResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeLocationsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      targetLegalEntityId ?? '',
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadJobPayChangeLocations(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
        targetLegalEntityId,
        false,
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && isAppActive && canManage && formOpen,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const queueLocationsQuery = useQuery<
    Array<{ id: string; name: string }>,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeQueueLocationsQueryKey(
      serverUrl,
      orgSlug,
      userId,
      queueLocationEntityIdsKey,
    ),
    queryFn: async ({ signal }) => {
      const results = await Promise.all(
        queueLocationEntityIds.map((entityId) =>
          loadJobPayChangeLocations(
            {
              client,
              isOffline: isReadOnly,
              onKernelError: (err) => void session.reportKernelError(err),
            },
            role,
            entityId,
            true,
          ),
        ),
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      const resolved: Array<{ id: string; name: string }> = [];
      for (const outcome of results) {
        if (outcome.ok) {
          for (const loc of outcome.value.locations) {
            resolved.push({ id: loc.id, name: loc.name });
          }
        }
      }
      return resolved;
    },
    enabled:
      !isReadOnly &&
      isActive &&
      isAppActive &&
      canManage &&
      queueLocationEntityIds.length > 0,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const timelineChangesEnabled = timelineOpen && selectedEmployeeId.trim().length > 0;

  const timelineChangesQuery = useQuery<
    HrJobPayChangeListResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: hrJobPayChangeListQueryKey(
      serverUrl,
      orgSlug,
      userId,
      'employee-all',
      selectedEmployeeId,
    ),
    queryFn: async ({ signal }) => {
      const outcome = await loadJobPayChanges(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        role,
        { employeeId: selectedEmployeeId, limit: HR_JOB_PAY_LIST_DEFAULT_LIMIT },
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly && isActive && isAppActive && canManage && timelineChangesEnabled,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const { refetch: refetchChanges } = changesQuery;
  const { refetch: refetchEmployees } = employeesQuery;

  useEffect(() => {
    if (refreshSignal === lastRefreshSignalRef.current) return;
    lastRefreshSignalRef.current = refreshSignal;
    if (refreshSignal > 0 && !isReadOnly && isActive && isAppActive && canManage) {
      void refetchChanges();
      void refetchEmployees();
    }
  }, [refreshSignal, isReadOnly, isActive, isAppActive, canManage, refetchChanges, refetchEmployees]);

  const selectableEmployees = useMemo(() => {
    const active = employees.filter((emp) => emp.status === 'active');
    const ended = employees.filter((emp) => emp.status !== 'active');
    return [...active, ...ended];
  }, [employees]);
  const departments = departmentsQuery.data ?? [];
  const formDepartments = useMemo(
    () => filterDepartmentsForEntity(departments, targetLegalEntityId),
    [departments, targetLegalEntityId],
  );
  const locations = locationsQuery.data?.locations ?? [];
  const queueLocations = queueLocationsQuery.data ?? [];
  const isEmployeesStaleError =
    employeesQuery.isError && employeesQuery.error.message === 'stale-session';
  const employeesErrorReason =
    employeesQuery.isError && !isEmployeesStaleError
      ? (employeesQuery.error.reason ?? 'refused')
      : null;
  const departmentsLoadFailed =
    departmentsQuery.isError && departmentsQuery.error.message !== 'stale-session';
  const locationsLoadFailed =
    locationsQuery.isError && locationsQuery.error.message !== 'stale-session';
  const timelineEmployeeChanges = timelineChangesQuery.data?.items ?? [];
  const isTimelineScheduledStaleError =
    timelineChangesEnabled &&
    timelineChangesQuery.isError &&
    timelineChangesQuery.error.message === 'stale-session';
  const timelineScheduledErrorReason =
    timelineChangesEnabled &&
    timelineChangesQuery.isError &&
    !isTimelineScheduledStaleError
      ? (timelineChangesQuery.error.reason ?? 'refused')
      : null;

  const employeeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const emp of employees) {
      map.set(emp.id, emp.displayName);
    }
    return map;
  }, [employees]);

  const departmentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const dept of departments) {
      map.set(dept.id, dept.name);
    }
    return map;
  }, [departments]);

  const locationNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const loc of queueLocations) {
      map.set(loc.id, loc.name);
    }
    for (const loc of locations) {
      map.set(loc.id, loc.name);
    }
    return map;
  }, [queueLocations, locations]);

  const filteredEmployees = useMemo(() => {
    const query = employeeSearch.trim().toLowerCase();
    const matched = query
      ? selectableEmployees.filter((emp) => emp.displayName.toLowerCase().includes(query))
      : selectableEmployees;
    const sliced = matched.slice(0, 20);
    if (selectedEmployeeId && !sliced.some((emp) => emp.id === selectedEmployeeId)) {
      const selected = selectableEmployees.find((emp) => emp.id === selectedEmployeeId);
      if (selected) return [selected, ...sliced];
    }
    return sliced;
  }, [selectableEmployees, employeeSearch, selectedEmployeeId]);

  const filteredManagers = useMemo(
    () =>
      filterManagerCandidates(
        employees,
        draft.employeeId,
        managerSearch,
        draft.newManagerEmployeeId,
        20,
      ),
    [employees, draft.employeeId, draft.newManagerEmployeeId, managerSearch],
  );

  const draftEmployeeName =
    employeeNameById.get(draft.employeeId) ?? selectedEmployee?.displayName ?? null;

  const queueCounts = useMemo(() => countJobPayChangesByStatus(allChanges), [allChanges]);
  const visibleChanges = useMemo(
    () => filterJobPayChanges(allChanges, queueFilter),
    [allChanges, queueFilter],
  );

  const handleSelectEmployee = useCallback(
    (employeeId: string) => {
      if (submittingCreate) return;
      draftVersionRef.current += 1;
      setSelectedEmployeeId(employeeId);
      const nextTarget = employees.find((emp) => emp.id === employeeId) ?? null;
      setDraft((prev) => {
        const prevTarget = employees.find((emp) => emp.id === prev.employeeId) ?? null;
        const entityChanged =
          (prevTarget?.legalEntityId ?? null) !== (nextTarget?.legalEntityId ?? null);
        const currentManager = prev.newManagerEmployeeId
          ? (employees.find((emp) => emp.id === prev.newManagerEmployeeId) ?? null)
          : null;
        const managerInvalidForNext =
          entityChanged ||
          prev.newManagerEmployeeId === employeeId ||
          Boolean(
            nextTarget?.legalEntityId &&
              currentManager?.legalEntityId &&
              currentManager.legalEntityId !== nextTarget.legalEntityId,
          );
        return {
          ...prev,
          employeeId,
          newDepartmentId: entityChanged ? '' : prev.newDepartmentId,
          newHomeLocationId: entityChanged ? '' : prev.newHomeLocationId,
          newManagerEmployeeId: managerInvalidForNext ? '' : prev.newManagerEmployeeId,
        };
      });
      setPreviewBusy(false);
      setDraftBriefBusy(false);
      setPreviewResult(null);
      setDraftBrief(null);
      setActionError(null);
      setActionSuccess(null);
    },
    [submittingCreate, employees],
  );

  const updateDraft = useCallback(
    (patch: Partial<JobPayChangeDraftForm>) => {
      if (submittingCreate) return;
      draftVersionRef.current += 1;
      setDraft((prev) => ({ ...prev, ...patch }));
      setPreviewBusy(false);
      setDraftBriefBusy(false);
      setPreviewResult(null);
      setDraftBrief(null);
    },
    [submittingCreate],
  );

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !canManage) return;
    setActionError(null);
    setActionSuccess(null);
    void refetchChanges();
    void refetchEmployees();
  }, [isReadOnly, canManage, refetchChanges, refetchEmployees]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa) return;
    const mutationEpoch = mutationEpochRef.current;
    const scope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!isMutationFresh(mutationEpoch, scope)) return;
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
      setNeedsMfa(false);
      setActionError(null);
      void refetchChanges();
      void refetchEmployees();
    } finally {
      if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, isMutationFresh, refetchChanges, refetchEmployees]);

  const handlePreviewDraft = useCallback(async () => {
    if (isReadOnly || previewBusy || submittingCreate) return;
    const epoch = requestEpochRef.current;
    const draftVersion = draftVersionRef.current;
    const scope = scopeRef.current;
    setPreviewBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await previewJobPayChange(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        draft,
        role,
        locale,
        currency,
      );
      if (!isRequestFresh(epoch, scope) || draftVersionRef.current !== draftVersion) return;
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfa(true);
        } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
        return;
      }
      setPreviewResult(outcome.value);
    } finally {
      if (
        mountedRef.current &&
        requestEpochRef.current === epoch &&
        draftVersionRef.current === draftVersion
      ) {
        setPreviewBusy(false);
      }
    }
  }, [
    isReadOnly,
    previewBusy,
    submittingCreate,
    client,
    draft,
    role,
    locale,
    currency,
    isRequestFresh,
    notifyScopeRevokedOnce,
  ]);

  const handleRunDraftBrief = useCallback(
    async (checksOnly: boolean) => {
      if (isReadOnly || draftBriefBusy || submittingCreate) return;
      const built = buildJobPayChangePreviewInput(draft, locale, currency);
      if (!built.ok) {
        setActionError(t(jobPayChangeFailureMessageKey(built.reason)));
        return;
      }
      const epoch = requestEpochRef.current;
      const draftVersion = draftVersionRef.current;
      const scope = scopeRef.current;
      setDraftBriefBusy(true);
      setActionError(null);
      try {
        const outcome = await requestJobPayChangeBrief(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { draft: built.payload, lang: locale, checksOnly },
          role,
        );
        if (!isRequestFresh(epoch, scope) || draftVersionRef.current !== draftVersion) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
            setActionError(t('stepUp.kernelMfaPrompt'));
            return;
          }
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          }
          if (previewResult && shouldFallbackToDeterministicJobPayBrief(outcome.reason)) {
            const fallbackReason =
              outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
            setDraftBrief(buildDeterministicJobPayChangeBrief(previewResult, locale, fallbackReason));
            return;
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        setDraftBrief(outcome.value);
      } finally {
        if (
          mountedRef.current &&
          requestEpochRef.current === epoch &&
          draftVersionRef.current === draftVersion
        ) {
          setDraftBriefBusy(false);
        }
      }
    },
    [
      isReadOnly,
      draftBriefBusy,
      submittingCreate,
      draft,
      client,
      locale,
      currency,
      role,
      isRequestFresh,
      notifyScopeRevokedOnce,
      previewResult,
    ],
  );

  const handleRunSavedChangeBrief = useCallback(
    async (change: HrJobPayChangeView, checksOnly: boolean) => {
      if (isReadOnly || briefLoadingChangeId !== null) return;
      const epoch = requestEpochRef.current;
      const scope = scopeRef.current;
      setBriefLoadingChangeId(change.id);
      setActionError(null);
      try {
        const outcome = await requestJobPayChangeBrief(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { changeId: change.id, lang: locale, checksOnly },
          role,
        );
        if (!isRequestFresh(epoch, scope)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
          } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        setSavedBriefs((prev) => ({ ...prev, [change.id]: outcome.value }));
      } finally {
        if (mountedRef.current && requestEpochRef.current === epoch) {
          setBriefLoadingChangeId(null);
        }
      }
    },
    [isReadOnly, briefLoadingChangeId, client, locale, role, isRequestFresh, notifyScopeRevokedOnce],
  );

  const handleSubmitCreate = useCallback(async () => {
    if (isReadOnly || submittingCreate) return;
    const mutationEpoch = mutationEpochRef.current;
    const scope = scopeRef.current;
    setSubmittingCreate(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await createJobPayChange(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        draft,
        role,
        locale,
        currency,
      );
      if (!isMutationFresh(mutationEpoch, scope)) return;
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfa(true);
        } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
        return;
      }
      setActionSuccess(t('hr.jobPay.form.createdSuccess'));
      draftVersionRef.current += 1;
      setFormOpen(false);
      setManagerSearch('');
      setPreviewBusy(false);
      setDraftBriefBusy(false);
      setPreviewResult(null);
      setDraftBrief(null);
      setDraft((prev) => resetJobPayChangeDraftAfterCreate(prev, firstOfNextMonthIso(todayIso)));
      setQueueFilter('pending_approval');
      invalidateStage43Queries();
      onDecided?.();
    } finally {
      if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
        setSubmittingCreate(false);
      }
    }
  }, [
    isReadOnly,
    submittingCreate,
    client,
    draft,
    role,
    locale,
    currency,
    isMutationFresh,
    notifyScopeRevokedOnce,
    todayIso,
    invalidateStage43Queries,
    onDecided,
  ]);

  const handleApproveChange = useCallback(
    async (change: HrJobPayChangeView) => {
      if (isReadOnly || busyChangeId !== null) return;
      const mutationEpoch = mutationEpochRef.current;
      const scope = scopeRef.current;
      setBusyChangeId(change.id);
      setActionError(null);
      setActionSuccess(null);
      setMfaFeedback(null);
      try {
        let outcome = await approveJobPayChange(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { changeId: change.id },
          role,
        );
        if (!isMutationFresh(mutationEpoch, scope)) return;

        if (!outcome.ok && outcome.reason === 'kernel-step-up') {
          const mfa = await session.stepUpMfa();
          if (!isMutationFresh(mutationEpoch, scope)) return;
          if (!mfa.ok) {
            setNeedsMfa(true);
            setMfaFeedback(
              mfa.reason === 'cancelled'
                ? t('stepUp.mfaCancelled')
                : mfa.reason === 'account-mismatch'
                  ? t('stepUp.accountMismatch')
                  : t('stepUp.mfaFailed'),
            );
            return;
          }
          outcome = await approveJobPayChange(
            {
              client,
              isOffline: isReadOnly,
              onKernelError: (err) => void session.reportKernelError(err),
            },
            { changeId: change.id },
            role,
          );
          if (!isMutationFresh(mutationEpoch, scope)) return;
        }

        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
          } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          } else if (
            outcome.reason === 'not-pending' ||
            outcome.reason === 'terminal-status' ||
            outcome.reason === 'not-found'
          ) {
            invalidateStage43Queries();
            onDecided?.();
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        setNeedsMfa(false);
        setActionSuccess(
          outcome.value.status === 'scheduled'
            ? t('hr.jobPay.actions.approvedScheduledSuccess')
            : t('hr.jobPay.actions.approvedSuccess'),
        );
        invalidateStage43Queries();
        onDecided?.();
      } finally {
        if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
          setBusyChangeId(null);
        }
      }
    },
    [
      isReadOnly,
      busyChangeId,
      client,
      role,
      isMutationFresh,
      notifyScopeRevokedOnce,
      invalidateStage43Queries,
      onDecided,
    ],
  );

  const handleConfirmReject = useCallback(
    async (change: HrJobPayChangeView) => {
      if (isReadOnly || busyChangeId !== null) return;
      const mutationEpoch = mutationEpochRef.current;
      const scope = scopeRef.current;
      setBusyChangeId(change.id);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await rejectJobPayChange(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { changeId: change.id, decisionNote: rejectNote },
          role,
        );
        if (!isMutationFresh(mutationEpoch, scope)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
          } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          } else if (
            outcome.reason === 'not-pending' ||
            outcome.reason === 'terminal-status' ||
            outcome.reason === 'not-found'
          ) {
            setRejectingChangeId(null);
            setRejectNote('');
            invalidateStage43Queries();
            onDecided?.();
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        setRejectingChangeId(null);
        setRejectNote('');
        setActionSuccess(t('hr.jobPay.actions.rejectedSuccess'));
        invalidateStage43Queries();
        onDecided?.();
      } finally {
        if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
          setBusyChangeId(null);
        }
      }
    },
    [
      isReadOnly,
      busyChangeId,
      client,
      rejectNote,
      role,
      isMutationFresh,
      notifyScopeRevokedOnce,
      invalidateStage43Queries,
      onDecided,
    ],
  );

  const handleCancelScheduled = useCallback(
    async (change: HrJobPayChangeView) => {
      if (isReadOnly || busyChangeId !== null) return;
      const mutationEpoch = mutationEpochRef.current;
      const scope = scopeRef.current;
      setBusyChangeId(change.id);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await cancelJobPayChange(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          { changeId: change.id },
          role,
        );
        if (!isMutationFresh(mutationEpoch, scope)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
          } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          } else if (
            outcome.reason === 'not-pending' ||
            outcome.reason === 'terminal-status' ||
            outcome.reason === 'not-found'
          ) {
            invalidateStage43Queries();
            onDecided?.();
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        setActionSuccess(t('hr.jobPay.actions.cancelledSuccess'));
        invalidateStage43Queries();
        onDecided?.();
      } finally {
        if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
          setBusyChangeId(null);
        }
      }
    },
    [
      isReadOnly,
      busyChangeId,
      client,
      role,
      isMutationFresh,
      notifyScopeRevokedOnce,
      invalidateStage43Queries,
      onDecided,
    ],
  );

  const handleApplyDueScheduled = useCallback(
    async (change: HrJobPayChangeView) => {
      if (isReadOnly || busyChangeId !== null) return;
      const mutationEpoch = mutationEpochRef.current;
      const scope = scopeRef.current;
      setBusyChangeId(change.id);
      setActionError(null);
      setActionSuccess(null);
      try {
        const outcome = await applyDueJobPayChanges(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
          },
          role,
          { changeId: change.id },
        );
        if (!isMutationFresh(mutationEpoch, scope)) return;
        if (!outcome.ok) {
          if (outcome.reason === 'kernel-step-up') {
            setNeedsMfa(true);
          } else if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            notifyScopeRevokedOnce(outcome.reason);
          } else if (
            outcome.reason === 'not-pending' ||
            outcome.reason === 'terminal-status' ||
            outcome.reason === 'not-found'
          ) {
            invalidateStage43Queries();
            onDecided?.();
          }
          setActionError(t(jobPayChangeFailureMessageKey(outcome.reason)));
          return;
        }
        if (outcome.value.appliedCount > 0) {
          setActionSuccess(
            t('hr.jobPay.actions.appliedSuccess', {
              count: String(outcome.value.appliedCount),
            }),
          );
        } else if (outcome.value.skippedConflictCount > 0) {
          setActionError(
            t('hr.jobPay.actions.appliedSkipped', {
              count: String(outcome.value.skippedConflictCount),
            }),
          );
        } else {
          setActionError(t('hr.jobPay.error.terminalStatus'));
        }
        invalidateStage43Queries();
        onDecided?.();
      } finally {
        if (mountedRef.current && mutationEpochRef.current === mutationEpoch) {
          setBusyChangeId(null);
        }
      }
    },
    [
      isReadOnly,
      busyChangeId,
      client,
      role,
      isMutationFresh,
      notifyScopeRevokedOnce,
      invalidateStage43Queries,
      onDecided,
    ],
  );

  if (!canManage) {
    return null;
  }

  const isStaleListError =
    changesQuery.isError && changesQuery.error.message === 'stale-session';
  const listErrorReason =
    changesQuery.isError && !isStaleListError ? (changesQuery.error.reason ?? 'refused') : null;

  const renderBriefCard = (brief: HrJobPayChangeBriefResult) => (
    <View
      accessibilityLiveRegion="polite"
      style={[
        styles.card,
        { borderColor: palette.primary, backgroundColor: palette.background, gap: 8 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {t('hr.jobPay.ly.title')}
        </Text>
        <Badge
          tone={jobPayBriefAiReasonTone(brief.ai.reason)}
          label={t(jobPayBriefAiReasonMessageKey(brief.ai.reason))}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t('hr.jobPay.ly.zeroCostBadge')} />
        {brief.ai.ok ? <Badge tone="warn" label={t('hr.jobPay.ly.taintedBadge')} /> : null}
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.jobPay.ly.humanApprovalNotice')}
      </Text>

      <Body>{brief.summary}</Body>

      <View style={{ gap: 6 }}>
        {brief.checks.map((check) => (
          <View
            key={check.code}
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface, gap: 4 },
            ]}
          >
            <View style={styles.row}>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                {t(jobPayCheckCodeMessageKey(check.code))}
              </Text>
              <Badge
                tone={jobPayCheckSeverityTone(check.severity)}
                label={t(jobPayCheckSeverityMessageKey(check.severity))}
              />
            </View>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {locale === 'vi' ? check.summaryVi : check.summaryEn}
            </Text>
          </View>
        ))}
      </View>

      {brief.highlights.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('hr.jobPay.ly.highlightsTitle')}
          </Text>
          {brief.highlights.map((line, idx) => (
            <Text key={`hl:${idx}`} style={[styles.body, { color: palette.text }]}>
              {`• ${line}`}
            </Text>
          ))}
        </View>
      ) : null}

      {brief.nextActions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('hr.jobPay.ly.nextActionsTitle')}
          </Text>
          {brief.nextActions.map((line, idx) => (
            <Text key={`act:${idx}`} style={[styles.body, { color: palette.text }]}>
              {`• ${line}`}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );

  const previewRows = previewResult
    ? buildBeforeAfterComparisonRows(previewResult, locale, currency)
    : [];
  const previewDeltaPct = previewResult
    ? formatJobPayDeltaPct(previewResult.payDeltaPct, locale)
    : null;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.jobPay.title')}</SectionHeading>
          <Body tone="muted">{t('hr.jobPay.subtitle')}</Body>
        </View>
        <SecondaryButton
          label={t('hr.jobPay.refresh')}
          disabled={isReadOnly || changesQuery.isFetching}
          onPress={handleRefresh}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge
          tone="info"
          label={
            isGlobalHrPack(resolvedPack)
              ? t('hr.jobPay.preview.packGlobal', { currency })
              : t('hr.jobPay.preview.packVn', { currency })
          }
        />
        <PrimaryButton
          label={formOpen ? t('hr.jobPay.form.closeBtn') : t('hr.jobPay.form.openBtn')}
          disabled={isReadOnly || submittingCreate || (!formOpen && isSelectedEmployeeEnded)}
          onPress={() => {
            if (submittingCreate || (!formOpen && isSelectedEmployeeEnded)) return;
            setFormOpen((prev) => !prev);
            setActionError(null);
            setActionSuccess(null);
          }}
        />
      </View>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.jobPay.offlineNotice')}</Body>
        </Banner>
      ) : null}

      {actionSuccess ? (
        <Banner tone="info">
          <Body>{actionSuccess}</Body>
        </Banner>
      ) : null}

      {needsMfa || listErrorReason === 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            disabled={isReadOnly}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : null}

      {actionError ? (
        <Banner tone="danger">
          <Body tone="danger">{actionError}</Body>
        </Banner>
      ) : null}

      {/* Employee Selector + Timeline Trigger */}
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
        ]}
      >
        <Text style={[styles.cardTitle, { color: palette.text }]}>
          {t('hr.jobPay.employeePicker.title')}
        </Text>

        <TextInput
          accessibilityLabel={t('hr.jobPay.employeePicker.searchLabel')}
          value={employeeSearch}
          editable={!submittingCreate}
          onChangeText={setEmployeeSearch}
          placeholder={t('hr.jobPay.employeePicker.searchPlaceholder')}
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

        {isReadOnly ? null : employeesQuery.isPending && employeesQuery.isFetching ? (
          <View style={{ paddingVertical: 8, alignItems: 'center', gap: 6 }}>
            <ActivityIndicator accessibilityLabel={t('hr.jobPay.employeePicker.loading')} />
            <Body tone="muted">{t('hr.jobPay.employeePicker.loading')}</Body>
          </View>
        ) : employeesErrorReason && employeesErrorReason !== 'kernel-step-up' ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.jobPay.employeePicker.loadError')}</Body>
            <SecondaryButton label={t('home.retry')} onPress={() => void refetchEmployees()} />
          </Banner>
        ) : filteredEmployees.length === 0 ? (
          <Body tone="muted">{t('hr.jobPay.employeePicker.empty')}</Body>
        ) : (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={styles.actionsRow}
          >
            {filteredEmployees.map((emp) => (
              <ChoiceChip
                key={emp.id}
                label={
                  emp.status === 'ended'
                    ? t('hr.jobPay.employeePicker.endedLabel', { name: emp.displayName })
                    : emp.displayName
                }
                selected={selectedEmployeeId === emp.id}
                disabled={submittingCreate}
                onPress={() => handleSelectEmployee(emp.id)}
              />
            ))}
          </ScrollView>
        )}

        {employees.length >= 500 ? (
          <Body tone="muted">{t('hr.jobPay.employeePicker.truncatedHint')}</Body>
        ) : null}

        {selectedEmployee ? (
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={
                timelineOpen
                  ? t('hr.jobPay.employeePicker.hideTimeline')
                  : t('hr.jobPay.employeePicker.openTimeline')
              }
              expanded={timelineOpen}
              disabled={isReadOnly}
              onPress={() => setTimelineOpen((prev) => !prev)}
            />
          </View>
        ) : null}
      </View>

      {timelineOpen && selectedEmployee ? (
        <HrEmployeeTimelineSheet
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          baseCurrency={currency}
          employeeId={selectedEmployee.id}
          employeeName={selectedEmployee.displayName}
          allowSalary={canManage}
          isActive={isActive && isAppActive && timelineOpen}
          isReadOnly={isReadOnly}
          upcomingScheduledChanges={timelineEmployeeChanges}
          knownChanges={timelineEmployeeChanges}
          upcomingScheduledErrorReason={timelineScheduledErrorReason}
          onRetryUpcomingScheduled={() => void timelineChangesQuery.refetch()}
          busyChangeId={busyChangeId}
          onCancelScheduled={(change) => void handleCancelScheduled(change)}
          onApplyDueScheduled={(change) => void handleApplyDueScheduled(change)}
          onClose={() => setTimelineOpen(false)}
          onScopeRevoked={notifyScopeRevokedOnce}
        />
      ) : null}

      {/* 1-Tap Job & Pay Change Creation Form */}
      {formOpen ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.primary, backgroundColor: palette.background, gap: 10 },
          ]}
        >
          <SectionHeading>{t('hr.jobPay.form.title')}</SectionHeading>
          {draftEmployeeName ? (
            <Body tone="muted">{t('hr.jobPay.form.forEmployee', { name: draftEmployeeName })}</Body>
          ) : null}
          {isSelectedEmployeeEnded ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.jobPay.form.endedEmployeeNotice')}</Body>
            </Banner>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.kindLabel')}
          </Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={styles.actionsRow}
          >
            {HR_JOB_PAY_CHANGE_KINDS.map((kind) => (
              <ChoiceChip
                key={kind}
                label={t(jobPayChangeKindMessageKey(kind))}
                selected={draft.changeKind === kind}
                disabled={submittingCreate}
                onPress={() => updateDraft({ changeKind: kind })}
              />
            ))}
          </ScrollView>

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.effectiveOnLabel')}
          </Text>
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('hr.jobPay.form.presetToday')}
              selected={draft.effectiveOn === todayIso}
              disabled={submittingCreate}
              onPress={() => updateDraft({ effectiveOn: todayIso })}
            />
            <ChoiceChip
              label={t('hr.jobPay.form.presetFirstNextMonth')}
              selected={draft.effectiveOn === firstOfNextMonthIso(todayIso)}
              disabled={submittingCreate}
              onPress={() => updateDraft({ effectiveOn: firstOfNextMonthIso(todayIso) })}
            />
          </View>
          <TextInput
            accessibilityLabel={t('hr.jobPay.form.effectiveOnLabel')}
            value={draft.effectiveOn}
            editable={!submittingCreate}
            onChangeText={(next) => updateDraft({ effectiveOn: next })}
            placeholder={t('hr.jobPay.form.effectiveOnPlaceholder')}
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

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.newJobTitleLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('hr.jobPay.form.newJobTitleLabel')}
            value={draft.newJobTitle}
            editable={!submittingCreate}
            onChangeText={(next) => updateDraft({ newJobTitle: next })}
            maxLength={HR_JOB_PAY_JOB_TITLE_MAX}
            placeholder={t('hr.jobPay.form.newJobTitlePlaceholder')}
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

          {departmentsLoadFailed ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.jobPay.form.departmentLoadError')}</Body>
              <SecondaryButton
                label={t('home.retry')}
                onPress={() => void departmentsQuery.refetch()}
              />
            </Banner>
          ) : formDepartments.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.departmentLabel')}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                <ChoiceChip
                  label={t('hr.jobPay.form.keepCurrent')}
                  selected={draft.newDepartmentId === ''}
                  disabled={submittingCreate}
                  onPress={() => updateDraft({ newDepartmentId: '' })}
                />
                {formDepartments.map((dept) => (
                  <ChoiceChip
                    key={dept.id}
                    label={dept.name}
                    selected={draft.newDepartmentId === dept.id}
                    disabled={submittingCreate}
                    onPress={() => updateDraft({ newDepartmentId: dept.id })}
                  />
                ))}
              </ScrollView>
            </View>
          ) : null}

          {locationsLoadFailed ? (
            <Banner tone="warn">
              <Body tone="warning">{t('hr.jobPay.form.locationLoadError')}</Body>
              <SecondaryButton
                label={t('home.retry')}
                onPress={() => void locationsQuery.refetch()}
              />
            </Banner>
          ) : locations.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.locationLabel')}
              </Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                <ChoiceChip
                  label={t('hr.jobPay.form.keepCurrent')}
                  selected={draft.newHomeLocationId === ''}
                  disabled={submittingCreate}
                  onPress={() => updateDraft({ newHomeLocationId: '' })}
                />
                {locations.map((loc) => (
                  <ChoiceChip
                    key={loc.id}
                    label={loc.name}
                    selected={draft.newHomeLocationId === loc.id}
                    disabled={submittingCreate}
                    onPress={() => updateDraft({ newHomeLocationId: loc.id })}
                  />
                ))}
              </ScrollView>
            </View>
          ) : null}

          {filteredManagers.length > 0 ||
          managerSearch.trim().length > 0 ||
          draft.newManagerEmployeeId !== '' ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.managerLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.managerLabel')}
                value={managerSearch}
                editable={!submittingCreate}
                onChangeText={setManagerSearch}
                placeholder={t('hr.jobPay.form.managerSearchPlaceholder')}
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
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                <ChoiceChip
                  label={t('hr.jobPay.form.keepCurrent')}
                  selected={draft.newManagerEmployeeId === ''}
                  disabled={submittingCreate}
                  onPress={() => updateDraft({ newManagerEmployeeId: '' })}
                />
                {filteredManagers.map((emp) => (
                  <ChoiceChip
                    key={emp.id}
                    label={emp.displayName}
                    selected={draft.newManagerEmployeeId === emp.id}
                    disabled={submittingCreate}
                    onPress={() => updateDraft({ newManagerEmployeeId: emp.id })}
                  />
                ))}
              </ScrollView>
              {managerSearch.trim().length > 0 && filteredManagers.length === 0 ? (
                <Body tone="muted">{t('hr.jobPay.form.managerEmpty')}</Body>
              ) : null}
            </View>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.payBasisLabel')}
          </Text>
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('hr.jobPay.form.keepCurrent')}
              selected={draft.newPayBasis === ''}
              disabled={submittingCreate}
              onPress={() =>
                updateDraft({
                  newPayBasis: '',
                  newBaseWage: '',
                  newHourlyRate: '',
                  newPieceRate: '',
                })
              }
            />
            {HR_JOB_PAY_CHANGE_PAY_BASES.map((basis) => (
              <ChoiceChip
                key={basis}
                label={t(jobPayBasisMessageKey(basis))}
                selected={draft.newPayBasis === basis}
                disabled={submittingCreate}
                onPress={() =>
                  updateDraft({
                    newPayBasis: basis,
                    newBaseWage: basis === 'monthly' ? draft.newBaseWage : '',
                    newHourlyRate: basis === 'hourly' ? draft.newHourlyRate : '',
                    newPieceRate: basis === 'piece_rate' ? draft.newPieceRate : '',
                  })
                }
              />
            ))}
          </View>

          {draft.newPayBasis === '' ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.jobPay.form.selectBasisForPayHint')}
            </Text>
          ) : null}

          {draft.newPayBasis === 'monthly' ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.newBaseWageLabel', { currency })}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.newBaseWageLabel', { currency })}
                value={draft.newBaseWage}
                editable={!submittingCreate}
                onChangeText={(next) => updateDraft({ newBaseWage: next })}
                keyboardType="decimal-pad"
                placeholder={t('hr.jobPay.form.amountPlaceholder')}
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
            </View>
          ) : null}

          {draft.newPayBasis === 'hourly' ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.newHourlyRateLabel', { currency })}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.newHourlyRateLabel', { currency })}
                value={draft.newHourlyRate}
                editable={!submittingCreate}
                onChangeText={(next) => updateDraft({ newHourlyRate: next })}
                keyboardType="decimal-pad"
                placeholder={t('hr.jobPay.form.amountPlaceholder')}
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
            </View>
          ) : null}

          {draft.newPayBasis === 'piece_rate' ? (
            <View style={{ gap: 4 }}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.jobPay.form.newPieceRateLabel', { currency })}
              </Text>
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.newPieceRateLabel', { currency })}
                value={draft.newPieceRate}
                editable={!submittingCreate}
                onChangeText={(next) => updateDraft({ newPieceRate: next })}
                keyboardType="decimal-pad"
                placeholder={t('hr.jobPay.form.amountPlaceholder')}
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
            </View>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.reasonCodeLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('hr.jobPay.form.reasonCodeLabel')}
            value={draft.reasonCode}
            editable={!submittingCreate}
            onChangeText={(next) => updateDraft({ reasonCode: next })}
            maxLength={HR_JOB_PAY_REASON_CODE_MAX}
            placeholder={t('hr.jobPay.form.reasonCodePlaceholder')}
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

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.jobPay.form.noteLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('hr.jobPay.form.noteLabel')}
            value={draft.note}
            editable={!submittingCreate}
            onChangeText={(next) => updateDraft({ note: next })}
            maxLength={HR_JOB_PAY_NOTE_MAX}
            placeholder={t('hr.jobPay.form.notePlaceholder')}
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

          <CheckboxRow
            label={t('hr.jobPay.form.createAddendumToggle')}
            checked={draft.createAddendumDraft}
            disabled={isReadOnly || submittingCreate}
            onToggle={() => updateDraft({ createAddendumDraft: !draft.createAddendumDraft })}
          />

          {draft.createAddendumDraft ? (
            <View style={{ gap: 6 }}>
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.addendumNumberLabel')}
                value={draft.addendumNumber}
                editable={!submittingCreate}
                onChangeText={(next) => updateDraft({ addendumNumber: next })}
                maxLength={HR_JOB_PAY_ADDENDUM_NUMBER_MAX}
                placeholder={t('hr.jobPay.form.addendumNumberPlaceholder')}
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
              <TextInput
                accessibilityLabel={t('hr.jobPay.form.addendumSummaryLabel')}
                value={draft.addendumSummary}
                editable={!submittingCreate}
                onChangeText={(next) => updateDraft({ addendumSummary: next })}
                maxLength={HR_JOB_PAY_ADDENDUM_SUMMARY_MAX}
                placeholder={t('hr.jobPay.form.addendumSummaryPlaceholder')}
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
            </View>
          ) : null}

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={
                previewBusy
                  ? t('hr.jobPay.form.previewing')
                  : t('hr.jobPay.form.previewBtn')
              }
              busy={previewBusy}
              disabled={isReadOnly || submittingCreate || previewBusy || isSelectedEmployeeEnded}
              onPress={() => void handlePreviewDraft()}
            />
            <SecondaryButton
              label={t('hr.jobPay.ly.runChecksBtn')}
              busy={draftBriefBusy}
              disabled={isReadOnly || submittingCreate || draftBriefBusy || isSelectedEmployeeEnded}
              onPress={() => void handleRunDraftBrief(true)}
            />
            <SecondaryButton
              label={
                draftBriefBusy
                  ? t('hr.jobPay.ly.running')
                  : t('hr.jobPay.ly.runBriefBtn')
              }
              busy={draftBriefBusy}
              disabled={isReadOnly || submittingCreate || draftBriefBusy || isSelectedEmployeeEnded}
              onPress={() => void handleRunDraftBrief(false)}
            />
          </View>

          {previewResult ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.jobPay.preview.title')}
                </Text>
                <Badge
                  tone="info"
                  label={
                    isGlobalHrPack(previewResult.localizationPack)
                      ? t('hr.jobPay.preview.packGlobal', {
                          currency: resolveHrCurrency(previewResult.currency, currency),
                        })
                      : t('hr.jobPay.preview.packVn', {
                          currency: resolveHrCurrency(previewResult.currency, currency),
                        })
                  }
                />
              </View>

              <View style={styles.actionsRow}>
                <Badge
                  tone="info"
                  label={t('hr.jobPay.preview.effectiveMonth', {
                    month: previewResult.payrollEffectiveMonth,
                  })}
                />
                {previewResult.isMidMonth ? (
                  <Badge tone="warn" label={t('hr.jobPay.preview.midMonthBadge')} />
                ) : null}
                {previewResult.requiresStepUpMfa ? (
                  <Badge tone="warn" label={t('hr.jobPay.preview.mfaRequiredBadge')} />
                ) : null}
                {previewDeltaPct ? (
                  <Badge
                    tone="info"
                    label={t('hr.jobPay.preview.payDeltaPct', { pct: previewDeltaPct })}
                  />
                ) : null}
              </View>

              {previewResult.isMidMonth ? (
                <Text style={[styles.meta, { color: palette.warning }]}>
                  {t('hr.jobPay.preview.midMonthDelta', {
                    amount: formatJobPaySignedDelta(
                      previewResult.midMonthProRataDelta,
                      previewResult.currency,
                      locale,
                    ),
                  })}
                </Text>
              ) : null}

              {previewRows.map((row) => (
                <View key={row.id} style={{ gap: 2 }}>
                  <Text style={[styles.meta, { color: palette.muted }]}>{t(row.labelKey)}</Text>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.jobPay.preview.beforeAfterLine', {
                      before: row.before,
                      after: row.after,
                      delta: row.delta,
                    })}
                  </Text>
                </View>
              ))}

              {previewResult.riskFindings.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.jobPay.preview.risksHeading')}
                  </Text>
                  {previewResult.riskFindings.map((finding, idx) => (
                    <Banner
                      key={`${finding.code}:${idx}`}
                      tone={
                        finding.severity === 'blocking'
                          ? 'danger'
                          : finding.severity === 'warning'
                            ? 'warn'
                            : 'info'
                      }
                    >
                      <Body
                        tone={
                          finding.severity === 'blocking'
                            ? 'danger'
                            : finding.severity === 'warning'
                              ? 'warning'
                              : 'normal'
                        }
                      >
                        {t(jobPayRiskFindingMessageKey(finding.code))}
                      </Body>
                    </Banner>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

          {draftBrief ? renderBriefCard(draftBrief) : null}

          <PrimaryButton
            label={
              submittingCreate
                ? t('hr.jobPay.form.submitting')
                : t('hr.jobPay.form.submitBtn')
            }
            busy={submittingCreate}
            disabled={isReadOnly || submittingCreate || isSelectedEmployeeEnded}
            onPress={() => void handleSubmitCreate()}
          />
        </View>
      ) : null}

      {/* Status Filter Queue */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        accessibilityLabel={t('hr.jobPay.queue.filterA11y')}
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        {HR_JOB_PAY_CHANGE_QUEUE_FILTERS.map((filter) => {
          const showCount = queueFilter === 'all' || queueFilter === filter;
          const label = showCount
            ? t(jobPayQueueFilterMessageKey(filter), {
                count: String(
                  queueFilter === 'all' ? queueCounts[filter] : visibleChanges.length,
                ),
              })
            : t(jobPayQueueFilterTabLabelKey(filter));
          return (
            <ChoiceChip
              key={filter}
              accessibilityRole="tab"
              label={label}
              selected={queueFilter === filter}
              onPress={() => setQueueFilter(filter)}
            />
          );
        })}
      </ScrollView>

      {allChanges.length >= HR_JOB_PAY_LIST_DEFAULT_LIMIT ? (
        <Body tone="muted">{t('hr.jobPay.queue.truncatedHint')}</Body>
      ) : null}

      {isReadOnly ? null : changesQuery.isPending && changesQuery.isFetching ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.jobPay.loading')} />
          <Body tone="muted">{t('hr.jobPay.loading')}</Body>
        </View>
      ) : listErrorReason && listErrorReason !== 'kernel-step-up' ? (
        <Banner tone="danger">
          <Body tone="danger">{t(jobPayChangeFailureMessageKey(listErrorReason))}</Body>
          <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
        </Banner>
      ) : visibleChanges.length === 0 ? (
        <Body tone="muted">{t('hr.jobPay.queue.empty')}</Body>
      ) : (
        <View style={{ gap: 10 }}>
          {visibleChanges.map((item) => {
            const empName =
              employeeNameById.get(item.employeeId) ??
              t('hr.jobPay.queue.unknownRef', { id: item.employeeId.slice(0, 8) });
            const itemCurrency = resolveHrCurrency(item.currency, currency);
            const previousBasis = item.previousPayBasis ?? 'monthly';
            const nextBasis = item.newPayBasis ?? previousBasis;
            const payBasisChanged = Boolean(
              item.newPayBasis &&
                item.previousPayBasis &&
                item.newPayBasis !== item.previousPayBasis,
            );
            const rateLines = collectJobPayChangeRateLines(item);
            const approvePolicy = canSubmitApproveForRole(item, role, userId, selfEmployeeId);
            const isBusy = busyChangeId === item.id;
            const isBriefBusy = briefLoadingChangeId === item.id;
            const isRejectOpen = rejectingChangeId === item.id;
            const isDue = item.status === 'scheduled' && item.effectiveOn <= todayIso;
            const canRunLyReview =
              item.status === 'pending_approval' || item.status === 'scheduled';
            const savedBrief = savedBriefs[item.id] ?? null;

            return (
              <View
                key={item.id}
                style={[
                  styles.card,
                  {
                    borderColor:
                      item.status === 'pending_approval' ? palette.warning : palette.border,
                    backgroundColor: palette.background,
                    gap: 8,
                  },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {`${empName} · ${t(jobPayChangeKindMessageKey(item.changeKind))}`}
                  </Text>
                  <Badge
                    tone={jobPayChangeStatusTone(item.status)}
                    label={t(jobPayChangeStatusMessageKey(item.status))}
                  />
                </View>

                <View style={styles.actionsRow}>
                  <Badge
                    tone="info"
                    label={t('hr.jobPay.queue.effectiveOn', {
                      date: formatDateShort(item.effectiveOn, locale),
                    })}
                  />
                  {item.contractAddendumId ? (
                    <Badge tone="info" label={t('hr.jobPay.queue.addendumLinked')} />
                  ) : null}
                </View>

                {item.newJobTitle ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.jobTitleLine', {
                      before: item.previousJobTitle ?? t('hr.jobPay.queue.unassigned'),
                      after: item.newJobTitle,
                    })}
                  </Text>
                ) : null}

                {item.newDepartmentId ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.departmentLine', {
                      before: item.previousDepartmentId
                        ? (departmentNameById.get(item.previousDepartmentId) ??
                          t('hr.jobPay.queue.unknownRef', {
                            id: item.previousDepartmentId.slice(0, 8),
                          }))
                        : t('hr.jobPay.queue.unassigned'),
                      after:
                        departmentNameById.get(item.newDepartmentId) ??
                        t('hr.jobPay.queue.unknownRef', { id: item.newDepartmentId.slice(0, 8) }),
                    })}
                  </Text>
                ) : null}

                {item.newHomeLocationId ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.locationLine', {
                      before: item.previousHomeLocationId
                        ? (locationNameById.get(item.previousHomeLocationId) ??
                          t('hr.jobPay.queue.unknownRef', {
                            id: item.previousHomeLocationId.slice(0, 8),
                          }))
                        : t('hr.jobPay.queue.unassigned'),
                      after:
                        locationNameById.get(item.newHomeLocationId) ??
                        t('hr.jobPay.queue.unknownRef', { id: item.newHomeLocationId.slice(0, 8) }),
                    })}
                  </Text>
                ) : null}

                {item.newManagerEmployeeId ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.managerLine', {
                      before: item.previousManagerEmployeeId
                        ? (employeeNameById.get(item.previousManagerEmployeeId) ??
                          t('hr.jobPay.queue.unknownRef', {
                            id: item.previousManagerEmployeeId.slice(0, 8),
                          }))
                        : t('hr.jobPay.queue.unassigned'),
                      after:
                        employeeNameById.get(item.newManagerEmployeeId) ??
                        t('hr.jobPay.queue.unknownRef', {
                          id: item.newManagerEmployeeId.slice(0, 8),
                        }),
                    })}
                  </Text>
                ) : null}

                {payBasisChanged ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.payBasisLine', {
                      before: t(jobPayBasisMessageKey(previousBasis)),
                      after: t(jobPayBasisMessageKey(nextBasis)),
                    })}
                  </Text>
                ) : null}

                {rateLines.map((line) => {
                  const formattedBefore = formatJobPayOptionalMoney(
                    line.beforeRaw,
                    itemCurrency,
                    locale,
                  );
                  const formattedAfter = formatJobPayOptionalMoney(
                    line.afterRaw,
                    itemCurrency,
                    locale,
                  );
                  if (!formattedAfter && !line.inheritedAfter) return null;
                  const sameBasis = line.beforeBasis === line.afterBasis;
                  return (
                    <Text
                      key={`rate:${line.beforeBasis}:${line.afterBasis}:${line.inheritedAfter ? 'inh' : 'new'}`}
                      style={[styles.body, { color: palette.text, fontWeight: '600' }]}
                    >
                      {line.inheritedAfter
                        ? t('hr.jobPay.queue.payChangeInheritedLine', {
                            before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                            beforeBasis: t(jobPayBasisMessageKey(line.beforeBasis)),
                            after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                            afterBasis: t(jobPayBasisMessageKey(line.afterBasis)),
                          })
                        : sameBasis
                          ? t('hr.jobPay.queue.payChangeLine', {
                              basis: t(jobPayBasisMessageKey(line.afterBasis)),
                              before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                              after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                            })
                          : t('hr.jobPay.queue.payChangeCrossBasisLine', {
                              before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                              beforeBasis: t(jobPayBasisMessageKey(line.beforeBasis)),
                              after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                              afterBasis: t(jobPayBasisMessageKey(line.afterBasis)),
                            })}
                    </Text>
                  );
                })}

                {item.reasonCode ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.reasonCodeLine', { reasonCode: item.reasonCode })}
                  </Text>
                ) : null}

                {item.note ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.noteLine', { note: item.note })}
                  </Text>
                ) : null}

                {item.decisionNote ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.decisionNote', { note: item.decisionNote })}
                  </Text>
                ) : null}

                {canRunLyReview ? (
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('hr.jobPay.ly.runChecksBtn')}
                      busy={isBriefBusy}
                      disabled={isReadOnly || briefLoadingChangeId !== null}
                      onPress={() => void handleRunSavedChangeBrief(item, true)}
                    />
                    <SecondaryButton
                      label={
                        isBriefBusy
                          ? t('hr.jobPay.ly.running')
                          : t('hr.jobPay.ly.runBriefBtn')
                      }
                      busy={isBriefBusy}
                      disabled={isReadOnly || briefLoadingChangeId !== null}
                      onPress={() => void handleRunSavedChangeBrief(item, false)}
                    />
                  </View>
                ) : null}

                {savedBrief ? renderBriefCard(savedBrief) : null}

                {item.status === 'pending_approval' ? (
                  <View style={{ gap: 8 }}>
                    {approvePolicy.showSelfApprovalNotice ? (
                      <Text style={[styles.meta, { color: palette.warning }]}>
                        {approvePolicy.isOwnerAdvisory
                          ? t('hr.jobPay.queue.selfApproveOwnerAdvisory')
                          : t('hr.jobPay.queue.selfApproveBlocked')}
                      </Text>
                    ) : null}
                    <View style={styles.actionsRow}>
                      <PrimaryButton
                        label={
                          isBusy
                            ? t('hr.jobPay.actions.approving')
                            : t('hr.jobPay.actions.approveMfa')
                        }
                        busy={isBusy}
                        disabled={isReadOnly || busyChangeId !== null || !approvePolicy.allowed}
                        onPress={() => void handleApproveChange(item)}
                      />
                      <DangerButton
                        label={t('hr.jobPay.actions.rejectToggle')}
                        disabled={isReadOnly || busyChangeId !== null}
                        onPress={() => {
                          setRejectingChangeId((cur) => (cur === item.id ? null : item.id));
                          setRejectNote('');
                        }}
                      />
                    </View>

                    {isRejectOpen ? (
                      <View style={{ gap: 6 }}>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.jobPay.actions.rejectNoteLabel')}
                        </Text>
                        <TextInput
                          accessibilityLabel={t('hr.jobPay.actions.rejectNoteLabel')}
                          value={rejectNote}
                          onChangeText={setRejectNote}
                          maxLength={HR_JOB_PAY_NOTE_MAX}
                          placeholder={t('hr.jobPay.actions.rejectNotePlaceholder')}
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
                        <DangerButton
                          label={
                            isBusy
                              ? t('hr.jobPay.actions.rejecting')
                              : t('hr.jobPay.actions.rejectConfirm')
                          }
                          busy={isBusy}
                          disabled={isReadOnly || busyChangeId !== null}
                          onPress={() => void handleConfirmReject(item)}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {item.status === 'scheduled' ? (
                  <View style={styles.actionsRow}>
                    {isDue ? (
                      <PrimaryButton
                        label={
                          isBusy
                            ? t('hr.jobPay.actions.applying')
                            : t('hr.jobPay.actions.applyDue')
                        }
                        busy={isBusy}
                        disabled={isReadOnly || busyChangeId !== null}
                        onPress={() => void handleApplyDueScheduled(item)}
                      />
                    ) : null}
                    <DangerButton
                      label={
                        isBusy
                          ? t('hr.jobPay.actions.cancelling')
                          : t('hr.jobPay.actions.cancelScheduled')
                      }
                      busy={isBusy}
                      disabled={isReadOnly || busyChangeId !== null}
                      onPress={() => void handleCancelScheduled(item)}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
