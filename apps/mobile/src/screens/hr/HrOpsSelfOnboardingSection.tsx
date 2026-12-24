// SPDX-License-Identifier: AGPL-3.0-only
// Stage 41 S41-4 (issue #11947): Mobile HR Ops Quick-Add Employee + Share Magic Link,
// Missing-Docs progress badges & 5 filter pills, and 1-Tap Approve/Reject Self-Onboarding Review.
// Strictly owner/admin gated, volatile-memory-only capability links & revealed PII,
// inline single-shot MFA step-up (zero retry loops), and 5-trigger cache purge.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Clipboard,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { SERVER_POLICY, clientFor, session, t } from '../../runtime.ts';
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
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  DEFAULT_HR_CURRENCY,
  DEFAULT_HR_LOCALIZATION_PACK,
  formatHrMoney,
  isGlobalHrPack,
  resolveHrCurrency,
  type HrLocalizationPack,
} from './currency.ts';
import { vietnamTodayDate } from './model.ts';
import {
  approveSelfOnboardingInvite,
  createSelfOnboardingInvite,
  loadHrSelfOnboardingEmployees,
  loadPendingSelfOnboardingInvitesForEmployee,
  loadSubmittedSelfOnboardingInvites,
  quickAddEmployeeAndGenerateLink,
  rejectSelfOnboardingInvite,
  revealSelfOnboardingInviteDetail,
  revokeSelfOnboardingInvite,
  verifyAmbiguousEmployeeAdd,
} from './self-onboarding-actions.ts';
import {
  buildPreboardingShareUrl,
  canCommitVolatileSecretWrite,
  canManageHrSelfOnboarding,
  canReviewSelfOnboardingInvite,
  canRevokeSelfOnboardingInvite,
  contractTypeLabelKey,
  createEmptySelfOnboardingVolatileState,
  dependentRelationshipLabelKey,
  filterPendingSelfOnboardingInvites,
  filterSubmittedSelfOnboardingInvites,
  formatPreboardingShareMessage,
  getVisibleMaskedIndicators,
  HR_SELF_ONBOARDING_CONTRACT_TYPES,
  HR_SELF_ONBOARDING_ROSTER_FILTERS,
  HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT,
  HR_SELF_ONBOARDING_VERIFY_LIMIT,
  HR_SELF_ONBOARDING_VN_REGIONS,
  hrSelfOnboardingEmployeesQueryKey,
  hrSelfOnboardingInvitesQueryKey,
  hrSelfOnboardingPendingInvitesQueryKey,
  hrSelfOnboardingScopeKey,
  isPendingSelfOnboardingInviteExpired,
  normalizeQuickAddWage,
  payrollBlockingFieldLabelKey,
  profileDocMissingLabelKey,
  purgeSelfOnboardingQueriesForTrigger,
  resolveEmployeeCompletenessView,
  resolveInitialSelfOnboardingFilter,
  rosterFilterLabelKey,
  selfOnboardingFailureMessageKey,
  selfOnboardingStatusBadgeTone,
  selfOnboardingStatusLabelKey,
  shouldShowVnRegionField,
  wipeSelfOnboardingSecretsOnly,
  wipeSelfOnboardingVolatileState,
  type AmbiguousEmployeeDraftHint,
  type AmbiguousEmployeeMatch,
  type EphemeralPreboardingLink,
  type HrEmployeeListResult,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteListResult,
  type HrPreboardingInviteSummary,
  type HrSelfOnboardingContractType,
  type HrSelfOnboardingRosterFilter,
  type HrSelfOnboardingVnRegion,
  type SelfOnboardingFailureReason,
  type SelfOnboardingVolatileState,
} from './self-onboarding-model.ts';

export interface HrOpsSelfOnboardingSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  localizationPack?: HrLocalizationPack;
  isActive: boolean;
  isReadOnly: boolean;
  focusedFilter?: 'payroll_blocking' | 'pending_review' | null;
  focusSignal?: number;
  sharePort?: SharePort;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
  onDecided?: () => void;
}

type QueryError = Error & { reason?: SelfOnboardingFailureReason };

function formatBankSummary(detail: HrPreboardingInviteDetail): string | null {
  const parts = [detail.bankCode, detail.bankName, detail.bankRoutingCode, detail.bankAccount]
    .filter((value): value is string => Boolean(value && value.trim().length > 0))
    .map((value) => value.trim());
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function HrOpsSelfOnboardingSection(props: HrOpsSelfOnboardingSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    localizationPack = DEFAULT_HR_LOCALIZATION_PACK,
    isActive,
    isReadOnly,
    focusedFilter = null,
    focusSignal = 0,
    onScopeRevoked,
    onDecided,
  } = props;

  const currency = resolveHrCurrency(baseCurrency);
  const showVnRegion = shouldShowVnRegionField(localizationPack);
  const isGlobal = isGlobalHrPack(localizationPack);
  const canManage = canManageHrSelfOnboarding(role);

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const defaultSharePort = useMemo(
    () =>
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = props.sharePort ?? defaultSharePort;

  const [rosterFilter, setRosterFilter] = useState<HrSelfOnboardingRosterFilter>(() =>
    resolveInitialSelfOnboardingFilter(focusedFilter, focusSignal),
  );
  const [rosterExpanded, setRosterExpanded] = useState(false);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [pendingInvitesTarget, setPendingInvitesTarget] = useState<{
    employeeId: string;
    displayName: string;
    hitLimit: boolean;
  } | null>(null);
  const [ambiguousAddConfirm, setAmbiguousAddConfirm] = useState<{
    hint: AmbiguousEmployeeDraftHint;
    status: 'checking' | 'verified' | 'failed';
    matches: AmbiguousEmployeeMatch[];
    truncated: boolean;
  } | null>(null);
  const ambiguousCheckReqRef = useRef(0);
  const [displayName, setDisplayName] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [phone, setPhone] = useState('');
  const [baseWage, setBaseWage] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(() => vietnamTodayDate());
  const [contractType, setContractType] = useState<HrSelfOnboardingContractType>('indefinite');
  const [termMonths, setTermMonths] = useState('12');
  const [region, setRegion] = useState<HrSelfOnboardingVnRegion>('I');

  // Volatile memory-only state for raw capability links and revealed plaintext PII.
  const [volatile, setVolatile] = useState<SelfOnboardingVolatileState>(() =>
    createEmptySelfOnboardingVolatileState(),
  );
  const volatileRef = useRef<SelfOnboardingVolatileState>(volatile);

  const [appPhase, setAppPhase] = useState<'active' | 'inactive' | 'background'>(() =>
    AppState.currentState === 'active'
      ? 'active'
      : AppState.currentState === 'background'
        ? 'background'
        : 'inactive',
  );
  const isAppActive = appPhase === 'active';
  const isAppActiveRef = useRef(isAppActive);
  isAppActiveRef.current = isAppActive;

  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const [sharingLink, setSharingLink] = useState(false);
  const sharingLinkRef = useRef(false);
  const shareWipeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copyingLink, setCopyingLink] = useState(false);
  const copyingLinkRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  // Single-shot inline step-up MFA state (zero automatic retry loops).
  const [needsMfaStepUp, setNeedsMfaStepUp] = useState(false);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const mfaInFlightRef = useRef(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  // Monotonically incremented on every volatile secret wipe so in-flight RPCs
  // that resolve after a wipe can never write stale tokens or PII back into state.
  const wipeEpochRef = useRef(0);

  const mountedRef = useRef(true);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const prevScopeRef = useRef(currentScope);
  const prevActiveRef = useRef(isActive);
  const lastFocusSignalRef = useRef(focusSignal > 0 && focusedFilter ? focusSignal : 0);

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

  const updateVolatile = useCallback(
    (updater: (prev: SelfOnboardingVolatileState) => SelfOnboardingVolatileState) => {
      const next = updater(volatileRef.current);
      volatileRef.current = next;
      if (mountedRef.current) {
        setVolatile(next);
      }
    },
    [],
  );

  const clearShareWipeTimer = useCallback(() => {
    if (shareWipeTimerRef.current !== null) {
      clearTimeout(shareWipeTimerRef.current);
      shareWipeTimerRef.current = null;
    }
  }, []);

  const wipeVolatileSecrets = useCallback(
    (options?: {
      resetLocks?: boolean;
      preservePendingRetry?: boolean;
      preserveQuickAddLink?: boolean;
      preserveMfaBanner?: boolean;
    }) => {
      if (!options?.preserveQuickAddLink) {
        clearShareWipeTimer();
      }
      wipeEpochRef.current += 1;
      const next = options?.preservePendingRetry
        ? wipeSelfOnboardingSecretsOnly(volatileRef.current, {
            preserveQuickAddLink: options.preserveQuickAddLink,
          })
        : wipeSelfOnboardingVolatileState(volatileRef.current);
      volatileRef.current = next;
      if (options?.resetLocks) {
        busyActionRef.current = null;
        sharingLinkRef.current = false;
        copyingLinkRef.current = false;
        mfaInFlightRef.current = false;
      }
      if (mountedRef.current) {
        setVolatile(next);
        if (!options?.preserveMfaBanner) {
          setNeedsMfaStepUp(false);
          setMfaFeedback(null);
        }
        if (options?.resetLocks) {
          setBusyActionKey(null);
          setSharingLink(false);
          setCopyingLink(false);
          setVerifyingMfa(false);
        }
      }
    },
    [clearShareWipeTimer],
  );

  const resetQuickAddDraft = useCallback(() => {
    ambiguousCheckReqRef.current += 1;
    setDisplayName('');
    setJobTitle('');
    setPhone('');
    setBaseWage('');
    setEffectiveFrom(vietnamTodayDate());
    setContractType('indefinite');
    setTermMonths('12');
    setRegion('I');
    setAmbiguousAddConfirm(null);
  }, []);

  // Trigger 1 (hide / unmount)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearShareWipeTimer();
      wipeEpochRef.current += 1;
      volatileRef.current = wipeSelfOnboardingVolatileState(volatileRef.current);
      purgeSelfOnboardingQueriesForTrigger(qc, 'hide');
    };
  }, [qc, clearShareWipeTimer]);

  // Trigger 2 (tab / pill leave)
  useEffect(() => {
    if (prevActiveRef.current && !isActive) {
      purgeSelfOnboardingQueriesForTrigger(qc, 'tab-leave');
      wipeVolatileSecrets({ preservePendingRetry: true });
      setPendingInvitesTarget(null);
      setActionError(null);
      setActionSuccess(null);
    }
    prevActiveRef.current = isActive;
  }, [isActive, qc, wipeVolatileSecrets]);

  // Trigger 3 (AppState inactive / background)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const nextPhase: 'active' | 'inactive' | 'background' =
        nextState === 'active'
          ? 'active'
          : nextState === 'background'
            ? 'background'
            : 'inactive';
      isAppActiveRef.current = nextPhase === 'active';
      setAppPhase(nextPhase);
      if (nextPhase === 'active') {
        clearShareWipeTimer();
        return;
      }
      purgeSelfOnboardingQueriesForTrigger(qc, 'app-background');
      const deferLinkForShareSheet = sharingLinkRef.current;
      wipeVolatileSecrets({
        preservePendingRetry: true,
        preserveQuickAddLink: deferLinkForShareSheet,
        preserveMfaBanner: mfaInFlightRef.current,
      });
      if (deferLinkForShareSheet) {
        // Safety fallback: if the share sheet stays backgrounded > 15s, wipe the link anyway.
        clearShareWipeTimer();
        shareWipeTimerRef.current = setTimeout(() => {
          shareWipeTimerRef.current = null;
          if (!isAppActiveRef.current) {
            wipeVolatileSecrets({
              preservePendingRetry: true,
              preserveMfaBanner: mfaInFlightRef.current,
            });
          }
        }, 15_000);
      }
    });
    return () => subscription.remove();
  }, [qc, clearShareWipeTimer, wipeVolatileSecrets]);

  // Trigger 4 (org / user switch)
  useEffect(() => {
    if (prevScopeRef.current !== currentScope) {
      prevScopeRef.current = currentScope;
      purgeSelfOnboardingQueriesForTrigger(qc, 'org-switch');
      setRosterFilter('all');
      setRosterExpanded(false);
      setQuickAddOpen(false);
      setPendingInvitesTarget(null);
      resetQuickAddDraft();
      setActionError(null);
      setActionSuccess(null);
      wipeVolatileSecrets({ resetLocks: true });
    }
  }, [currentScope, qc, resetQuickAddDraft, wipeVolatileSecrets]);

  // Trigger 5 (session lock / revocation)
  useEffect(() => {
    return session.subscribe(() => {
      if (!isTenantScopeCurrent()) {
        purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked');
        setPendingInvitesTarget(null);
        resetQuickAddDraft();
        wipeVolatileSecrets({ resetLocks: true });
      }
    });
  }, [qc, isTenantScopeCurrent, resetQuickAddDraft, wipeVolatileSecrets]);

  // Focus filter requested from Ops Pulse watch cards
  useEffect(() => {
    if (focusSignal !== lastFocusSignalRef.current) {
      lastFocusSignalRef.current = focusSignal;
      if (focusedFilter) {
        setRosterFilter(focusedFilter);
      }
    }
  }, [focusSignal, focusedFilter]);

  const actionDeps = useMemo(
    () => ({
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => void session.reportKernelError(err),
    }),
    [client, isReadOnly],
  );

  const queryEnabled = !isReadOnly && isActive && isAppActive && canManage;

  const employeesQuery = useQuery<HrEmployeeListResult, QueryError>({
    queryKey: hrSelfOnboardingEmployeesQueryKey(serverUrl, orgSlug, userId, rosterFilter),
    queryFn: async ({ signal }) => {
      if (!isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      const outcome = await loadHrSelfOnboardingEmployees(actionDeps, rosterFilter, role);
      if (signal.aborted || !isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked');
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

  const invitesQuery = useQuery<HrPreboardingInviteListResult, QueryError>({
    queryKey: hrSelfOnboardingInvitesQueryKey(serverUrl, orgSlug, userId),
    queryFn: async ({ signal }) => {
      if (!isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      const outcome = await loadSubmittedSelfOnboardingInvites(actionDeps, role);
      if (signal.aborted || !isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked');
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

  const pendingTargetEmployeeId = pendingInvitesTarget?.employeeId ?? null;
  const pendingInvitesQuery = useQuery<HrPreboardingInviteListResult, QueryError>({
    queryKey: hrSelfOnboardingPendingInvitesQueryKey(
      serverUrl,
      orgSlug,
      userId,
      pendingTargetEmployeeId ?? '',
    ),
    queryFn: async ({ signal }) => {
      if (!pendingTargetEmployeeId || !isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      const outcome = await loadPendingSelfOnboardingInvitesForEmployee(
        actionDeps,
        pendingTargetEmployeeId,
        role,
      );
      if (signal.aborted || !isAppActiveRef.current || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'kernel-step-up') {
          setNeedsMfaStepUp(true);
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked');
          onScopeRevoked?.(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: queryEnabled && pendingTargetEmployeeId !== null,
    retry: false,
    staleTime: 15_000,
    gcTime: 0,
  });

  const employees = employeesQuery.data ?? [];
  const visibleEmployees = useMemo(
    () =>
      rosterExpanded ? employees : employees.slice(0, HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT),
    [employees, rosterExpanded],
  );
  const hiddenEmployeeCount = Math.max(0, employees.length - visibleEmployees.length);
  const submittedInvites = useMemo(
    () => filterSubmittedSelfOnboardingInvites(invitesQuery.data ?? []),
    [invitesQuery.data],
  );
  const pendingInvitesForTarget = useMemo(
    () =>
      pendingTargetEmployeeId
        ? filterPendingSelfOnboardingInvites(pendingInvitesQuery.data ?? [], pendingTargetEmployeeId)
        : [],
    [pendingInvitesQuery.data, pendingTargetEmployeeId],
  );
  const pendingTargetVisibleInRoster =
    pendingInvitesTarget !== null &&
    visibleEmployees.some((emp) => emp.id === pendingInvitesTarget.employeeId);

  // Strictly owner/admin only; render nothing for member or viewer.
  if (!canManage) {
    return null;
  }

  function handleActionFailure(reason: SelfOnboardingFailureReason) {
    if (reason === 'kernel-step-up') {
      setNeedsMfaStepUp(true);
      setActionError(null);
      return;
    }
    if (reason === 'module-disabled' || reason === 'auth') {
      purgeSelfOnboardingQueriesForTrigger(qc, 'session-revoked');
      setPendingInvitesTarget(null);
      resetQuickAddDraft();
      wipeVolatileSecrets({ resetLocks: true });
      onScopeRevoked?.(reason);
      return;
    }
    setActionError(t(selfOnboardingFailureMessageKey(reason)));
  }

  function handleToggleQuickAdd() {
    setActionError(null);
    setActionSuccess(null);
    if (quickAddOpen) {
      setQuickAddOpen(false);
      // Clear draft form fields, volatile link, and pending retry context together on close
      // so reopening Quick-Add always starts fresh and can never duplicate an employee.
      resetQuickAddDraft();
      wipeEpochRef.current += 1;
      updateVolatile((prev) => ({
        ...prev,
        quickAddLink: null,
        pendingRetryEmployee: null,
      }));
      return;
    }
    setQuickAddOpen(true);
  }

  function handleHideQuickAddLink() {
    wipeEpochRef.current += 1;
    updateVolatile((prev) => ({
      ...prev,
      quickAddLink: null,
    }));
  }

  function handleHideRevealedInvite(inviteId: string) {
    updateVolatile((prev) => {
      if (!(inviteId in prev.revealedByInviteId)) return prev;
      const nextMap: Record<string, HrPreboardingInviteDetail> = {};
      for (const [key, val] of Object.entries(prev.revealedByInviteId)) {
        if (key !== inviteId) {
          nextMap[key] = val;
        }
      }
      return {
        ...prev,
        revealedByInviteId: nextMap,
      };
    });
  }

  async function handleShareLink(link: EphemeralPreboardingLink) {
    if (sharingLinkRef.current) return;
    sharingLinkRef.current = true;
    const callScope = scopeRef.current;
    setSharingLink(true);
    setActionError(null);
    try {
      const message = formatPreboardingShareMessage({
        displayName: link.displayName,
        url: link.url,
        translate: t,
      });
      const result = await sharePort.shareText({
        title: t('hr.selfOnboarding.share.heading', { name: link.displayName }),
        message,
      });
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (result === 'shared') {
        setActionSuccess(t('hr.selfOnboarding.share.feedback.shared'));
      } else if (result === 'dismissed') {
        setActionSuccess(t('hr.selfOnboarding.share.feedback.dismissed'));
      } else {
        setActionError(t('hr.selfOnboarding.share.feedback.shareUnavailable'));
      }
    } finally {
      sharingLinkRef.current = false;
      clearShareWipeTimer();
      if (!isAppActiveRef.current) {
        wipeVolatileSecrets({
          preservePendingRetry: true,
          preserveMfaBanner: mfaInFlightRef.current,
        });
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setSharingLink(false);
      }
    }
  }

  async function handleCopyLink(link: EphemeralPreboardingLink) {
    if (copyingLinkRef.current) return;
    copyingLinkRef.current = true;
    const callScope = scopeRef.current;
    setCopyingLink(true);
    setActionError(null);
    try {
      const ok = await sharePort.copyText(link.url);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (ok) {
        setActionSuccess(t('hr.selfOnboarding.share.feedback.copied'));
      } else {
        setActionError(t('hr.selfOnboarding.share.feedback.copyUnavailable'));
      }
    } finally {
      copyingLinkRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) {
        setCopyingLink(false);
      }
    }
  }

  async function runAmbiguousAddCheck(
    hint: AmbiguousEmployeeDraftHint,
    acquireLock = false,
  ) {
    if (acquireLock) {
      if (busyActionRef.current !== null || isReadOnly) return;
      busyActionRef.current = 'verify-ambiguous';
      setBusyActionKey('verify-ambiguous');
    }
    const callScope = scopeRef.current;
    const reqId = ++ambiguousCheckReqRef.current;
    setAmbiguousAddConfirm({
      hint,
      status: 'checking',
      matches: [],
      truncated: false,
    });
    try {
      const verification = await verifyAmbiguousEmployeeAdd(actionDeps, hint, role);
      if (
        !mountedRef.current ||
        scopeRef.current !== callScope ||
        ambiguousCheckReqRef.current !== reqId
      ) {
        return;
      }
      if (!verification.ok) {
        setAmbiguousAddConfirm({
          hint,
          status: 'failed',
          matches: [],
          truncated: false,
        });
        return;
      }
      setAmbiguousAddConfirm({
        hint,
        status: 'verified',
        matches: verification.value.matches,
        truncated: verification.value.truncated,
      });
      void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
    } finally {
      if (acquireLock) {
        if (busyActionRef.current === 'verify-ambiguous') {
          busyActionRef.current = null;
        }
        if (mountedRef.current && scopeRef.current === callScope) {
          setBusyActionKey(null);
        }
      }
    }
  }

  async function handleQuickAddSubmit(allowAfterAmbiguous = false) {
    if (busyActionRef.current !== null || isReadOnly) return;
    if (
      ambiguousAddConfirm &&
      !(allowAfterAmbiguous && ambiguousAddConfirm.status === 'verified') &&
      !volatileRef.current.pendingRetryEmployee
    ) {
      return;
    }
    const actionKey = 'quick-add';
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    const capturedEpoch = wipeEpochRef.current;
    const retryTarget = volatileRef.current.pendingRetryEmployee;
    const submittedDisplayName = (retryTarget?.displayName ?? displayName).trim();
    const submittedEffectiveFrom = (retryTarget?.effectiveFrom ?? effectiveFrom).trim();
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);
    if (allowAfterAmbiguous) {
      setAmbiguousAddConfirm(null);
    }

    try {
      const outcome = await quickAddEmployeeAndGenerateLink(
        actionDeps,
        {
          serverUrl,
          existingEmployeeId: retryTarget?.employeeId ?? null,
          policy: SERVER_POLICY,
          draft: {
            displayName: submittedDisplayName,
            jobTitle,
            phone,
            baseWage,
            effectiveFrom: submittedEffectiveFrom,
            contractType,
            termMonths: contractType === 'fixed_term' ? termMonths : undefined,
            region,
            localizationPack,
          },
        },
        role,
        locale,
      );

      if (!mountedRef.current || scopeRef.current !== callScope) return;

      if (!outcome.ok) {
        // If `employees.add` failed with a network drop, timeout, 5xx, or unknown error,
        // the server may have committed the employee before the reply was lost.
        // Refetch the roster and block blind resubmission until the owner picks a matching
        // employee (link-only) or explicitly confirms none was created.
        if (outcome.employeeOutcomeUnknown) {
          handleActionFailure(outcome.reason);
          await runAmbiguousAddCheck({
            displayName: submittedDisplayName,
            jobTitle: jobTitle.trim() || null,
            effectiveFrom: submittedEffectiveFrom || null,
            baseWage: normalizeQuickAddWage(baseWage, locale),
          });
          return;
        }
        // Clear draft inputs immediately once the employee exists in DB so closing,
        // backgrounding, or re-submitting can never create a duplicate payroll employee,
        // while keeping the non-secret employeeId for 1-tap magic-link retry.
        if (outcome.employeeCreated) {
          resetQuickAddDraft();
        }
        if (outcome.employeeId) {
          updateVolatile((prev) => ({
            ...prev,
            pendingRetryEmployee: {
              employeeId: outcome.employeeId!,
              displayName: submittedDisplayName,
              ...(submittedEffectiveFrom ? { effectiveFrom: submittedEffectiveFrom } : {}),
            },
          }));
          if (outcome.employeeCreated) {
            await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
            onDecided?.();
          }
          if (outcome.reason === 'invite-limit') {
            setPendingInvitesTarget({
              employeeId: outcome.employeeId,
              displayName: submittedDisplayName,
              hitLimit: true,
            });
            void qc.invalidateQueries({
              queryKey: hrSelfOnboardingPendingInvitesQueryKey(
                serverUrl,
                orgSlug,
                userId,
                outcome.employeeId,
              ),
            });
          }
        }
        handleActionFailure(outcome.reason);
        return;
      }

      const canCommitSecret = canCommitVolatileSecretWrite({
        capturedEpoch,
        currentEpoch: wipeEpochRef.current,
        isMounted: mountedRef.current,
        isAppActive: isAppActiveRef.current,
        isTenantCurrent: isTenantScopeCurrent(),
      });
      updateVolatile((prev) => ({
        ...prev,
        quickAddLink: canCommitSecret ? outcome.link : null,
        pendingRetryEmployee: null,
      }));
      resetQuickAddDraft();
      setQuickAddOpen(false);
      setActionSuccess(
        canCommitSecret
          ? t('hr.selfOnboarding.quickAdd.createdSuccess', { name: outcome.link.displayName })
          : t('hr.selfOnboarding.share.feedback.clearedOnBackground'),
      );
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleGenerateLinkForEmployee(emp: { id: string; displayName: string }) {
    if (busyActionRef.current !== null || isReadOnly) return;
    const actionKey = `link:${emp.id}`;
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    const capturedEpoch = wipeEpochRef.current;
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);

    try {
      const outcome = await createSelfOnboardingInvite(
        actionDeps,
        {
          employeeId: emp.id,
          displayName: emp.displayName,
        },
        role,
      );
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        if (outcome.reason === 'invite-limit') {
          setPendingInvitesTarget({
            employeeId: emp.id,
            displayName: emp.displayName,
            hitLimit: true,
          });
          void qc.invalidateQueries({
            queryKey: hrSelfOnboardingPendingInvitesQueryKey(serverUrl, orgSlug, userId, emp.id),
          });
        } else if (
          outcome.reason === 'conflict' ||
          outcome.reason === 'not-found' ||
          outcome.reason === 'employee-ended'
        ) {
          void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        }
        handleActionFailure(outcome.reason);
        return;
      }
      const url = buildPreboardingShareUrl(
        serverUrl,
        { path: outcome.value.path, token: outcome.value.token },
        { policy: SERVER_POLICY },
      );
      if (!url) {
        handleActionFailure('invalid-origin');
        return;
      }
      const canCommitSecret = canCommitVolatileSecretWrite({
        capturedEpoch,
        currentEpoch: wipeEpochRef.current,
        isMounted: mountedRef.current,
        isAppActive: isAppActiveRef.current,
        isTenantCurrent: isTenantScopeCurrent(),
      });
      if (!canCommitSecret) {
        setActionSuccess(t('hr.selfOnboarding.share.feedback.clearedOnBackground'));
        await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        return;
      }
      const link: EphemeralPreboardingLink = {
        inviteId: outcome.value.inviteId,
        employeeId: emp.id,
        displayName: emp.displayName,
        url,
        expiresAt: outcome.value.expiresAt,
      };
      updateVolatile((prev) => ({
        ...prev,
        quickAddLink: link,
        pendingRetryEmployee:
          prev.pendingRetryEmployee?.employeeId === emp.id ? null : prev.pendingRetryEmployee,
      }));
      setPendingInvitesTarget((prev) =>
        prev && prev.employeeId === emp.id ? { ...prev, hitLimit: false } : prev,
      );
      setActionSuccess(
        t('hr.selfOnboarding.quickAdd.linkCreatedSuccess', { name: emp.displayName }),
      );
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  function handleTogglePendingInvites(emp: { id: string; displayName: string }) {
    setActionError(null);
    setActionSuccess(null);
    setPendingInvitesTarget((prev) =>
      prev && prev.employeeId === emp.id
        ? null
        : { employeeId: emp.id, displayName: emp.displayName, hitLimit: false },
    );
  }

  async function handleRevokePendingInvite(invite: HrPreboardingInviteSummary) {
    if (
      busyActionRef.current !== null ||
      isReadOnly ||
      !canRevokeSelfOnboardingInvite(role, invite)
    ) {
      return;
    }
    const actionKey = `revoke:${invite.id}`;
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await revokeSelfOnboardingInvite(actionDeps, invite.id, role);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        if (outcome.reason === 'conflict' || outcome.reason === 'not-found') {
          void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        }
        handleActionFailure(outcome.reason);
        return;
      }
      if (volatileRef.current.quickAddLink?.inviteId === invite.id) {
        wipeEpochRef.current += 1;
        updateVolatile((prev) => ({
          ...prev,
          quickAddLink: prev.quickAddLink?.inviteId === invite.id ? null : prev.quickAddLink,
        }));
      }
      const revokedActiveSlot = !isPendingSelfOnboardingInviteExpired(invite);
      if (revokedActiveSlot) {
        setPendingInvitesTarget((prev) => (prev ? { ...prev, hitLimit: false } : null));
      }
      setActionSuccess(
        t(
          revokedActiveSlot
            ? 'hr.selfOnboarding.pending.revokedSuccess'
            : 'hr.selfOnboarding.pending.revokedExpiredSuccess',
        ),
      );
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleVerifyMfa() {
    if (isReadOnly || mfaInFlightRef.current) return;
    mfaInFlightRef.current = true;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!mfa.ok) {
        setNeedsMfaStepUp(true);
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
      setActionSuccess(t('hr.selfOnboarding.review.mfaReadyNotice'));
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
    } finally {
      mfaInFlightRef.current = false;
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }

  async function handleRevealInvite(invite: HrPreboardingInviteSummary) {
    if (busyActionRef.current !== null || isReadOnly) return;
    const actionKey = `reveal:${invite.id}`;
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    const capturedEpoch = wipeEpochRef.current;
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);
    try {
      // Strictly single-shot reveal; never retries automatically on STEP_UP_REQUIRED.
      const outcome = await revealSelfOnboardingInviteDetail(actionDeps, invite.id, role);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        if (outcome.reason === 'conflict' || outcome.reason === 'not-found') {
          handleHideRevealedInvite(invite.id);
          void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        }
        handleActionFailure(outcome.reason);
        return;
      }
      if (
        !canCommitVolatileSecretWrite({
          capturedEpoch,
          currentEpoch: wipeEpochRef.current,
          isMounted: mountedRef.current,
          isAppActive: isAppActiveRef.current,
          isTenantCurrent: isTenantScopeCurrent(),
        })
      ) {
        return;
      }
      updateVolatile((prev) => ({
        ...prev,
        revealedByInviteId: {
          ...prev.revealedByInviteId,
          [invite.id]: outcome.value,
        },
      }));
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleApproveInvite(invite: HrPreboardingInviteSummary) {
    if (
      busyActionRef.current !== null ||
      isReadOnly ||
      !canReviewSelfOnboardingInvite(role, invite)
    ) {
      return;
    }
    const actionKey = `approve:${invite.id}`;
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await approveSelfOnboardingInvite(actionDeps, invite.id, role);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        if (outcome.reason === 'conflict' || outcome.reason === 'not-found') {
          handleHideRevealedInvite(invite.id);
          void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        }
        handleActionFailure(outcome.reason);
        return;
      }
      handleHideRevealedInvite(invite.id);
      setActionSuccess(t('hr.selfOnboarding.review.approvedSuccess'));
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  async function handleRejectInvite(invite: HrPreboardingInviteSummary) {
    if (
      busyActionRef.current !== null ||
      isReadOnly ||
      !canReviewSelfOnboardingInvite(role, invite)
    ) {
      return;
    }
    const actionKey = `reject:${invite.id}`;
    busyActionRef.current = actionKey;
    const callScope = scopeRef.current;
    setBusyActionKey(actionKey);
    setActionError(null);
    setActionSuccess(null);
    try {
      const outcome = await rejectSelfOnboardingInvite(actionDeps, invite.id, role);
      if (!mountedRef.current || scopeRef.current !== callScope) return;
      if (!outcome.ok) {
        if (outcome.reason === 'conflict' || outcome.reason === 'not-found') {
          handleHideRevealedInvite(invite.id);
          void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
        }
        handleActionFailure(outcome.reason);
        return;
      }
      handleHideRevealedInvite(invite.id);
      setActionSuccess(t('hr.selfOnboarding.review.rejectedSuccess'));
      await qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
      onDecided?.();
    } finally {
      if (busyActionRef.current === actionKey) {
        busyActionRef.current = null;
      }
      if (mountedRef.current && scopeRef.current === callScope) {
        setBusyActionKey(null);
      }
    }
  }

  const activeLink = volatile.quickAddLink;
  const pendingRetry = volatile.pendingRetryEmployee;

  function renderPendingInvitesPanel(target: {
    employeeId: string;
    displayName: string;
    hitLimit: boolean;
  }) {
    const isSendingFresh = busyActionKey === `link:${target.employeeId}`;
    const anyBusy = busyActionKey !== null;

    return (
      <View
        style={[
          styles.card,
          {
            borderColor: target.hitLimit ? palette.warning : palette.border,
            backgroundColor: palette.surface,
            gap: 8,
          },
        ]}
      >
        <View style={styles.row}>
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
            {t('hr.selfOnboarding.pending.heading', {
              name: target.displayName,
              count: String(pendingInvitesForTarget.length),
            })}
          </Text>
        </View>

        {target.hitLimit ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.selfOnboarding.pending.limitHint')}</Body>
          </Banner>
        ) : null}

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.selfOnboarding.offlineReadOnly')}</Body>
          </Banner>
        ) : pendingInvitesQuery.isPending ||
        (pendingInvitesQuery.isError && pendingInvitesQuery.error.message === 'stale-session') ? (
          <View style={{ paddingVertical: 8, alignItems: 'center', gap: 6 }}>
            <ActivityIndicator accessibilityLabel={t('hr.selfOnboarding.pending.loading')} />
            <Body tone="muted">{t('hr.selfOnboarding.pending.loading')}</Body>
          </View>
        ) : pendingInvitesQuery.isError ? (
          <Banner tone="danger">
            <Body tone="danger">
              {t(selfOnboardingFailureMessageKey(pendingInvitesQuery.error.reason ?? 'refused'))}
            </Body>
            <SecondaryButton
              label={t('home.retry')}
              onPress={() => void pendingInvitesQuery.refetch()}
            />
          </Banner>
        ) : pendingInvitesForTarget.length === 0 ? (
          <Banner tone="info">
            <Body tone="muted">{t('hr.selfOnboarding.pending.empty')}</Body>
          </Banner>
        ) : (
          <View style={{ gap: 8 }}>
            {pendingInvitesForTarget.map((invite) => {
              const expired = isPendingSelfOnboardingInviteExpired(invite);
              const isRevoking = busyActionKey === `revoke:${invite.id}`;
              return (
                <View
                  key={`pending:${invite.id}`}
                  style={[
                    styles.card,
                    {
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      gap: 6,
                    },
                  ]}
                >
                  <View style={styles.row}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.selfOnboarding.pending.createdAt', {
                          date: formatDateTimeShort(invite.createdAt, locale),
                        })}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.selfOnboarding.pending.expiresAt', {
                          date: formatDateTimeShort(invite.expiresAt, locale),
                        })}
                      </Text>
                    </View>
                    <Badge
                      tone={expired ? 'warn' : 'info'}
                      label={t(
                        expired
                          ? 'hr.selfOnboarding.pending.expiredBadge'
                          : 'hr.selfOnboarding.pending.activeBadge',
                      )}
                    />
                  </View>
                  <DangerButton
                    label={
                      isRevoking
                        ? t('hr.selfOnboarding.pending.revoking')
                        : t('hr.selfOnboarding.pending.revokeBtn')
                    }
                    busy={isRevoking}
                    disabled={isReadOnly || anyBusy}
                    onPress={() => void handleRevokePendingInvite(invite)}
                  />
                </View>
              );
            })}
          </View>
        )}

        <View style={styles.actionsRow}>
          <PrimaryButton
            label={
              isSendingFresh
                ? t('hr.selfOnboarding.roster.sendingLink')
                : t('hr.selfOnboarding.pending.sendFreshLinkBtn')
            }
            busy={isSendingFresh}
            disabled={isReadOnly || anyBusy}
            onPress={() =>
              void handleGenerateLinkForEmployee({
                id: target.employeeId,
                displayName: target.displayName,
              })
            }
          />
          <SecondaryButton
            label={t('hr.selfOnboarding.pending.closeBtn')}
            disabled={anyBusy}
            onPress={() => setPendingInvitesTarget(null)}
          />
        </View>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 12 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.selfOnboarding.heading')}</SectionHeading>
          <Body tone="muted">{t('hr.selfOnboarding.subtitle')}</Body>
        </View>
        <Badge tone="info" label={t('hr.selfOnboarding.ownerOnlyBadge')} />
      </View>

      <View style={styles.actionsRow}>
        <PrimaryButton
          label={
            quickAddOpen
              ? t('hr.selfOnboarding.quickAdd.closeBtn')
              : t('hr.selfOnboarding.quickAdd.openBtn')
          }
          disabled={isReadOnly || busyActionKey !== null}
          onPress={handleToggleQuickAdd}
        />
        <SecondaryButton
          label={t('hr.selfOnboarding.refresh')}
          disabled={isReadOnly || busyActionKey !== null}
          onPress={() => {
            void qc.invalidateQueries({ queryKey: hrSelfOnboardingScopeKey(serverUrl, orgSlug) });
          }}
        />
      </View>

      {needsMfaStepUp ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            disabled={isReadOnly || verifyingMfa}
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

      {/* Fallback Pending-Invites Revoke Sheet when target employee is not visible in the current roster page */}
      {pendingInvitesTarget && !pendingTargetVisibleInRoster
        ? renderPendingInvitesPanel(pendingInvitesTarget)
        : null}

      {/* Volatile One-Time Magic Link Share Banner (memory only, never persisted) */}
      {activeLink ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.primary, backgroundColor: palette.background, gap: 8 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.selfOnboarding.share.heading', { name: activeLink.displayName })}
          </Text>
          <Body tone="muted">{t('hr.selfOnboarding.share.hint')}</Body>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.selfOnboarding.share.expiresAt', {
              date: formatDateTimeShort(activeLink.expiresAt, locale),
            })}
          </Text>
          <Text
            selectable
            style={[
              styles.body,
              {
                color: palette.text,
                backgroundColor: palette.surface,
                padding: 10,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: palette.border,
              },
            ]}
          >
            {activeLink.url}
          </Text>
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                sharingLink
                  ? t('hr.selfOnboarding.share.sharing')
                  : t('hr.selfOnboarding.share.shareBtn')
              }
              busy={sharingLink}
              disabled={sharingLink || copyingLink}
              onPress={() => void handleShareLink(activeLink)}
            />
            <SecondaryButton
              label={
                copyingLink
                  ? t('hr.selfOnboarding.share.copying')
                  : t('hr.selfOnboarding.share.copyBtn')
              }
              busy={copyingLink}
              disabled={sharingLink || copyingLink}
              onPress={() => void handleCopyLink(activeLink)}
            />
            <SecondaryButton
              label={t('hr.selfOnboarding.share.hideBtn')}
              onPress={handleHideQuickAddLink}
            />
          </View>
        </View>
      ) : null}

      {/* Quick-Add Employee Collapsible Sheet */}
      {quickAddOpen ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.background, gap: 10 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.selfOnboarding.quickAdd.title')}
          </Text>
          <Body tone="muted">
            {t('hr.selfOnboarding.quickAdd.subtitle', { currency })}
          </Body>

          {pendingRetry ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('hr.selfOnboarding.quickAdd.retryNotice', { name: pendingRetry.displayName })}
              </Body>
            </Banner>
          ) : (
            <View style={{ gap: 8 }}>
              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.nameLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                  value={displayName}
                  onChangeText={setDisplayName}
                  placeholder={t('hr.selfOnboarding.quickAdd.namePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.selfOnboarding.quickAdd.nameLabel')}
                  editable={busyActionKey === null && !isReadOnly}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.wageLabel', { currency })}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                  value={baseWage}
                  onChangeText={setBaseWage}
                  keyboardType="decimal-pad"
                  placeholder={t('hr.selfOnboarding.quickAdd.wagePlaceholder', { currency })}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.selfOnboarding.quickAdd.wageLabel', { currency })}
                  editable={busyActionKey === null && !isReadOnly}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.jobTitleLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                  value={jobTitle}
                  onChangeText={setJobTitle}
                  placeholder={t('hr.selfOnboarding.quickAdd.jobTitlePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.selfOnboarding.quickAdd.jobTitleLabel')}
                  editable={busyActionKey === null && !isReadOnly}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.phoneLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                  value={phone}
                  onChangeText={setPhone}
                  keyboardType="phone-pad"
                  placeholder={t('hr.selfOnboarding.quickAdd.phonePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.selfOnboarding.quickAdd.phoneLabel')}
                  editable={busyActionKey === null && !isReadOnly}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.startDateLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                    },
                  ]}
                  value={effectiveFrom}
                  onChangeText={setEffectiveFrom}
                  placeholder={t('hr.selfOnboarding.quickAdd.startDatePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('hr.selfOnboarding.quickAdd.startDateLabel')}
                  editable={busyActionKey === null && !isReadOnly}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('hr.selfOnboarding.quickAdd.contractLabel')}
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.actionsRow}
                >
                  {HR_SELF_ONBOARDING_CONTRACT_TYPES.map((ct) => (
                    <ChoiceChip
                      key={ct}
                      label={t(contractTypeLabelKey(ct))}
                      selected={contractType === ct}
                      disabled={busyActionKey !== null || isReadOnly}
                      onPress={() => setContractType(ct)}
                    />
                  ))}
                </ScrollView>
              </View>

              {contractType === 'fixed_term' ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfOnboarding.quickAdd.termMonthsLabel')}
                  </Text>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                      },
                    ]}
                    value={termMonths}
                    onChangeText={setTermMonths}
                    keyboardType="number-pad"
                    placeholder={t('hr.selfOnboarding.quickAdd.termMonthsPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('hr.selfOnboarding.quickAdd.termMonthsLabel')}
                    editable={busyActionKey === null && !isReadOnly}
                  />
                </View>
              ) : null}

              {showVnRegion ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.selfOnboarding.quickAdd.regionLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {HR_SELF_ONBOARDING_VN_REGIONS.map((reg) => (
                      <ChoiceChip
                        key={reg}
                        label={t('hr.selfOnboarding.quickAdd.regionOption', { region: reg })}
                        selected={region === reg}
                        disabled={busyActionKey !== null || isReadOnly}
                        onPress={() => setRegion(reg)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}
            </View>
          )}

          {ambiguousAddConfirm && !pendingRetry ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('hr.selfOnboarding.quickAdd.ambiguousAddNotice', {
                  name: ambiguousAddConfirm.hint.displayName,
                })}
              </Body>
              {ambiguousAddConfirm.status === 'checking' ? (
                <View style={{ paddingVertical: 6, alignItems: 'center', gap: 6 }}>
                  <ActivityIndicator
                    accessibilityLabel={t('hr.selfOnboarding.quickAdd.ambiguousChecking')}
                  />
                  <Body tone="muted">{t('hr.selfOnboarding.quickAdd.ambiguousChecking')}</Body>
                </View>
              ) : ambiguousAddConfirm.status === 'failed' ? (
                <View style={{ gap: 8 }}>
                  <Body tone="danger">{t('hr.selfOnboarding.quickAdd.ambiguousCheckFailed')}</Body>
                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={t('hr.selfOnboarding.quickAdd.ambiguousRetryCheckBtn')}
                      disabled={isReadOnly || busyActionKey !== null}
                      onPress={() => void runAmbiguousAddCheck(ambiguousAddConfirm.hint, true)}
                    />
                    <SecondaryButton
                      label={t('hr.selfOnboarding.quickAdd.cancelAmbiguousBtn')}
                      disabled={busyActionKey !== null}
                      onPress={() => {
                        resetQuickAddDraft();
                        setQuickAddOpen(false);
                      }}
                    />
                  </View>
                </View>
              ) : (
                <View style={{ gap: 8 }}>
                  {ambiguousAddConfirm.truncated ? (
                    <Body tone="warning">
                      {t('hr.selfOnboarding.quickAdd.ambiguousTruncatedWarning')}
                    </Body>
                  ) : null}
                  {ambiguousAddConfirm.matches.map((match) => {
                    const emp = match.employee;
                    const completeness = resolveEmployeeCompletenessView(emp, localizationPack);
                    const detailParts = [
                      emp.jobTitle,
                      emp.departmentName,
                      emp.current?.effectiveFrom
                        ? t('hr.selfOnboarding.quickAdd.matchStartDate', {
                            date: formatDateShort(emp.current.effectiveFrom, locale),
                          })
                        : null,
                      emp.current?.baseWage
                        ? formatHrMoney(emp.current.baseWage, currency, locale)
                        : null,
                    ].filter((part): part is string => Boolean(part && part.trim().length > 0));
                    const useExistingLabel = t('hr.selfOnboarding.quickAdd.useExistingBtn', {
                      name: emp.displayName,
                    });
                    const handleSelectMatch = () => {
                      resetQuickAddDraft();
                      setQuickAddOpen(false);
                      void handleGenerateLinkForEmployee(emp);
                    };

                    return (
                      <View
                        key={`match:${emp.id}`}
                        style={[
                          styles.card,
                          {
                            borderColor: match.likelyPreExisting
                              ? palette.warning
                              : palette.border,
                            backgroundColor: palette.surface,
                            gap: 6,
                          },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                            {emp.displayName}
                          </Text>
                          <Badge
                            tone={match.likelyPreExisting ? 'warn' : 'info'}
                            label={t(
                              match.likelyPreExisting
                                ? 'hr.selfOnboarding.quickAdd.preExistingBadge'
                                : 'hr.selfOnboarding.quickAdd.possibleNewMatchBadge',
                            )}
                          />
                        </View>
                        {detailParts.length > 0 ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {detailParts.join(' · ')}
                          </Text>
                        ) : null}
                        <View style={styles.actionsRow}>
                          <Badge
                            tone={completeness.isComplete ? 'success' : 'info'}
                            label={t('hr.selfOnboarding.roster.progressBadge', {
                              done: String(completeness.done),
                              total: String(completeness.total),
                            })}
                          />
                          {emp.hasIdentityNumber || emp.hasAccountNumber ? (
                            <Badge
                              tone="warn"
                              label={t('hr.selfOnboarding.quickAdd.matchHasIdOrBank')}
                            />
                          ) : null}
                        </View>
                        {match.likelyPreExisting ? (
                          <SecondaryButton
                            label={useExistingLabel}
                            disabled={isReadOnly || busyActionKey !== null}
                            onPress={handleSelectMatch}
                          />
                        ) : (
                          <PrimaryButton
                            label={useExistingLabel}
                            disabled={isReadOnly || busyActionKey !== null}
                            onPress={handleSelectMatch}
                          />
                        )}
                      </View>
                    );
                  })}
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('hr.selfOnboarding.quickAdd.confirmCreateAnywayBtn')}
                      disabled={isReadOnly || busyActionKey !== null}
                      onPress={() => void handleQuickAddSubmit(true)}
                    />
                    <SecondaryButton
                      label={t('hr.selfOnboarding.quickAdd.cancelAmbiguousBtn')}
                      disabled={busyActionKey !== null}
                      onPress={() => {
                        resetQuickAddDraft();
                        setQuickAddOpen(false);
                      }}
                    />
                  </View>
                </View>
              )}
            </Banner>
          ) : (
            <PrimaryButton
              label={
                busyActionKey === 'quick-add'
                  ? t('hr.selfOnboarding.quickAdd.submitting')
                  : pendingRetry
                    ? t('hr.selfOnboarding.quickAdd.retryLinkBtn')
                    : t('hr.selfOnboarding.quickAdd.submitBtn')
              }
              busy={busyActionKey === 'quick-add'}
              disabled={isReadOnly || busyActionKey !== null}
              onPress={() => void handleQuickAddSubmit()}
            />
          )}
        </View>
      ) : null}

      {/* 1-Tap Self-Onboarding Review Queue */}
      <View style={{ gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.selfOnboarding.review.heading', { count: String(submittedInvites.length) })}
          </Text>
          <Body tone="muted">{t('hr.selfOnboarding.review.subtitle')}</Body>
        </View>

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.selfOnboarding.offlineReadOnly')}</Body>
          </Banner>
        ) : invitesQuery.isPending ||
        (invitesQuery.isError && invitesQuery.error.message === 'stale-session') ? (
          <View style={{ paddingVertical: 10, alignItems: 'center', gap: 6 }}>
            <ActivityIndicator accessibilityLabel={t('hr.selfOnboarding.loading')} />
            <Body tone="muted">{t('hr.selfOnboarding.loading')}</Body>
          </View>
        ) : invitesQuery.isError ? (
          <Banner tone="danger">
            <Body tone="danger">
              {t(selfOnboardingFailureMessageKey(invitesQuery.error.reason ?? 'refused'))}
            </Body>
            <SecondaryButton label={t('home.retry')} onPress={() => void invitesQuery.refetch()} />
          </Banner>
        ) : submittedInvites.length === 0 ? (
          <Banner tone="info">
            <Body tone="muted">{t('hr.selfOnboarding.review.empty')}</Body>
          </Banner>
        ) : (
          <View style={{ gap: 10 }}>
            {submittedInvites.map((invite) => {
              const maskedIndicators = getVisibleMaskedIndicators(invite, localizationPack);
              const revealed = volatile.revealedByInviteId[invite.id] ?? null;
              const isRevealing = busyActionKey === `reveal:${invite.id}`;
              const isApproving = busyActionKey === `approve:${invite.id}`;
              const isRejecting = busyActionKey === `reject:${invite.id}`;
              const anyBusy = busyActionKey !== null;
              const bankSummary = revealed ? formatBankSummary(revealed) : null;

              return (
                <View
                  key={invite.id}
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {invite.displayName ?? invite.email ?? invite.id}
                    </Text>
                    <Badge
                      tone={selfOnboardingStatusBadgeTone(invite.status)}
                      label={t(selfOnboardingStatusLabelKey(invite.status))}
                    />
                  </View>

                  <View style={styles.actionsRow}>
                    {invite.submittedAt ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.selfOnboarding.review.submittedAt', {
                          date: formatDateTimeShort(invite.submittedAt, locale),
                        })}
                      </Text>
                    ) : null}
                    {invite.dependentsCount > 0 ? (
                      <Badge
                        tone="info"
                        label={t('hr.selfOnboarding.review.dependentsCount', {
                          count: String(invite.dependentsCount),
                        })}
                      />
                    ) : null}
                  </View>

                  <View style={styles.actionsRow}>
                    {maskedIndicators.map((indicator) => (
                      <Badge
                        key={indicator.key}
                        tone={indicator.present ? 'success' : 'warn'}
                        label={t(
                          indicator.present
                            ? 'hr.selfOnboarding.review.maskedPresent'
                            : 'hr.selfOnboarding.review.maskedMissing',
                          { label: t(indicator.labelKey) },
                        )}
                      />
                    ))}
                  </View>

                  {revealed ? (
                    <Banner tone="info">
                      <Body tone="muted">{t('hr.selfOnboarding.review.revealedNotice')}</Body>
                      {revealed.phone ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailPhone', { value: revealed.phone })}
                        </Body>
                      ) : null}
                      {revealed.birthDate ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailBirthDate', {
                            value: formatDateShort(revealed.birthDate, locale),
                          })}
                        </Body>
                      ) : null}
                      {revealed.address ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailAddress', { value: revealed.address })}
                        </Body>
                      ) : null}
                      {revealed.emergencyContact ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailEmergencyContact', {
                            value: revealed.emergencyContact,
                          })}
                        </Body>
                      ) : null}
                      {revealed.nationalId ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailNationalId', {
                            value: revealed.nationalId,
                          })}
                        </Body>
                      ) : null}
                      {revealed.taxCode ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailTaxCode', { value: revealed.taxCode })}
                        </Body>
                      ) : null}
                      {!isGlobal && revealed.insuranceNumber ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailInsurance', {
                            value: revealed.insuranceNumber,
                          })}
                        </Body>
                      ) : null}
                      {bankSummary ? (
                        <Body>
                          {t('hr.selfOnboarding.review.detailBank', { value: bankSummary })}
                        </Body>
                      ) : null}
                      {revealed.dependents.length > 0 ? (
                        <View style={{ gap: 4 }}>
                          <Body tone="muted">
                            {t(
                              isGlobal
                                ? 'hr.selfOnboarding.review.detailDependentsTitleGlobal'
                                : 'hr.selfOnboarding.review.detailDependentsTitle',
                              { count: String(revealed.dependents.length) },
                            )}
                          </Body>
                          {revealed.dependents.map((dep, idx) => {
                            const relation = t(dependentRelationshipLabelKey(dep.relationship));
                            const label = dep.birthDate
                              ? t('hr.selfOnboarding.review.detailDependentRowWithBirth', {
                                  name: dep.fullName,
                                  relation,
                                  date: formatDateShort(dep.birthDate, locale),
                                })
                              : t('hr.selfOnboarding.review.detailDependentRow', {
                                  name: dep.fullName,
                                  relation,
                                });
                            return (
                              <Body key={`dep:${idx}:${dep.fullName}`}>{`• ${label}`}</Body>
                            );
                          })}
                        </View>
                      ) : null}
                      <SecondaryButton
                        label={t('hr.selfOnboarding.review.hideBtn')}
                        onPress={() => handleHideRevealedInvite(invite.id)}
                      />
                    </Banner>
                  ) : (
                    <SecondaryButton
                      label={
                        isRevealing
                          ? t('hr.selfOnboarding.review.revealing')
                          : t('hr.selfOnboarding.review.revealBtn')
                      }
                      busy={isRevealing}
                      disabled={isReadOnly || anyBusy}
                      onPress={() => void handleRevealInvite(invite)}
                    />
                  )}

                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={
                        isApproving
                          ? t('hr.selfOnboarding.review.approving')
                          : t('hr.selfOnboarding.review.approveBtn')
                      }
                      busy={isApproving}
                      disabled={isReadOnly || anyBusy}
                      onPress={() => void handleApproveInvite(invite)}
                    />
                    <DangerButton
                      label={
                        isRejecting
                          ? t('hr.selfOnboarding.review.rejecting')
                          : t('hr.selfOnboarding.review.rejectBtn')
                      }
                      busy={isRejecting}
                      disabled={isReadOnly || anyBusy}
                      onPress={() => void handleRejectInvite(invite)}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* HR Ops Employee Roster with Missing-Docs Badges & 5 Filter Pills */}
      <View style={{ gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.selfOnboarding.roster.heading', { count: String(employees.length) })}
          </Text>
          <Body tone="muted">{t('hr.selfOnboarding.roster.subtitle')}</Body>
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="tablist"
          accessibilityLabel={t('hr.selfOnboarding.roster.filterA11y')}
          style={{ flexGrow: 0 }}
          contentContainerStyle={styles.actionsRow}
        >
          {HR_SELF_ONBOARDING_ROSTER_FILTERS.map((filter) => (
            <ChoiceChip
              key={filter}
              accessibilityRole="tab"
              label={t(rosterFilterLabelKey(filter))}
              selected={rosterFilter === filter}
              disabled={busyActionKey !== null}
              onPress={() => {
                setRosterFilter(filter);
                setRosterExpanded(false);
              }}
            />
          ))}
        </ScrollView>

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{t('hr.selfOnboarding.offlineReadOnly')}</Body>
          </Banner>
        ) : employeesQuery.isPending ||
        (employeesQuery.isError && employeesQuery.error.message === 'stale-session') ? (
          <View style={{ paddingVertical: 10, alignItems: 'center', gap: 6 }}>
            <ActivityIndicator accessibilityLabel={t('hr.selfOnboarding.loading')} />
            <Body tone="muted">{t('hr.selfOnboarding.loading')}</Body>
          </View>
        ) : employeesQuery.isError ? (
          <Banner tone="danger">
            <Body tone="danger">
              {t(selfOnboardingFailureMessageKey(employeesQuery.error.reason ?? 'refused'))}
            </Body>
            <SecondaryButton
              label={t('home.retry')}
              onPress={() => void employeesQuery.refetch()}
            />
          </Banner>
        ) : employees.length === 0 ? (
          <Banner tone="info">
            <Body tone="muted">{t('hr.selfOnboarding.roster.empty')}</Body>
          </Banner>
        ) : (
          <View style={{ gap: 10 }}>
            {employees.length >= HR_SELF_ONBOARDING_VERIFY_LIMIT ? (
              <Banner tone="info">
                <Body tone="muted">{t('hr.selfOnboarding.roster.truncatedNotice')}</Body>
              </Banner>
            ) : null}
            {visibleEmployees.map((emp) => {
              const completeness = resolveEmployeeCompletenessView(emp, localizationPack);
              const metaParts = [emp.jobTitle, emp.departmentName]
                .filter((part): part is string => Boolean(part && part.trim().length > 0))
                .join(' · ');
              const isSendingLink = busyActionKey === `link:${emp.id}`;
              const isPendingPanelOpen = pendingInvitesTarget?.employeeId === emp.id;

              return (
                <View
                  key={emp.id}
                  style={[
                    styles.card,
                    {
                      borderColor: completeness.hasPayrollBlocker
                        ? palette.danger
                        : palette.border,
                      backgroundColor: palette.background,
                      gap: 8,
                    },
                  ]}
                >
                  <View style={styles.row}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {emp.displayName}
                      </Text>
                      {metaParts.length > 0 ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>{metaParts}</Text>
                      ) : null}
                    </View>
                    <Badge
                      tone={
                        completeness.isComplete
                          ? 'success'
                          : completeness.hasPayrollBlocker
                            ? 'danger'
                            : 'warn'
                      }
                      label={
                        completeness.isComplete
                          ? t('hr.selfOnboarding.roster.completeBadge')
                          : t('hr.selfOnboarding.roster.progressBadge', {
                              done: String(completeness.done),
                              total: String(completeness.total),
                            })
                      }
                    />
                  </View>

                  {emp.current ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.selfOnboarding.roster.baseWage', {
                        amount: formatHrMoney(emp.current.baseWage, currency, locale),
                      })}
                    </Text>
                  ) : null}

                  <View style={styles.actionsRow}>
                    {completeness.latestStatus ? (
                      <Badge
                        tone={selfOnboardingStatusBadgeTone(completeness.latestStatus)}
                        label={t(selfOnboardingStatusLabelKey(completeness.latestStatus))}
                      />
                    ) : null}

                    {completeness.payrollBlockingMissing.map((field) => (
                      <Badge
                        key={`pb:${field}`}
                        tone="danger"
                        label={t('hr.selfOnboarding.roster.payrollBlockerPrefix', {
                          field: t(payrollBlockingFieldLabelKey(field, localizationPack)),
                        })}
                      />
                    ))}

                    {completeness.profileDocsMissing.map((docKey) => (
                      <Badge
                        key={`doc:${docKey}`}
                        tone="warn"
                        label={t('hr.selfOnboarding.roster.missingDocPrefix', {
                          doc: t(profileDocMissingLabelKey(docKey, localizationPack)),
                        })}
                      />
                    ))}
                  </View>

                  {!completeness.isComplete ||
                  completeness.hasPendingInvite ||
                  completeness.isPendingReview ||
                  isPendingPanelOpen ? (
                    <View style={styles.actionsRow}>
                      {!completeness.isComplete ? (
                        <SecondaryButton
                          label={
                            isSendingLink
                              ? t('hr.selfOnboarding.roster.sendingLink')
                              : t('hr.selfOnboarding.roster.sendLinkBtn')
                          }
                          busy={isSendingLink}
                          disabled={isReadOnly || busyActionKey !== null}
                          onPress={() => void handleGenerateLinkForEmployee(emp)}
                        />
                      ) : null}
                      {completeness.hasPendingInvite ||
                      completeness.isPendingReview ||
                      isPendingPanelOpen ? (
                        <SecondaryButton
                          label={
                            isPendingPanelOpen
                              ? t('hr.selfOnboarding.pending.hideBtn')
                              : t('hr.selfOnboarding.pending.manageBtn')
                          }
                          expanded={isPendingPanelOpen}
                          disabled={isReadOnly || busyActionKey !== null}
                          onPress={() => handleTogglePendingInvites(emp)}
                        />
                      ) : null}
                    </View>
                  ) : null}

                  {isPendingPanelOpen && pendingInvitesTarget
                    ? renderPendingInvitesPanel(pendingInvitesTarget)
                    : null}
                </View>
              );
            })}
            {hiddenEmployeeCount > 0 ? (
              <SecondaryButton
                label={t('hr.selfOnboarding.roster.showMoreBtn', {
                  count: String(hiddenEmployeeCount),
                })}
                onPress={() => setRosterExpanded(true)}
              />
            ) : rosterExpanded && employees.length > HR_SELF_ONBOARDING_ROSTER_PREVIEW_LIMIT ? (
              <SecondaryButton
                label={t('hr.selfOnboarding.roster.showLessBtn')}
                onPress={() => setRosterExpanded(false)}
              />
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}
