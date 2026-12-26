// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Subcontractor Work Packages, Progress Acceptance Certificate Approval,
// and Click-Only @{gm} Payment Certificate Audit Advisor Sheet (Wave 41A Slice 1, issue #12505).
// Manager-only RBAC (canManage === true); pure scaled-BigInt decimal math (zero JS floats);
// Decide Certificate modal pins expectedUpdatedAt / expectedSubcontractUpdatedAt on open so
// background refetches never overwrite user choices or concurrency tokens; explicit "Reload latest"
// on PROJECT_SUBCONTRACT_CERT_STALE / PROJECT_SUBCONTRACT_STALE; blocks recordExpense cleanly
// when linked BOQ line is archived; click-only @{gm} advisor never auto-runs.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import type { SharePort } from '../../platform/share.ts';
import { t } from '../../runtime.ts';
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
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  formatDateShort,
  formatDateTimeShort,
  formatMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { ScopedFieldOpsIdempotencyStore } from './field-ops-model.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { SubcontractAdvisorCard } from './SubcontractAdvisorCard.tsx';
import {
  SUBCONTRACT_CERT_EDITABLE_STATUSES,
  SUBCONTRACT_CODE_MAX,
  SUBCONTRACT_DEFAULT_LIMIT,
  SUBCONTRACT_INSPECTION_NOTES_MAX,
  SUBCONTRACT_SCOPE_SUMMARY_MAX,
  SUBCONTRACT_STATUSES,
  SUBCONTRACT_STATUS_FILTERS,
  SUBCONTRACT_TITLE_MAX,
  SUBCONTRACT_VENDOR_CONTACT_MAX,
  SUBCONTRACT_VENDOR_NAME_MAX,
  SUBCONTRACT_WORK_SUMMARY_MAX,
  canAccessSubcontracts,
  canApproveSubcontractCert,
  canCreateCertForSubcontract,
  canDeleteSubcontractCert,
  canDeleteSubcontractPackage,
  canEditSubcontractCert,
  canLoadMoreSubcontracts,
  canMutateSubcontracts,
  canRejectSubcontractCert,
  computeOverContractProjection,
  computeSubcontractBoqVariance,
  computeSubcontractCertPreview,
  computeSubcontractProgressBarPct,
  createDecideCertSnapshot,
  createProjectSubcontractCertOnServer,
  createProjectSubcontractOnServer,
  createSubcontractsActionLock,
  createSubcontractsRequestFence,
  decideProjectSubcontractCertOnServer,
  deleteProjectSubcontractCertOnServer,
  deleteProjectSubcontractOnServer,
  getProjectSubcontractOnServer,
  getProjectSubcontractSummaryOnServer,
  isLinkedBudgetLineArchived,
  isSubcontractRemainingNegative,
  isValidLocalDateString,
  isValidSubcontractCode,
  listProjectSubcontractsOnServer,
  loadSubcontractBoqLinesOnServer,
  loadSubcontractSiteLogsOnServer,
  normalizeSubcontractMoneyInput,
  normalizeSubcontractRetentionPercent,
  resolveSubcontractProjectCurrency,
  sharedSubcontractsIdempotencyStore,
  shouldReinitDecideCertSnapshot,
  shouldRetainSubcontractIdempotencyKeyAfterError,
  subcontractCertStatusLabelKey,
  subcontractCertStatusTone,
  subcontractStatusLabelKey,
  subcontractStatusTone,
  toSubcontractInputAmountString,
  updateProjectSubcontractCertOnServer,
  updateProjectSubcontractOnServer,
  type DecideCertPinnedSnapshot,
  type SubcontractBoqPickerLine,
  type SubcontractCertEditableStatus,
  type SubcontractCertItem,
  type SubcontractCurrency,
  type SubcontractDetailApiResult,
  type SubcontractItem,
  type SubcontractListCursor,
  type SubcontractSiteLogPickerItem,
  type SubcontractStatus,
  type SubcontractStatusFilter,
  type SubcontractSummary,
  type SubcontractsActionOutcome,
  type SubcontractsClient,
} from './subcontracts-model.ts';

export interface ProjectSubcontractsTarget {
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectSubcontractsSheetProps {
  client: SubcontractsClient;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  projectCurrency?: string | null;
  locale: Locale;
  todayIso: string;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: RandomBytesPort;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  sharePort?: SharePort;
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

export function ProjectSubcontractsSheet(props: ProjectSubcontractsSheetProps) {
  const {
    client,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    projectStatus,
    canManage,
    projectCurrency,
    locale,
    todayIso,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    idempotencyStore = sharedSubcontractsIdempotencyStore,
    sharePort,
    isScopeStillActive,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const scopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}`;
  const idemScopeKey = `${scopeKey}|${projectId}`;
  const allowed = canAccessSubcontracts(canManage);
  const isArchived = projectStatus === 'archived';
  const [loadedProjectCurrency, setLoadedProjectCurrency] = useState<string | null>(null);
  const effectiveProjectCurrencyInput = projectCurrency ?? loadedProjectCurrency;
  const resolvedProjectCurrency = resolveSubcontractProjectCurrency(effectiveProjectCurrencyInput);

  // List, summary, pagination, and detail state
  const [statusFilter, setStatusFilter] = useState<SubcontractStatusFilter>('all');
  const [items, setItems] = useState<SubcontractItem[]>([]);
  const [nextCursor, setNextCursor] = useState<SubcontractListCursor | null>(null);
  const [summary, setSummary] = useState<SubcontractSummary | null>(null);
  const [serverCanMutate, setServerCanMutate] = useState<boolean>(canManage);
  const [viewAccessRevoked, setViewAccessRevoked] = useState<boolean>(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<SubcontractDetailApiResult | null>(null);
  const [expandedSiteLogCertId, setExpandedSiteLogCertId] = useState<string | null>(null);

  const [loadingList, setLoadingList] = useState<boolean>(allowed);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Picker data (BOQ budget lines + Daily Site Logs)
  const [boqLines, setBoqLines] = useState<SubcontractBoqPickerLine[]>([]);
  const [siteLogs, setSiteLogs] = useState<SubcontractSiteLogPickerItem[]>([]);
  const [periodSiteLogs, setPeriodSiteLogs] = useState<SubcontractSiteLogPickerItem[]>([]);

  // Package Create / Edit Modal State
  const [pkgModalOpen, setPkgModalOpen] = useState(false);
  const [pkgModalMode, setPkgModalMode] = useState<'create' | 'edit'>('create');
  const [pkgEditingId, setPkgEditingId] = useState<string | null>(null);
  const [pkgExpectedUpdatedAt, setPkgExpectedUpdatedAt] = useState('');
  const [pkgSnapshotUpdatedAt, setPkgSnapshotUpdatedAt] = useState('');
  const [pkgWaitingReload, setPkgWaitingReload] = useState(false);
  const [pkgCode, setPkgCode] = useState('');
  const [pkgStatus, setPkgStatus] = useState<SubcontractStatus>('active');
  const [pkgVendorName, setPkgVendorName] = useState('');
  const [pkgVendorContact, setPkgVendorContact] = useState('');
  const [pkgTitle, setPkgTitle] = useState('');
  const [pkgBudgetLineId, setPkgBudgetLineId] = useState<string | null>(null);
  const [pkgContractAmount, setPkgContractAmount] = useState('');
  const [pkgRetentionPct, setPkgRetentionPct] = useState('5');
  const [pkgStartDate, setPkgStartDate] = useState('');
  const [pkgDueDate, setPkgDueDate] = useState('');
  const [pkgScopeSummary, setPkgScopeSummary] = useState('');
  const [pkgFormError, setPkgFormError] = useState<string | null>(null);
  const [pkgStaleConflict, setPkgStaleConflict] = useState(false);

  // Certificate Create / Edit Modal State
  const [certModalOpen, setCertModalOpen] = useState(false);
  const [certModalMode, setCertModalMode] = useState<'create' | 'edit'>('create');
  const [certEditingId, setCertEditingId] = useState<string | null>(null);
  const [certExpectedUpdatedAt, setCertExpectedUpdatedAt] = useState('');
  const [certSnapshotUpdatedAt, setCertSnapshotUpdatedAt] = useState('');
  const [certWaitingReload, setCertWaitingReload] = useState(false);
  const [certPeriodFrom, setCertPeriodFrom] = useState(todayIso);
  const [certPeriodTo, setCertPeriodTo] = useState(todayIso);
  const [certSiteLogId, setCertSiteLogId] = useState<string | null>(null);
  const [certClaimedAmount, setCertClaimedAmount] = useState('');
  const [certCertifiedAmount, setCertCertifiedAmount] = useState('');
  const [certRetentionHeld, setCertRetentionHeld] = useState('');
  const [certRetentionTouched, setCertRetentionTouched] = useState(false);
  const [certStatus, setCertStatus] = useState<SubcontractCertEditableStatus>('submitted');
  const [certWorkSummary, setCertWorkSummary] = useState('');
  const [certInspectionNotes, setCertInspectionNotes] = useState('');
  const [certFormError, setCertFormError] = useState<string | null>(null);
  const [certStaleConflict, setCertStaleConflict] = useState(false);

  // Decide Certificate Modal State (pins expectedUpdatedAt / expectedSubcontractUpdatedAt on open)
  const [decideCertId, setDecideCertId] = useState<string | null>(null);
  const [decideSnapshot, setDecideSnapshot] = useState<DecideCertPinnedSnapshot | null>(null);
  const [decideWaitingReload, setDecideWaitingReload] = useState(false);
  const [decideError, setDecideError] = useState<string | null>(null);
  const [decideStaleConflict, setDecideStaleConflict] = useState(false);

  const mountedRef = useRef(true);
  const listFenceRef = useRef(createSubcontractsRequestFence());
  const detailFenceRef = useRef(createSubcontractsRequestFence());
  const siteLogsFenceRef = useRef(createSubcontractsRequestFence());
  const lockRef = useRef(createSubcontractsActionLock());
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevRefreshTokenRef = useRef(refreshToken);
  const prevOfflineRef = useRef(isOfflineOrReadOnly);

  useEffect(() => {
    mountedRef.current = true;
    const listFence = listFenceRef.current;
    const detailFence = detailFenceRef.current;
    const siteLogsFence = siteLogsFenceRef.current;
    return () => {
      mountedRef.current = false;
      listFence.invalidate();
      detailFence.invalidate();
      siteLogsFence.invalidate();
    };
  }, []);

  const canStillApply = useCallback((targetProjectId: string) => {
    if (!mountedRef.current) return false;
    if (activeProjectIdRef.current !== targetProjectId) return false;
    if (isScopeStillActiveRef.current && !isScopeStillActiveRef.current()) return false;
    return true;
  }, []);

  const syncBusySet = useCallback(() => {
    setBusyKeys(lockRef.current.lockedKeys());
  }, []);

  const effectiveCanManage = allowed && !viewAccessRevoked;
  const canMutate =
    canMutateSubcontracts(effectiveCanManage && serverCanMutate, projectStatus) &&
    !isOfflineOrReadOnly;
  const canLoadMore = canLoadMoreSubcontracts({
    hasNextCursor: nextCursor !== null,
    loadingMore,
    loadingList,
    refreshing,
    isOfflineOrReadOnly,
    allowed: effectiveCanManage,
  });
  const effectiveCurrency: SubcontractCurrency =
    selectedDetail?.subcontract.currency ??
    summary?.currency ??
    resolvedProjectCurrency ??
    'VND';

  const loadDetail = useCallback(
    async (subcontractId: string, opts?: { silent?: boolean }) => {
      if (!allowed || isOfflineOrReadOnly) return;
      const targetProjectId = projectId;
      const token = detailFenceRef.current.next(`${scopeKey}|${subcontractId}`, targetProjectId);
      if (!opts?.silent) setLoadingDetail(true);
      setDetailError(null);

      const outcome = await getProjectSubcontractOnServer({
        client,
        projectId: targetProjectId,
        subcontractId,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });

      if (!canStillApply(targetProjectId) || !detailFenceRef.current.isCurrent(token)) return;
      setLoadingDetail(false);

      if (!outcome.ok) {
        if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
          setDetailError(t('stepUp.kernel'));
        } else if (outcome.kind === 'forbidden') {
          setViewAccessRevoked(true);
          setServerCanMutate(false);
          setSelectedDetail(null);
          setDetailError(t('teamwork.subcontracts.restrictedBanner'));
        } else {
          setDetailError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }

      setViewAccessRevoked(false);
      setServerCanMutate(outcome.value.canManage);
      setSelectedDetail(outcome.value);
    },
    [allowed, canStillApply, client, isOfflineOrReadOnly, projectId, scopeKey],
  );

  const loadListAndSummary = useCallback(
    async (opts: { isRefresh: boolean; filter?: SubcontractStatusFilter; preserveFeedback?: boolean }) => {
      if (!allowed) {
        setLoadingList(false);
        return;
      }
      const activeFilter = opts.filter ?? statusFilter;
      const targetProjectId = projectId;
      const token = listFenceRef.current.next(`${scopeKey}|${activeFilter}`, targetProjectId);
      setLoadingMore(false);
      if (opts.isRefresh) {
        setRefreshing(true);
      } else {
        setLoadingList(true);
      }
      setListError(null);
      setNeedsMfa(false);
      if (!opts.preserveFeedback) {
        setFeedback(null);
      }

      if (isOfflineOrReadOnly) {
        if (canStillApply(targetProjectId) && listFenceRef.current.isCurrent(token)) {
          setLoadingList(false);
          setRefreshing(false);
        }
        return;
      }

      const [listOutcome, summaryOutcome, loadedBoq, loadedSiteLogs] = await Promise.all([
        listProjectSubcontractsOnServer({
          client,
          projectId: targetProjectId,
          ...(activeFilter !== 'all' ? { status: activeFilter } : {}),
          limit: SUBCONTRACT_DEFAULT_LIMIT,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        }),
        getProjectSubcontractSummaryOnServer({
          client,
          projectId: targetProjectId,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        }),
        loadSubcontractBoqLinesOnServer({ client, projectId: targetProjectId }),
        loadSubcontractSiteLogsOnServer({ client, projectId: targetProjectId }),
      ]);

      if (!canStillApply(targetProjectId) || !listFenceRef.current.isCurrent(token)) return;
      setLoadingList(false);
      setRefreshing(false);
      setBoqLines(loadedBoq.lines);
      if (loadedBoq.projectCurrency) {
        setLoadedProjectCurrency(loadedBoq.projectCurrency);
      }
      setSiteLogs(loadedSiteLogs);

      if (!listOutcome.ok) {
        if (listOutcome.kind === 'mfa') {
          setNeedsMfa(true);
          setListError(t('stepUp.kernel'));
        } else if (listOutcome.kind === 'forbidden') {
          setViewAccessRevoked(true);
          setServerCanMutate(false);
          setItems([]);
          setNextCursor(null);
          setSummary(null);
          setSelectedDetail(null);
          setListError(t('teamwork.subcontracts.restrictedBanner'));
        } else if (listOutcome.kind === 'offline') {
          setListError(t('teamwork.subcontracts.offlineBanner', { gm: gmName }));
        } else {
          setListError(listOutcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }

      setViewAccessRevoked(false);
      setServerCanMutate(listOutcome.value.canManage);
      setItems(listOutcome.value.items);
      setNextCursor(listOutcome.value.nextCursor);
      setSummary(summaryOutcome.ok ? summaryOutcome.value.summary : listOutcome.value.summary);
    },
    [allowed, canStillApply, client, gmName, isOfflineOrReadOnly, projectId, scopeKey, statusFilter],
  );

  // Initial load & reset on project/scope change (never runs @Vy advisor!).
  useEffect(() => {
    listFenceRef.current.invalidate();
    detailFenceRef.current.invalidate();
    siteLogsFenceRef.current.invalidate();
    setStatusFilter('all');
    setItems([]);
    setNextCursor(null);
    setLoadingMore(false);
    setLoadingDetail(false);
    setLoadedProjectCurrency(null);
    setSummary(null);
    setViewAccessRevoked(false);
    setServerCanMutate(canManage);
    setSelectedId(null);
    setSelectedDetail(null);
    setExpandedSiteLogCertId(null);
    setBoqLines([]);
    setSiteLogs([]);
    setPeriodSiteLogs([]);
    setListError(null);
    setDetailError(null);
    setFeedback(null);
    setNeedsMfa(false);
    setPkgModalOpen(false);
    setCertModalOpen(false);
    setDecideCertId(null);
    setDecideSnapshot(null);
    if (allowed) {
      void loadListAndSummary({ isRefresh: false, filter: 'all' });
    } else {
      setLoadingList(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, scopeKey, allowed]);

  // Reload on MFA refresh or reconnect.
  useEffect(() => {
    const bumped = refreshToken !== prevRefreshTokenRef.current;
    const reconnected = prevOfflineRef.current && !isOfflineOrReadOnly;
    prevRefreshTokenRef.current = refreshToken;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if ((bumped || reconnected) && allowed) {
      void loadListAndSummary({ isRefresh: true, preserveFeedback: true });
      if (selectedId) {
        void loadDetail(selectedId, { silent: true });
      }
    }
  }, [refreshToken, isOfflineOrReadOnly, allowed, loadListAndSummary, loadDetail, selectedId]);

  // Load detail when selectedId changes.
  useEffect(() => {
    if (!allowed || !selectedId) {
      detailFenceRef.current.invalidate();
      setLoadingDetail(false);
      setSelectedDetail(null);
      setDetailError(null);
      return;
    }
    void loadDetail(selectedId);
  }, [allowed, selectedId, loadDetail]);

  // Period-scoped site logs fetch for Certificate form picker.
  useEffect(() => {
    if (!certModalOpen || isOfflineOrReadOnly || !allowed) return;
    const validFrom = isValidLocalDateString(certPeriodFrom) ? certPeriodFrom.trim() : undefined;
    const validTo = isValidLocalDateString(certPeriodTo) ? certPeriodTo.trim() : undefined;
    if (!validFrom && !validTo) return;
    if (validFrom && validTo && validTo < validFrom) return;
    const targetProjectId = projectId;
    const token = siteLogsFenceRef.current.next(
      `${scopeKey}|${validFrom ?? ''}|${validTo ?? ''}`,
      targetProjectId,
    );
    void (async () => {
      const loaded = await loadSubcontractSiteLogsOnServer({
        client,
        projectId: targetProjectId,
        fromDate: validFrom,
        toDate: validTo,
      });
      if (!canStillApply(targetProjectId) || !siteLogsFenceRef.current.isCurrent(token)) return;
      setPeriodSiteLogs(loaded);
    })();
  }, [certModalOpen, certPeriodFrom, certPeriodTo, isOfflineOrReadOnly, allowed, client, projectId, scopeKey, canStillApply]);

  // Sync Decide Certificate modal pinned concurrency snapshot cleanly:
  // NEVER resets on background refetches; re-inits ONLY on new cert open or explicit Reload Latest!
  const decidingCert: SubcontractCertItem | null = useMemo(() => {
    if (!decideCertId || !selectedDetail) return null;
    return selectedDetail.certs.find((c) => c.id === decideCertId) ?? null;
  }, [decideCertId, selectedDetail]);

  useEffect(() => {
    if (!decideCertId) {
      setDecideSnapshot(null);
      setDecideWaitingReload(false);
      setDecideError(null);
      setDecideStaleConflict(false);
      return;
    }
    if (selectedDetail && !loadingDetail && !decidingCert) {
      setDecideWaitingReload(false);
      setDecideCertId(null);
      setFeedback({ tone: 'warn', text: t('teamwork.subcontracts.error.staleCert') });
      return;
    }
    const subcontract = selectedDetail?.subcontract ?? null;
    const action = shouldReinitDecideCertSnapshot({
      open: Boolean(decideCertId),
      currentSnapshot: decideSnapshot,
      cert: decidingCert,
      subcontract,
      waitingReload: decideWaitingReload,
    });
    if (action === 'close-already-decided') {
      setDecideWaitingReload(false);
      setDecideCertId(null);
      setFeedback({ tone: 'warn', text: t('teamwork.subcontracts.error.staleCert') });
      return;
    }
    if (action === 'init' && decidingCert && subcontract) {
      const canApprove = canApproveSubcontractCert(decidingCert, subcontract, canMutate);
      setDecideSnapshot(
        createDecideCertSnapshot({
          cert: decidingCert,
          subcontract,
          budgetLine: selectedDetail?.budgetLine ?? null,
          canApprove,
          todayIso,
          locale,
        }),
      );
      setDecideWaitingReload(false);
      setDecideError(null);
      setDecideStaleConflict(false);
    }
  }, [
    decideCertId,
    decidingCert,
    selectedDetail,
    loadingDetail,
    decideSnapshot,
    decideWaitingReload,
    canMutate,
    todayIso,
    locale,
  ]);

  // Re-init Package Edit modal ONLY when pkgWaitingReload completes with a newer timestamp.
  useEffect(() => {
    if (!pkgModalOpen || pkgModalMode !== 'edit' || !pkgWaitingReload || !pkgEditingId) return;
    const latest =
      selectedDetail?.subcontract.id === pkgEditingId
        ? selectedDetail.subcontract
        : items.find((item) => item.id === pkgEditingId);
    if (!latest || latest.updatedAt === pkgSnapshotUpdatedAt) return;
    setPkgSnapshotUpdatedAt(latest.updatedAt);
    setPkgExpectedUpdatedAt(latest.updatedAt);
    setPkgWaitingReload(false);
    setPkgCode(latest.code);
    setPkgStatus(latest.status);
    setPkgVendorName(latest.vendorName);
    setPkgVendorContact(latest.vendorContact);
    setPkgTitle(latest.title);
    setPkgBudgetLineId(latest.budgetLineId);
    setPkgContractAmount(toSubcontractInputAmountString(latest.contractAmount, latest.currency));
    setPkgRetentionPct(latest.retentionPercent);
    setPkgStartDate(latest.startDate ?? '');
    setPkgDueDate(latest.dueDate ?? '');
    setPkgScopeSummary(latest.scopeSummary);
    setPkgStaleConflict(false);
    setPkgFormError(null);
  }, [pkgModalOpen, pkgModalMode, pkgWaitingReload, pkgEditingId, pkgSnapshotUpdatedAt, selectedDetail, items]);

  // Re-init Cert Edit modal ONLY when certWaitingReload completes with a newer timestamp.
  useEffect(() => {
    if (!certModalOpen || certModalMode !== 'edit' || !certWaitingReload || !certEditingId) return;
    const subcontract = selectedDetail?.subcontract;
    if (!subcontract || loadingDetail) return;
    const latest = selectedDetail?.certs.find((c) => c.id === certEditingId);
    if (!latest) {
      setCertWaitingReload(false);
      setCertModalOpen(false);
      setFeedback({ tone: 'warn', text: t('teamwork.subcontracts.error.staleCert') });
      return;
    }
    if (latest.updatedAt === certSnapshotUpdatedAt) return;
    if (latest.status !== 'draft' && latest.status !== 'submitted') {
      setCertWaitingReload(false);
      setCertModalOpen(false);
      setFeedback({ tone: 'warn', text: t('teamwork.subcontracts.error.staleCert') });
      return;
    }
    setCertSnapshotUpdatedAt(latest.updatedAt);
    setCertExpectedUpdatedAt(latest.updatedAt);
    setCertWaitingReload(false);
    setCertPeriodFrom(latest.periodFrom ?? '');
    setCertPeriodTo(latest.periodTo ?? '');
    setCertSiteLogId(latest.siteLogId);
    setCertClaimedAmount(toSubcontractInputAmountString(latest.claimedAmount, latest.currency));
    setCertCertifiedAmount(toSubcontractInputAmountString(latest.certifiedAmount, latest.currency));
    const autoBase = computeSubcontractCertPreview({
      claimedAmount: latest.claimedAmount,
      certifiedAmount: latest.certifiedAmount,
      retentionPercent: subcontract.retentionPercent,
      currency: latest.currency,
      locale,
      allowZeroCertified: true,
    });
    const matchesAuto = autoBase.ok && autoBase.retentionHeld === latest.retentionHeld;
    setCertRetentionHeld(
      matchesAuto ? '' : toSubcontractInputAmountString(latest.retentionHeld, latest.currency),
    );
    setCertRetentionTouched(!matchesAuto);
    setCertStatus(latest.status);
    setCertWorkSummary(latest.workSummary);
    setCertInspectionNotes(latest.inspectionNotes);
    setCertStaleConflict(false);
    setCertFormError(null);
  }, [
    certModalOpen,
    certModalMode,
    certWaitingReload,
    certEditingId,
    certSnapshotUpdatedAt,
    selectedDetail,
    loadingDetail,
    locale,
  ]);

  const handleFilterChange = (nextFilter: SubcontractStatusFilter) => {
    if (nextFilter === statusFilter || isOfflineOrReadOnly) return;
    setStatusFilter(nextFilter);
    setItems([]);
    setNextCursor(null);
    setLoadingMore(false);
    void loadListAndSummary({ isRefresh: false, filter: nextFilter, preserveFeedback: true });
  };

  const handleLoadMore = async () => {
    if (!nextCursor || !canLoadMore) return;
    const targetProjectId = projectId;
    const token = listFenceRef.current.next(`${scopeKey}|${statusFilter}|more`, targetProjectId);
    setLoadingMore(true);
    setListError(null);

    const outcome = await listProjectSubcontractsOnServer({
      client,
      projectId: targetProjectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      limit: SUBCONTRACT_DEFAULT_LIMIT,
      cursor: nextCursor,
      isOffline: isOfflineOrReadOnly,
      onKernelError: (err) => onKernelErrorRef.current?.(err),
    });

    if (!canStillApply(targetProjectId) || !listFenceRef.current.isCurrent(token)) return;
    setLoadingMore(false);

    if (!outcome.ok) {
      if (outcome.kind === 'mfa') {
        setNeedsMfa(true);
        setListError(t('stepUp.kernel'));
      } else if (outcome.kind === 'forbidden') {
        setViewAccessRevoked(true);
        setServerCanMutate(false);
        setItems([]);
        setNextCursor(null);
        setSummary(null);
        setSelectedDetail(null);
        setListError(t('teamwork.subcontracts.restrictedBanner'));
      } else {
        setListError(outcome.message?.trim() || t('teamwork.subcontracts.error.loadMoreFailed'));
      }
      return;
    }

    setItems((prev) => {
      const seen = new Set(prev.map((p) => p.id));
      const merged = [...prev];
      for (const item of outcome.value.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
      return merged;
    });
    setNextCursor(outcome.value.nextCursor);
  };

  const reloadAll = useCallback(() => {
    void loadListAndSummary({ isRefresh: true, preserveFeedback: true });
    if (selectedId) {
      void loadDetail(selectedId, { silent: true });
    }
  }, [loadListAndSummary, loadDetail, selectedId]);

  async function withSingleFlight(key: string, fn: () => Promise<void>): Promise<void> {
    if (!lockRef.current.tryAcquire(key)) return;
    syncBusySet();
    try {
      await fn();
    } finally {
      lockRef.current.release(key);
      if (mountedRef.current) syncBusySet();
    }
  }

  function finalizeIdempotency<T>(slotKey: string, outcome: SubcontractsActionOutcome<T>): void {
    if (outcome.ok || !shouldRetainSubcontractIdempotencyKeyAfterError(outcome.kind, outcome.code)) {
      idempotencyStore.clear(idemScopeKey, slotKey);
    }
  }

  // ---------------------------------------------------------------------------
  // Package Create / Edit / Delete Handlers
  // ---------------------------------------------------------------------------

  const openCreatePackageModal = () => {
    setPkgModalMode('create');
    setPkgEditingId(null);
    setPkgExpectedUpdatedAt('');
    setPkgSnapshotUpdatedAt('');
    setPkgWaitingReload(false);
    setPkgCode('');
    setPkgStatus('active');
    setPkgVendorName('');
    setPkgVendorContact('');
    setPkgTitle('');
    setPkgBudgetLineId(null);
    setPkgContractAmount('');
    setPkgRetentionPct('5');
    setPkgStartDate('');
    setPkgDueDate('');
    setPkgScopeSummary('');
    setPkgFormError(null);
    setPkgStaleConflict(false);
    setPkgModalOpen(true);
  };

  const openEditPackageModal = (pkg: SubcontractItem) => {
    setPkgModalMode('edit');
    setPkgEditingId(pkg.id);
    setPkgExpectedUpdatedAt(pkg.updatedAt);
    setPkgSnapshotUpdatedAt(pkg.updatedAt);
    setPkgWaitingReload(false);
    setPkgCode(pkg.code);
    setPkgStatus(pkg.status);
    setPkgVendorName(pkg.vendorName);
    setPkgVendorContact(pkg.vendorContact);
    setPkgTitle(pkg.title);
    setPkgBudgetLineId(pkg.budgetLineId);
    setPkgContractAmount(toSubcontractInputAmountString(pkg.contractAmount, pkg.currency));
    setPkgRetentionPct(pkg.retentionPercent);
    setPkgStartDate(pkg.startDate ?? '');
    setPkgDueDate(pkg.dueDate ?? '');
    setPkgScopeSummary(pkg.scopeSummary);
    setPkgFormError(null);
    setPkgStaleConflict(false);
    setPkgModalOpen(true);
  };

  const activeBoqPickerLines = useMemo(
    () =>
      boqLines.filter(
        (line) =>
          line.status !== 'archived' ||
          (pkgModalMode === 'edit' && pkgBudgetLineId === line.id),
      ),
    [boqLines, pkgModalMode, pkgBudgetLineId],
  );

  const handleSavePackage = async () => {
    if (!canMutate) {
      setPkgFormError(t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    setPkgFormError(null);
    setPkgStaleConflict(false);

    if (!pkgVendorName.trim()) {
      setPkgFormError(t('teamwork.subcontracts.error.vendorRequired'));
      return;
    }
    if (!pkgTitle.trim()) {
      setPkgFormError(t('teamwork.subcontracts.error.titleRequired'));
      return;
    }
    if (!isValidSubcontractCode(pkgCode)) {
      setPkgFormError(t('teamwork.subcontracts.error.codeInvalid'));
      return;
    }
    const targetCurrency: SubcontractCurrency =
      pkgModalMode === 'edit' && selectedDetail?.subcontract.id === pkgEditingId
        ? selectedDetail.subcontract.currency
        : effectiveCurrency;
    const normalizedAmount = normalizeSubcontractMoneyInput(pkgContractAmount, {
      allowZero: false,
      currency: targetCurrency,
      locale,
    });
    if (normalizedAmount === null) {
      setPkgFormError(t('teamwork.subcontracts.error.contractAmountInvalid'));
      return;
    }
    const normalizedRetention = normalizeSubcontractRetentionPercent(
      pkgRetentionPct.trim() === '' ? '0' : pkgRetentionPct,
    );
    if (normalizedRetention === null) {
      setPkgFormError(t('teamwork.subcontracts.error.retentionInvalid'));
      return;
    }
    const trimmedStart = pkgStartDate.trim() || null;
    const trimmedDue = pkgDueDate.trim() || null;
    if ((trimmedStart && !isValidLocalDateString(trimmedStart)) || (trimmedDue && !isValidLocalDateString(trimmedDue))) {
      setPkgFormError(t('teamwork.subcontracts.error.dateInvalid'));
      return;
    }
    if (trimmedStart && trimmedDue && trimmedDue < trimmedStart) {
      setPkgFormError(t('teamwork.subcontracts.error.dateOrderInvalid'));
      return;
    }

    const slotKey = pkgModalMode === 'create' ? 'pkg:create' : `pkg:update:${pkgEditingId ?? ''}`;
    const fingerprint = JSON.stringify([
      pkgModalMode,
      pkgEditingId,
      pkgExpectedUpdatedAt,
      pkgCode.trim(),
      pkgVendorName.trim(),
      pkgVendorContact.trim(),
      pkgTitle.trim(),
      pkgBudgetLineId,
      normalizedAmount,
      normalizedRetention,
      trimmedStart,
      trimmedDue,
      pkgStatus,
      pkgScopeSummary.trim(),
    ]);
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, fingerprint, crypto);

    await withSingleFlight(slotKey, async () => {
      const outcome =
        pkgModalMode === 'create'
          ? await createProjectSubcontractOnServer({
              client,
              crypto,
              projectId,
              budgetLineId: pkgBudgetLineId,
              ...(pkgCode.trim() ? { code: pkgCode.trim() } : {}),
              vendorName: pkgVendorName,
              vendorContact: pkgVendorContact,
              title: pkgTitle,
              scopeSummary: pkgScopeSummary,
              contractAmount: normalizedAmount,
              currency: targetCurrency,
              retentionPercent: normalizedRetention,
              startDate: trimmedStart,
              dueDate: trimmedDue,
              status: pkgStatus,
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            })
          : await updateProjectSubcontractOnServer({
              client,
              crypto,
              projectId,
              subcontractId: pkgEditingId ?? '',
              expectedUpdatedAt: pkgExpectedUpdatedAt,
              budgetLineId: pkgBudgetLineId,
              ...(pkgCode.trim() ? { code: pkgCode.trim() } : {}),
              vendorName: pkgVendorName,
              vendorContact: pkgVendorContact,
              title: pkgTitle,
              scopeSummary: pkgScopeSummary,
              contractAmount: normalizedAmount,
              retentionPercent: normalizedRetention,
              startDate: trimmedStart,
              dueDate: trimmedDue,
              status: pkgStatus,
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            });

      finalizeIdempotency(slotKey, outcome);
      if (!canStillApply(projectId)) return;

      if (!outcome.ok) {
        if (outcome.kind === 'stale') {
          setPkgStaleConflict(true);
          setPkgFormError(t('teamwork.subcontracts.error.stalePackage'));
        } else if (outcome.code === 'PROJECT_SUBCONTRACT_CODE_EXISTS') {
          setPkgFormError(t('teamwork.subcontracts.error.codeExists'));
        } else if (outcome.code === 'PROJECT_SUBCONTRACT_AMOUNT_BELOW_CERTIFIED') {
          setPkgFormError(t('teamwork.subcontracts.error.amountBelowCertified'));
        } else if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
          setPkgFormError(t('stepUp.kernel'));
        } else {
          setPkgFormError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }

      const saved = outcome.value.subcontract;
      setSummary(outcome.value.summary);
      setPkgModalOpen(false);
      setSelectedId(saved.id);
      setFeedback({
        tone: 'info',
        text:
          pkgModalMode === 'create'
            ? t('teamwork.subcontracts.feedback.packageCreated', { code: saved.code })
            : t('teamwork.subcontracts.feedback.packageUpdated', { code: saved.code }),
      });
      reloadAll();
    });
  };

  const confirmDeletePackage = (pkg: SubcontractItem) => {
    if (!canDeleteSubcontractPackage(pkg, canMutate)) return;
    Alert.alert(
      t('teamwork.subcontracts.deletePackage.title'),
      t('teamwork.subcontracts.deletePackage.body', { code: pkg.code, title: pkg.title }),
      [
        { text: t('teamwork.subcontracts.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.subcontracts.deletePackage.confirm'),
          style: 'destructive',
          onPress: () => {
            const slotKey = `pkg:delete:${pkg.id}`;
            const idempotencyKey = idempotencyStore.getOrCreate(
              idemScopeKey,
              slotKey,
              pkg.id,
              crypto,
            );
            void withSingleFlight(slotKey, async () => {
              const outcome = await deleteProjectSubcontractOnServer({
                client,
                crypto,
                projectId,
                subcontractId: pkg.id,
                idempotencyKey,
                isOffline: isOfflineOrReadOnly,
                onKernelError: (err) => onKernelErrorRef.current?.(err),
              });
              finalizeIdempotency(slotKey, outcome);
              if (!canStillApply(projectId)) return;
              if (!outcome.ok) {
                if (outcome.kind === 'mfa') {
                  setNeedsMfa(true);
                  setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
                  return;
                }
                setFeedback({
                  tone: 'danger',
                  text:
                    outcome.code === 'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS'
                      ? t('teamwork.subcontracts.error.hasApprovedCerts')
                      : outcome.message?.trim() || t('teamwork.subcontracts.error.generic'),
                });
                return;
              }
              setSummary(outcome.value.summary);
              setSelectedId(null);
              setSelectedDetail(null);
              setFeedback({
                tone: 'info',
                text: t('teamwork.subcontracts.feedback.packageDeleted'),
              });
              reloadAll();
            });
          },
        },
      ],
    );
  };

  // ---------------------------------------------------------------------------
  // Certificate Create / Edit / Delete Handlers
  // ---------------------------------------------------------------------------

  const openCreateCertModal = () => {
    setCertModalMode('create');
    setCertEditingId(null);
    setCertExpectedUpdatedAt('');
    setCertSnapshotUpdatedAt('');
    setCertWaitingReload(false);
    setCertPeriodFrom(todayIso);
    setCertPeriodTo(todayIso);
    setCertSiteLogId(null);
    setCertClaimedAmount('');
    setCertCertifiedAmount('');
    setCertRetentionHeld('');
    setCertRetentionTouched(false);
    setCertStatus('submitted');
    setCertWorkSummary('');
    setCertInspectionNotes('');
    setCertFormError(null);
    setCertStaleConflict(false);
    setCertModalOpen(true);
  };

  const openEditCertModal = (cert: SubcontractCertItem, subcontract: SubcontractItem) => {
    setCertModalMode('edit');
    setCertEditingId(cert.id);
    setCertExpectedUpdatedAt(cert.updatedAt);
    setCertSnapshotUpdatedAt(cert.updatedAt);
    setCertWaitingReload(false);
    setCertPeriodFrom(cert.periodFrom ?? '');
    setCertPeriodTo(cert.periodTo ?? '');
    setCertSiteLogId(cert.siteLogId);
    setCertClaimedAmount(toSubcontractInputAmountString(cert.claimedAmount, cert.currency));
    setCertCertifiedAmount(toSubcontractInputAmountString(cert.certifiedAmount, cert.currency));
    const autoBase = computeSubcontractCertPreview({
      claimedAmount: cert.claimedAmount,
      certifiedAmount: cert.certifiedAmount,
      retentionPercent: subcontract.retentionPercent,
      currency: cert.currency,
      locale,
      allowZeroCertified: true,
    });
    const matchesAuto = autoBase.ok && autoBase.retentionHeld === cert.retentionHeld;
    setCertRetentionHeld(
      matchesAuto ? '' : toSubcontractInputAmountString(cert.retentionHeld, cert.currency),
    );
    setCertRetentionTouched(!matchesAuto);
    setCertStatus(cert.status === 'submitted' ? 'submitted' : 'draft');
    setCertWorkSummary(cert.workSummary);
    setCertInspectionNotes(cert.inspectionNotes);
    setCertFormError(null);
    setCertStaleConflict(false);
    setCertModalOpen(true);
  };

  const mergedSiteLogs = useMemo(() => {
    if (periodSiteLogs.length === 0) return siteLogs;
    const seen = new Set(periodSiteLogs.map((l) => l.id));
    const out = [...periodSiteLogs];
    for (const log of siteLogs) {
      if (!seen.has(log.id)) {
        seen.add(log.id);
        out.push(log);
      }
    }
    return out;
  }, [periodSiteLogs, siteLogs]);

  const certPreview = useMemo(() => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg) return null;
    return computeSubcontractCertPreview({
      claimedAmount: certClaimedAmount,
      certifiedAmount: certCertifiedAmount.trim() || undefined,
      retentionPercent: pkg.retentionPercent,
      explicitRetentionHeld: certRetentionHeld.trim() || undefined,
      currency: pkg.currency,
      locale,
      allowZeroCertified: true,
    });
  }, [selectedDetail?.subcontract, certClaimedAmount, certCertifiedAmount, certRetentionHeld, locale]);

  const certOverProjection = useMemo(() => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !certPreview || !certPreview.ok) return null;
    return computeOverContractProjection({
      contractAmount: pkg.contractAmount,
      cumulativeCertified: pkg.cumulativeCertified,
      certCertifiedAmount: certPreview.certifiedAmount,
      currency: pkg.currency,
    });
  }, [selectedDetail?.subcontract, certPreview]);

  const handleSaveCert = async () => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !canMutate) {
      setCertFormError(t('teamwork.subcontracts.offlineWriteBlocked', { gm: gmName }));
      return;
    }
    setCertFormError(null);
    setCertStaleConflict(false);

    const trimmedFrom = certPeriodFrom.trim() || null;
    const trimmedTo = certPeriodTo.trim() || null;
    if (
      (trimmedFrom && !isValidLocalDateString(trimmedFrom)) ||
      (trimmedTo && !isValidLocalDateString(trimmedTo))
    ) {
      setCertFormError(t('teamwork.subcontracts.error.dateInvalid'));
      return;
    }
    if (trimmedFrom && trimmedTo && trimmedTo < trimmedFrom) {
      setCertFormError(t('teamwork.subcontracts.error.dateOrderInvalid'));
      return;
    }
    if (!certPreview || !certPreview.ok) {
      const reason = certPreview?.reason;
      if (reason === 'invalidClaimed') {
        setCertFormError(t('teamwork.subcontracts.error.claimedInvalid'));
      } else if (reason === 'invalidCertified') {
        setCertFormError(t('teamwork.subcontracts.error.certifiedInvalid'));
      } else if (reason === 'certifiedExceedsClaimed') {
        setCertFormError(t('teamwork.subcontracts.error.certifiedExceedsClaimed'));
      } else if (reason === 'invalidRetention') {
        setCertFormError(t('teamwork.subcontracts.error.retentionHeldInvalid'));
      } else {
        setCertFormError(t('teamwork.subcontracts.error.retentionExceedsCertified'));
      }
      return;
    }

    const slotKey =
      certModalMode === 'create'
        ? `cert:create:${pkg.id}`
        : `cert:update:${pkg.id}:${certEditingId ?? ''}`;
    const fingerprint = JSON.stringify([
      certModalMode,
      certEditingId,
      certExpectedUpdatedAt,
      trimmedFrom,
      trimmedTo,
      certSiteLogId,
      certPreview.claimedAmount,
      certPreview.certifiedAmount,
      certPreview.isManualRetention ? certPreview.retentionHeld : '__AUTO__',
      certStatus,
      certWorkSummary.trim(),
      certInspectionNotes.trim(),
    ]);
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, fingerprint, crypto);

    await withSingleFlight(slotKey, async () => {
      const outcome =
        certModalMode === 'create'
          ? await createProjectSubcontractCertOnServer({
              client,
              crypto,
              projectId,
              subcontractId: pkg.id,
              periodFrom: trimmedFrom,
              periodTo: trimmedTo,
              siteLogId: certSiteLogId,
              claimedAmount: certPreview.claimedAmount,
              certifiedAmount: certPreview.certifiedAmount,
              ...(certPreview.isManualRetention
                ? { retentionHeld: certPreview.retentionHeld }
                : {}),
              workSummary: certWorkSummary,
              inspectionNotes: certInspectionNotes,
              status: certStatus,
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            })
          : await updateProjectSubcontractCertOnServer({
              client,
              crypto,
              projectId,
              subcontractId: pkg.id,
              certId: certEditingId ?? '',
              expectedUpdatedAt: certExpectedUpdatedAt,
              periodFrom: trimmedFrom,
              periodTo: trimmedTo,
              siteLogId: certSiteLogId,
              claimedAmount: certPreview.claimedAmount,
              certifiedAmount: certPreview.certifiedAmount,
              retentionHeld: certPreview.retentionHeld,
              workSummary: certWorkSummary,
              inspectionNotes: certInspectionNotes,
              status: certStatus,
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            });

      finalizeIdempotency(slotKey, outcome);
      if (!canStillApply(projectId)) return;

      if (!outcome.ok) {
        if (outcome.kind === 'stale') {
          setCertStaleConflict(true);
          setCertFormError(t('teamwork.subcontracts.error.staleCert'));
        } else if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
          setCertFormError(t('stepUp.kernel'));
        } else {
          setCertFormError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }

      setSummary(outcome.value.summary);
      setCertModalOpen(false);
      setFeedback({
        tone: 'info',
        text:
          certModalMode === 'create'
            ? t('teamwork.subcontracts.feedback.certCreated', {
                num: String(outcome.value.cert.certNo),
              })
            : t('teamwork.subcontracts.feedback.certUpdated', {
                num: String(outcome.value.cert.certNo),
              }),
      });
      reloadAll();
    });
  };

  const confirmDeleteCert = (cert: SubcontractCertItem, subcontractId: string) => {
    if (!canDeleteSubcontractCert(cert, canMutate)) return;
    Alert.alert(
      t('teamwork.subcontracts.deleteCert.title'),
      t('teamwork.subcontracts.deleteCert.body', { num: String(cert.certNo) }),
      [
        { text: t('teamwork.subcontracts.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.subcontracts.deleteCert.confirm'),
          style: 'destructive',
          onPress: () => {
            const slotKey = `cert:delete:${cert.id}`;
            const idempotencyKey = idempotencyStore.getOrCreate(
              idemScopeKey,
              slotKey,
              cert.id,
              crypto,
            );
            void withSingleFlight(slotKey, async () => {
              const outcome = await deleteProjectSubcontractCertOnServer({
                client,
                crypto,
                projectId,
                subcontractId,
                certId: cert.id,
                idempotencyKey,
                isOffline: isOfflineOrReadOnly,
                onKernelError: (err) => onKernelErrorRef.current?.(err),
              });
              finalizeIdempotency(slotKey, outcome);
              if (!canStillApply(projectId)) return;
              if (!outcome.ok) {
                if (outcome.kind === 'mfa') {
                  setNeedsMfa(true);
                  setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
                  return;
                }
                setFeedback({
                  tone: 'danger',
                  text: outcome.message?.trim() || t('teamwork.subcontracts.error.generic'),
                });
                return;
              }
              setSummary(outcome.value.summary);
              setFeedback({
                tone: 'info',
                text: t('teamwork.subcontracts.feedback.certDeleted'),
              });
              reloadAll();
            });
          },
        },
      ],
    );
  };

  // ---------------------------------------------------------------------------
  // Decide Certificate Handlers (Pinned Concurrency + Archived BOQ Guard)
  // ---------------------------------------------------------------------------

  const linkedBoqArchived = isLinkedBudgetLineArchived(selectedDetail?.budgetLine);

  const decideApprovePreview = useMemo(() => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !decidingCert || !decideSnapshot) return null;
    if (decideSnapshot.certifiedAmount.trim() === '') {
      return { ok: false as const, reason: 'invalidCertified' as const };
    }
    return computeSubcontractCertPreview({
      claimedAmount: decidingCert.claimedAmount,
      certifiedAmount: decideSnapshot.certifiedAmount,
      retentionPercent: pkg.retentionPercent,
      explicitRetentionHeld: decideSnapshot.retentionHeld.trim() || undefined,
      currency: pkg.currency,
      locale,
      allowZeroCertified: false,
    });
  }, [selectedDetail?.subcontract, decidingCert, decideSnapshot, locale]);

  const decideOverProjection = useMemo(() => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !decideApprovePreview || !decideApprovePreview.ok) return null;
    return computeOverContractProjection({
      contractAmount: pkg.contractAmount,
      cumulativeCertified: pkg.cumulativeCertified,
      certCertifiedAmount: decideApprovePreview.certifiedAmount,
      currency: pkg.currency,
    });
  }, [selectedDetail?.subcontract, decideApprovePreview]);

  const executeDecideCert = async () => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !decidingCert || !decideSnapshot) return;
    setDecideError(null);
    setDecideStaleConflict(false);

    const slotKey = `cert:decide:${decidingCert.id}`;
    const isApprove = decideSnapshot.decision === 'approve';
    const zeroNet = Boolean(decideApprovePreview?.ok && decideApprovePreview.isZeroNetPayable);
    const effectiveRecordExpense =
      isApprove && !zeroNet && !linkedBoqArchived && decideSnapshot.recordExpense;
    const validIncurredOn = isValidLocalDateString(decideSnapshot.incurredOn)
      ? decideSnapshot.incurredOn.trim()
      : undefined;

    const fingerprint = JSON.stringify([
      decidingCert.id,
      decideSnapshot.expectedUpdatedAt,
      decideSnapshot.expectedSubcontractUpdatedAt,
      decideSnapshot.decision,
      isApprove && decideApprovePreview?.ok ? decideApprovePreview.certifiedAmount : null,
      isApprove && decideApprovePreview?.ok ? decideApprovePreview.retentionHeld : null,
      decideSnapshot.allowOverContract,
      effectiveRecordExpense,
      validIncurredOn,
      decideSnapshot.billable,
      decideSnapshot.inspectionNotes.trim(),
    ]);
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, fingerprint, crypto);

    await withSingleFlight(slotKey, async () => {
      const outcome = await decideProjectSubcontractCertOnServer({
        client,
        crypto,
        projectId,
        subcontractId: pkg.id,
        certId: decidingCert.id,
        expectedUpdatedAt: decideSnapshot.expectedUpdatedAt,
        expectedSubcontractUpdatedAt: decideSnapshot.expectedSubcontractUpdatedAt,
        decision: decideSnapshot.decision,
        ...(isApprove && decideApprovePreview?.ok
          ? {
              certifiedAmount: decideApprovePreview.certifiedAmount,
              retentionHeld: decideApprovePreview.retentionHeld,
            }
          : {}),
        inspectionNotes: decideSnapshot.inspectionNotes,
        allowOverContract: Boolean(
          isApprove && decideOverProjection?.isOverContract && decideSnapshot.allowOverContract,
        ),
        recordExpense: effectiveRecordExpense,
        ...(effectiveRecordExpense && validIncurredOn ? { incurredOn: validIncurredOn } : {}),
        billable: effectiveRecordExpense && decideSnapshot.billable,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });

      finalizeIdempotency(slotKey, outcome);
      if (!canStillApply(projectId)) return;

      if (!outcome.ok) {
        if (outcome.kind === 'stale') {
          setDecideStaleConflict(true);
          setDecideError(t('teamwork.subcontracts.error.staleCert'));
        } else if (outcome.kind === 'over-contract') {
          setDecideError(t('teamwork.subcontracts.error.overContractRequired'));
        } else if (outcome.kind === 'boq-archived') {
          setDecideError(t('teamwork.subcontracts.error.boqArchived'));
        } else if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
          setDecideError(t('stepUp.kernel'));
        } else {
          setDecideError(outcome.message?.trim() || t('teamwork.subcontracts.error.generic'));
        }
        return;
      }

      setSummary(outcome.value.summary);
      setDecideCertId(null);
      setFeedback({
        tone: 'info',
        text:
          decideSnapshot.decision === 'reject'
            ? t('teamwork.subcontracts.feedback.certRejected', {
                num: String(outcome.value.cert.certNo),
              })
            : outcome.value.expenseId
              ? t('teamwork.subcontracts.feedback.certApprovedWithExpense', {
                  num: String(outcome.value.cert.certNo),
                })
              : t('teamwork.subcontracts.feedback.certApproved', {
                  num: String(outcome.value.cert.certNo),
                }),
      });
      reloadAll();
    });
  };

  const handleConfirmDecideCert = () => {
    const pkg = selectedDetail?.subcontract;
    if (!pkg || !decidingCert || !decideSnapshot) return;
    setDecideError(null);
    setDecideStaleConflict(false);

    if (decideSnapshot.decision === 'approve') {
      if (!decideApprovePreview || !decideApprovePreview.ok) {
        const reason = decideApprovePreview?.reason;
        if (reason === 'certifiedExceedsClaimed') {
          setDecideError(t('teamwork.subcontracts.error.certifiedExceedsClaimed'));
        } else if (reason === 'invalidRetention') {
          setDecideError(t('teamwork.subcontracts.error.retentionHeldInvalid'));
        } else if (reason === 'retentionExceedsCertified') {
          setDecideError(t('teamwork.subcontracts.error.retentionExceedsCertified'));
        } else {
          setDecideError(t('teamwork.subcontracts.error.certifiedPositiveRequired'));
        }
        return;
      }
      if (decideOverProjection?.isOverContract && !decideSnapshot.allowOverContract) {
        setDecideError(t('teamwork.subcontracts.error.overContractRequired'));
        return;
      }
      const zeroNet = decideApprovePreview.isZeroNetPayable;
      const effectiveRecordExpense = !zeroNet && !linkedBoqArchived && decideSnapshot.recordExpense;
      if (effectiveRecordExpense && decideSnapshot.incurredOn.trim() && !isValidLocalDateString(decideSnapshot.incurredOn)) {
        setDecideError(t('teamwork.subcontracts.error.dateInvalid'));
        return;
      }

      Alert.alert(
        t('teamwork.subcontracts.decide.confirmAlertTitle', {
          num: String(decidingCert.certNo),
        }),
        t('teamwork.subcontracts.decide.confirmAlertApproveBody', {
          certified: formatMoney(decideApprovePreview.certifiedAmount, pkg.currency, locale),
          retention: formatMoney(decideApprovePreview.retentionHeld, pkg.currency, locale),
          net: formatMoney(decideApprovePreview.netPayable, pkg.currency, locale),
        }),
        [
          { text: t('teamwork.subcontracts.action.cancel'), style: 'cancel' },
          {
            text: t('teamwork.subcontracts.decide.confirmAlertProceed'),
            onPress: () => void executeDecideCert(),
          },
        ],
      );
      return;
    }

    Alert.alert(
      t('teamwork.subcontracts.decide.confirmAlertTitle', {
        num: String(decidingCert.certNo),
      }),
      t('teamwork.subcontracts.decide.confirmAlertRejectBody', {
        num: String(decidingCert.certNo),
      }),
      [
        { text: t('teamwork.subcontracts.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.subcontracts.decide.confirmAlertProceed'),
          style: 'destructive',
          onPress: () => void executeDecideCert(),
        },
      ],
    );
  };

  const renderProgressBar = (pct: number) => (
    <View
      style={{
        height: 8,
        borderRadius: 4,
        backgroundColor: palette.border,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          height: 8,
          width: `${Math.min(100, Math.max(0, pct))}%`,
          backgroundColor: pct >= 100 ? palette.warning : palette.primary,
        }}
      />
    </View>
  );

  // Strict RBAC render guard: non-managers NEVER see money figures, lists, or advisor.
  if (!effectiveCanManage) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        <View style={styles.row}>
          <SecondaryButton label={t('teamwork.subcontracts.back')} onPress={onBack} />
        </View>
        <Title>{t('teamwork.subcontracts.title')}</Title>
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.subcontracts.restrictedBanner')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const activePackage = selectedDetail?.subcontract ?? null;
  const activeCerts = selectedDetail?.certs ?? [];
  const activeBoqVariance = activePackage
    ? computeSubcontractBoqVariance(activePackage, selectedDetail?.budgetLine)
    : null;
  const canCreatePkg = canMutate && resolvedProjectCurrency !== null;

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={reloadAll} />
        }
      >
        {/* Top Bar */}
        <View style={styles.row}>
          <SecondaryButton label={t('teamwork.subcontracts.back')} onPress={onBack} />
          <SecondaryButton
            label={t('teamwork.subcontracts.refresh')}
            disabled={isOfflineOrReadOnly || refreshing}
            onPress={reloadAll}
          />
        </View>

        <Title>{t('teamwork.subcontracts.title')}</Title>
        <Body tone="muted">{projectName}</Body>

        {isArchived ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.subcontracts.archivedBanner')}</Body>
          </Banner>
        ) : null}

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.subcontracts.offlineBanner', { gm: gmName })}
            </Body>
          </Banner>
        ) : null}

        {resolvedProjectCurrency === null && effectiveProjectCurrencyInput ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.subcontracts.unsupportedCurrencyBanner', {
                currency: effectiveProjectCurrencyInput,
              })}
            </Body>
          </Banner>
        ) : null}

        {needsMfa ? (
          <Banner tone="warn">
            <Body tone="warning">{mfaFeedback || t('stepUp.kernel')}</Body>
            {onVerifyMfa ? (
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
                disabled={verifyingMfa}
                onPress={onVerifyMfa}
              />
            ) : null}
          </Banner>
        ) : null}

        {feedback ? (
          <Banner tone={feedback.tone}>
            <Body
              tone={
                feedback.tone === 'danger'
                  ? 'danger'
                  : feedback.tone === 'warn'
                    ? 'warning'
                    : 'normal'
              }
            >
              {feedback.text}
            </Body>
          </Banner>
        ) : null}

        {listError ? (
          <Banner tone="danger">
            <Body tone="danger">{listError}</Body>
            {!isOfflineOrReadOnly ? (
              <SecondaryButton label={t('home.retry')} onPress={reloadAll} />
            ) : null}
          </Banner>
        ) : null}

        {/* KPI Summary Header */}
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <View style={styles.row}>
              <SectionHeading>{t('teamwork.subcontracts.kpi.heading')}</SectionHeading>
              <Badge
                label={t('teamwork.subcontracts.kpi.pendingCerts', {
                  count: String(summary.pendingCertCount),
                })}
                tone={summary.pendingCertCount > 0 ? 'warn' : 'info'}
              />
            </View>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.subcontracts.kpi.packageCounts', {
                total: String(summary.subcontractCount),
                active: String(summary.activeCount),
                completed: String(summary.completedCount),
              })}
            </Text>
            <View style={styles.row}>
              <View style={{ minWidth: '45%' }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.subcontracts.kpi.totalContracted')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {formatMoney(summary.totalContracted, summary.currency, locale)}
                </Text>
              </View>
              <View style={{ minWidth: '45%' }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.subcontracts.kpi.totalCertified')}
                </Text>
                <Text style={[styles.amount, { color: palette.text }]}>
                  {formatMoney(summary.totalCertified, summary.currency, locale)}
                </Text>
              </View>
            </View>
            <View style={styles.row}>
              <View style={{ minWidth: '45%' }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.subcontracts.kpi.totalNetPayable')}
                </Text>
                <Text style={[styles.body, { color: palette.primary, fontWeight: '700' }]}>
                  {formatMoney(summary.totalNetPayable, summary.currency, locale)}
                </Text>
              </View>
              <View style={{ minWidth: '45%' }}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.subcontracts.kpi.totalRetention')}
                </Text>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {formatMoney(summary.totalRetentionHeld, summary.currency, locale)}
                </Text>
              </View>
            </View>
            <View style={styles.row}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.subcontracts.kpi.totalRemaining')}
              </Text>
              <Text
                style={[
                  styles.body,
                  {
                    color: isSubcontractRemainingNegative(summary.totalRemaining)
                      ? palette.danger
                      : palette.text,
                    fontWeight: '700',
                  },
                ]}
              >
                {formatMoney(summary.totalRemaining, summary.currency, locale)}
              </Text>
            </View>
            {isSubcontractRemainingNegative(summary.totalRemaining) ? (
              <Badge label={t('teamwork.subcontracts.kpi.overContractBadge')} tone="danger" />
            ) : null}
          </View>
        ) : null}

        {/* Create Package Trigger */}
        {canCreatePkg ? (
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={t('teamwork.subcontracts.action.newPackage')}
              disabled={busyKeys.size > 0}
              onPress={openCreatePackageModal}
            />
          </View>
        ) : null}

        {/* Status Filter Chips (list view only) */}
        {!selectedId ? (
          <View style={styles.actionsRow}>
            {SUBCONTRACT_STATUS_FILTERS.map((f) => (
              <ChoiceChip
                key={f}
                label={
                  f === 'all'
                    ? t('teamwork.subcontracts.filter.all')
                    : t(subcontractStatusLabelKey(f))
                }
                selected={statusFilter === f}
                disabled={isOfflineOrReadOnly}
                onPress={() => handleFilterChange(f)}
              />
            ))}
          </View>
        ) : null}

        {/* Loading / Package List OR Selected Package Detail */}
        {loadingList ? (
          <View style={{ paddingVertical: 24, alignItems: 'center', gap: 8 }}>
            <ActivityIndicator color={palette.primary} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.subcontracts.loading')}
            </Text>
          </View>
        ) : selectedId ? (
          /* Package Detail & Certificates View */
          <View style={{ gap: 12 }}>
            <View style={styles.row}>
              <SecondaryButton
                label={t('teamwork.subcontracts.detail.backToList')}
                onPress={() => {
                  setSelectedId(null);
                  setExpandedSiteLogCertId(null);
                }}
              />
            </View>

            {loadingDetail ? (
              <View style={{ paddingVertical: 20, alignItems: 'center', gap: 8 }}>
                <ActivityIndicator color={palette.primary} />
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.subcontracts.loadingDetail')}
                </Text>
              </View>
            ) : detailError ? (
              <Banner tone="danger">
                <Body tone="danger">{detailError}</Body>
                <SecondaryButton
                  label={t('home.retry')}
                  onPress={() => void loadDetail(selectedId)}
                />
              </Banner>
            ) : activePackage ? (
              <>
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {`[${activePackage.code}] ${activePackage.title}`}
                    </Text>
                    <Badge
                      label={t(subcontractStatusLabelKey(activePackage.status))}
                      tone={subcontractStatusTone(activePackage.status)}
                    />
                  </View>

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('teamwork.subcontracts.card.vendor', { name: activePackage.vendorName })}
                  </Text>
                  {activePackage.vendorContact ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.subcontracts.detail.vendorContact', {
                        contact: activePackage.vendorContact,
                      })}
                    </Text>
                  ) : null}
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.subcontracts.detail.retentionRate', {
                      pct: activePackage.retentionPercent,
                    })}
                  </Text>
                  {activePackage.startDate || activePackage.dueDate ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.subcontracts.detail.schedule', {
                        from: activePackage.startDate
                          ? formatDateShort(activePackage.startDate, locale)
                          : '-',
                        to: activePackage.dueDate
                          ? formatDateShort(activePackage.dueDate, locale)
                          : '-',
                      })}
                    </Text>
                  ) : null}

                  {/* Linked BOQ Line Status & Variance */}
                  {selectedDetail?.budgetLine ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('teamwork.subcontracts.detail.boqLinked', {
                          code: selectedDetail.budgetLine.code,
                          name: selectedDetail.budgetLine.name,
                          revised: formatMoney(
                            selectedDetail.budgetLine.revisedAmount,
                            selectedDetail.budgetLine.currency,
                            locale,
                          ),
                        })}
                      </Text>
                      <View style={styles.actionsRow}>
                        <Badge
                          label={
                            selectedDetail.budgetLine.status === 'archived'
                              ? t('teamwork.subcontracts.detail.boqStatusArchived')
                              : selectedDetail.budgetLine.status === 'locked'
                                ? t('teamwork.subcontracts.detail.boqStatusLocked')
                                : t('teamwork.subcontracts.detail.boqStatusActive')
                          }
                          tone={
                            selectedDetail.budgetLine.status === 'archived'
                              ? 'danger'
                              : selectedDetail.budgetLine.status === 'locked'
                                ? 'warn'
                                : 'success'
                          }
                        />
                        {activeBoqVariance ? (
                          <Badge
                            label={
                              activeBoqVariance.isOverBoq
                                ? t('teamwork.subcontracts.kpi.boqVarianceOver', {
                                    code: activeBoqVariance.code,
                                    amount: formatMoney(
                                      activeBoqVariance.deltaAmount,
                                      activeBoqVariance.currency,
                                      locale,
                                    ),
                                  })
                                : t('teamwork.subcontracts.kpi.boqVarianceHealthy', {
                                    code: activeBoqVariance.code,
                                    amount: formatMoney(
                                      activeBoqVariance.deltaAmount,
                                      activeBoqVariance.currency,
                                      locale,
                                    ),
                                  })
                            }
                            tone={activeBoqVariance.isOverBoq ? 'danger' : 'success'}
                          />
                        ) : null}
                      </View>
                    </View>
                  ) : (
                    <Badge label={t('teamwork.subcontracts.kpi.boqUnlinked')} tone="info" />
                  )}

                  {/* Financial Progress */}
                  <View style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.detail.contractAmount', {
                        amount: formatMoney(
                          activePackage.contractAmount,
                          activePackage.currency,
                          locale,
                        ),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.subcontracts.detail.certifiedGross', {
                        amount: formatMoney(
                          activePackage.cumulativeCertified,
                          activePackage.currency,
                          locale,
                        ),
                        pct: activePackage.certifiedPercent,
                      })}
                    </Text>
                    {renderProgressBar(
                      computeSubcontractProgressBarPct(activePackage.certifiedPercent),
                    )}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.subcontracts.detail.retentionHeld', {
                        amount: formatMoney(
                          activePackage.cumulativeRetentionHeld,
                          activePackage.currency,
                          locale,
                        ),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.detail.netPayable', {
                        amount: formatMoney(
                          activePackage.cumulativeNetPayable,
                          activePackage.currency,
                          locale,
                        ),
                      })}
                    </Text>
                    <Text
                      style={[
                        styles.meta,
                        {
                          color: isSubcontractRemainingNegative(activePackage.remainingBalance)
                            ? palette.danger
                            : palette.text,
                          fontWeight: '700',
                        },
                      ]}
                    >
                      {t('teamwork.subcontracts.detail.remaining', {
                        amount: formatMoney(
                          activePackage.remainingBalance,
                          activePackage.currency,
                          locale,
                        ),
                      })}
                    </Text>
                  </View>

                  {activePackage.scopeSummary ? (
                    <View style={{ gap: 2 }}>
                      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                        {t('teamwork.subcontracts.detail.scopeLabel')}
                      </Text>
                      <Body>{activePackage.scopeSummary}</Body>
                    </View>
                  ) : null}

                  {/* Package Actions */}
                  {canMutate ? (
                    <View style={styles.actionsRow}>
                      {canCreateCertForSubcontract(activePackage, canMutate) ? (
                        <PrimaryButton
                          label={t('teamwork.subcontracts.action.newCert')}
                          disabled={busyKeys.size > 0}
                          onPress={openCreateCertModal}
                        />
                      ) : null}
                      <SecondaryButton
                        label={t('teamwork.subcontracts.action.editPackage')}
                        disabled={busyKeys.size > 0}
                        onPress={() => openEditPackageModal(activePackage)}
                      />
                      {canDeleteSubcontractPackage(activePackage, canMutate) ? (
                        <DangerButton
                          label={t('teamwork.subcontracts.action.deletePackage')}
                          disabled={busyKeys.size > 0}
                          onPress={() => confirmDeletePackage(activePackage)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>

                {/* Certificates Section */}
                <SectionHeading>
                  {t('teamwork.subcontracts.certs.heading', {
                    count: String(activeCerts.length),
                  })}
                </SectionHeading>

                {activeCerts.length === 0 ? (
                  <Banner tone="info">
                    <Body tone="muted">{t('teamwork.subcontracts.certs.empty')}</Body>
                  </Banner>
                ) : (
                  activeCerts.map((cert) => {
                    const canEdit = canEditSubcontractCert(cert, canMutate);
                    const canApprove = canApproveSubcontractCert(cert, activePackage, canMutate);
                    const canReject = canRejectSubcontractCert(cert, canMutate);
                    const canDecide = canApprove || canReject;
                    const canDelete = canDeleteSubcontractCert(cert, canMutate);
                    const siteLogExpanded = expandedSiteLogCertId === cert.id;

                    return (
                      <View
                        key={cert.id}
                        style={[
                          styles.card,
                          { backgroundColor: palette.surface, borderColor: palette.border },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {t('teamwork.subcontracts.certs.number', { num: String(cert.certNo) })}
                          </Text>
                          <Badge
                            label={t(subcontractCertStatusLabelKey(cert.status))}
                            tone={subcontractCertStatusTone(cert.status)}
                          />
                        </View>

                        {cert.periodFrom || cert.periodTo ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.subcontracts.certs.period', {
                              from: cert.periodFrom
                                ? formatDateShort(cert.periodFrom, locale)
                                : '-',
                              to: cert.periodTo ? formatDateShort(cert.periodTo, locale) : '-',
                            })}
                          </Text>
                        ) : null}

                        <View style={{ gap: 2 }}>
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('teamwork.subcontracts.certs.claimed', {
                              amount: formatMoney(cert.claimedAmount, cert.currency, locale),
                            })}
                          </Text>
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('teamwork.subcontracts.certs.certified', {
                              amount: formatMoney(cert.certifiedAmount, cert.currency, locale),
                            })}
                          </Text>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.subcontracts.certs.retention', {
                              amount: formatMoney(cert.retentionHeld, cert.currency, locale),
                            })}
                          </Text>
                          <Text style={[styles.body, { color: palette.primary, fontWeight: '700' }]}>
                            {t('teamwork.subcontracts.certs.netPayable', {
                              amount: formatMoney(cert.netPayable, cert.currency, locale),
                            })}
                          </Text>
                        </View>

                        {/* Linked Daily Site Log Evidence Badge (tappable to inspect) */}
                        {cert.siteLogId ? (
                          <View style={{ gap: 6 }}>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ expanded: siteLogExpanded }}
                              accessibilityLabel={
                                siteLogExpanded
                                  ? t('teamwork.subcontracts.certs.siteLogHide')
                                  : t('teamwork.subcontracts.certs.siteLogInspect')
                              }
                              onPress={() =>
                                setExpandedSiteLogCertId(siteLogExpanded ? null : cert.id)
                              }
                              style={{
                                minHeight: 44,
                                justifyContent: 'center',
                              }}
                            >
                              <Badge
                                label={t('teamwork.subcontracts.certs.siteLogBadge', {
                                  date: cert.siteLogDate
                                    ? formatDateShort(cert.siteLogDate, locale)
                                    : '-',
                                  photos: String(cert.siteLogPhotoCount),
                                })}
                                tone={cert.siteLogPhotoCount > 0 ? 'success' : 'warn'}
                              />
                            </Pressable>
                            {siteLogExpanded ? (
                              <Banner tone="info">
                                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                                  {t('teamwork.subcontracts.certs.siteLogDetailTitle', {
                                    title: cert.siteLogTitle || cert.siteLogId,
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {t('teamwork.subcontracts.certs.siteLogDetailMeta', {
                                    date: cert.siteLogDate
                                      ? formatDateShort(cert.siteLogDate, locale)
                                      : '-',
                                    photos: String(cert.siteLogPhotoCount),
                                  })}
                                </Text>
                              </Banner>
                            ) : null}
                          </View>
                        ) : (
                          <Badge
                            label={t('teamwork.subcontracts.certs.siteLogNoLink')}
                            tone="warn"
                          />
                        )}

                        {cert.expenseId ? (
                          <Badge
                            label={t('teamwork.subcontracts.certs.expenseLinked')}
                            tone="success"
                          />
                        ) : null}

                        {cert.approvedByName && cert.approvedAt ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.subcontracts.certs.approvedBy', {
                              name: cert.approvedByName,
                              time: formatDateTimeShort(cert.approvedAt, locale),
                            })}
                          </Text>
                        ) : null}

                        {cert.workSummary ? (
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('teamwork.subcontracts.certs.workSummary', {
                              text: cert.workSummary,
                            })}
                          </Text>
                        ) : null}

                        {cert.inspectionNotes ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.subcontracts.certs.inspectionNotes', {
                              text: cert.inspectionNotes,
                            })}
                          </Text>
                        ) : null}

                        {canDecide || canEdit || canDelete ? (
                          <View style={styles.actionsRow}>
                            {canDecide ? (
                              <PrimaryButton
                                label={t('teamwork.subcontracts.action.decideCert')}
                                disabled={busyKeys.size > 0}
                                onPress={() => setDecideCertId(cert.id)}
                              />
                            ) : null}
                            {canEdit ? (
                              <SecondaryButton
                                label={t('teamwork.subcontracts.action.editCert')}
                                disabled={busyKeys.size > 0}
                                onPress={() => openEditCertModal(cert, activePackage)}
                              />
                            ) : null}
                            {canDelete ? (
                              <DangerButton
                                label={t('teamwork.subcontracts.action.deleteCert')}
                                disabled={busyKeys.size > 0}
                                onPress={() => confirmDeleteCert(cert, activePackage.id)}
                              />
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    );
                  })
                )}
              </>
            ) : null}
          </View>
        ) : (
          /* Paginated Work Packages List */
          <View style={{ gap: 10 }}>
            <SectionHeading>
              {t('teamwork.subcontracts.listHeading', { count: String(items.length) })}
            </SectionHeading>

            {items.length === 0 ? (
              <Banner tone="info">
                <Body>
                  {statusFilter === 'all'
                    ? t('teamwork.subcontracts.emptyTitle')
                    : t('teamwork.subcontracts.emptyFilter')}
                </Body>
                {statusFilter === 'all' ? (
                  <Body tone="muted">{t('teamwork.subcontracts.emptyBody')}</Body>
                ) : null}
              </Banner>
            ) : (
              items.map((pkg) => {
                const progressPct = computeSubcontractProgressBarPct(pkg.certifiedPercent);
                return (
                  <Pressable
                    key={pkg.id}
                    accessibilityRole="button"
                    accessibilityLabel={t('teamwork.subcontracts.card.selectA11y', {
                      code: pkg.code,
                      title: pkg.title,
                    })}
                    onPress={() => setSelectedId(pkg.id)}
                    style={[
                      styles.card,
                      {
                        minHeight: 48,
                        backgroundColor: palette.surface,
                        borderColor: palette.border,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {`[${pkg.code}] ${pkg.title}`}
                      </Text>
                      <Badge
                        label={t(subcontractStatusLabelKey(pkg.status))}
                        tone={subcontractStatusTone(pkg.status)}
                      />
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.subcontracts.card.vendor', { name: pkg.vendorName })}
                    </Text>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.card.contract', {
                        amount: formatMoney(pkg.contractAmount, pkg.currency, locale),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.subcontracts.card.certifiedProgress', {
                        pct: pkg.certifiedPercent,
                        certified: formatMoney(pkg.cumulativeCertified, pkg.currency, locale),
                      })}
                    </Text>
                    {renderProgressBar(progressPct)}
                    <View style={styles.actionsRow}>
                      {pkg.pendingCertCount > 0 ? (
                        <Badge
                          label={t('teamwork.subcontracts.card.pendingPill', {
                            count: String(pkg.pendingCertCount),
                          })}
                          tone="warn"
                        />
                      ) : null}
                      {pkg.budgetLineCode && pkg.budgetLineName ? (
                        <Badge
                          label={t('teamwork.subcontracts.card.boqLine', {
                            code: pkg.budgetLineCode,
                            name: pkg.budgetLineName,
                          })}
                          tone="info"
                        />
                      ) : null}
                    </View>
                  </Pressable>
                );
              })
            )}

            {nextCursor ? (
              <SecondaryButton
                label={
                  loadingMore
                    ? t('teamwork.subcontracts.loadingMore')
                    : t('teamwork.subcontracts.loadMore')
                }
                busy={loadingMore}
                disabled={!canLoadMore}
                onPress={() => void handleLoadMore()}
              />
            ) : null}
          </View>
        )}

        {/* Click-Only @Vy Payment Certificate Audit Advisor */}
        <SubcontractAdvisorCard
          client={client}
          projectId={projectId}
          scopeKey={scopeKey}
          selectedDetail={selectedDetail}
          canManage={effectiveCanManage}
          isArchived={isArchived || !serverCanMutate}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          locale={locale}
          gmName={gmName}
          crypto={crypto}
          idempotencyStore={idempotencyStore}
          sharePort={sharePort}
          isScopeStillActive={isScopeStillActive}
          onNeedsMfa={() => setNeedsMfa(true)}
          onKernelError={(err) => onKernelErrorRef.current?.(err)}
          onReload={reloadAll}
        />
      </ScrollView>

      {/* ===================================================================== */}
      {/* Create / Edit Work Package Modal                                       */}
      {/* ===================================================================== */}
      <Modal
        visible={pkgModalOpen}
        animationType="slide"
        onRequestClose={() => setPkgModalOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView
              style={styles.scrollContainer}
              contentContainerStyle={styles.scrollContent}
            >
              <View style={styles.row}>
                <SectionHeading>
                  {pkgModalMode === 'create'
                    ? t('teamwork.subcontracts.pkgForm.createTitle')
                    : t('teamwork.subcontracts.pkgForm.editTitle', { code: pkgCode })}
                </SectionHeading>
                <SecondaryButton
                  label={t('teamwork.subcontracts.action.cancel')}
                  onPress={() => setPkgModalOpen(false)}
                />
              </View>

              {needsMfa ? (
                <Banner tone="warn">
                  <Body tone="warning">{mfaFeedback || t('stepUp.kernel')}</Body>
                  {onVerifyMfa ? (
                    <PrimaryButton
                      label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                      busy={verifyingMfa}
                      disabled={verifyingMfa}
                      onPress={onVerifyMfa}
                    />
                  ) : null}
                </Banner>
              ) : null}

              {pkgStaleConflict ? (
                <Banner tone="danger">
                  <Body tone="danger">{pkgFormError || t('teamwork.subcontracts.error.stalePackage')}</Body>
                  <SecondaryButton
                    label={t('teamwork.subcontracts.action.reloadLatest')}
                    onPress={() => {
                      setPkgWaitingReload(true);
                      reloadAll();
                    }}
                  />
                </Banner>
              ) : pkgFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{pkgFormError}</Body>
                </Banner>
              ) : null}

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.codeLabel')}
              </Text>
              <TextInput
                value={pkgCode}
                onChangeText={setPkgCode}
                maxLength={SUBCONTRACT_CODE_MAX}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.codeLabel')}
                placeholder={t('teamwork.subcontracts.pkgForm.codePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.statusLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {SUBCONTRACT_STATUSES.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={t(subcontractStatusLabelKey(st))}
                    selected={pkgStatus === st}
                    onPress={() => setPkgStatus(st)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.vendorNameLabel')}
              </Text>
              <TextInput
                value={pkgVendorName}
                onChangeText={setPkgVendorName}
                maxLength={SUBCONTRACT_VENDOR_NAME_MAX}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.vendorNameLabel')}
                placeholder={t('teamwork.subcontracts.pkgForm.vendorNamePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.vendorContactLabel')}
              </Text>
              <TextInput
                value={pkgVendorContact}
                onChangeText={setPkgVendorContact}
                maxLength={SUBCONTRACT_VENDOR_CONTACT_MAX}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.vendorContactLabel')}
                placeholder={t('teamwork.subcontracts.pkgForm.vendorContactPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.titleLabel')}
              </Text>
              <TextInput
                value={pkgTitle}
                onChangeText={setPkgTitle}
                maxLength={SUBCONTRACT_TITLE_MAX}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.titleLabel')}
                placeholder={t('teamwork.subcontracts.pkgForm.titlePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.budgetLineLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.subcontracts.pkgForm.noBudgetLine')}
                  selected={pkgBudgetLineId === null}
                  onPress={() => setPkgBudgetLineId(null)}
                />
                {activeBoqPickerLines.map((line) => (
                  <ChoiceChip
                    key={line.id}
                    label={`[${line.code}] ${line.name}`}
                    selected={pkgBudgetLineId === line.id}
                    onPress={() => setPkgBudgetLineId(line.id)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.contractAmountLabel', {
                  currency: effectiveCurrency,
                })}
              </Text>
              <TextInput
                value={pkgContractAmount}
                onChangeText={setPkgContractAmount}
                keyboardType="decimal-pad"
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.contractAmountLabel', {
                  currency: effectiveCurrency,
                })}
                placeholder={t('teamwork.subcontracts.pkgForm.contractAmountPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.retentionLabel')}
              </Text>
              <TextInput
                value={pkgRetentionPct}
                onChangeText={setPkgRetentionPct}
                keyboardType="decimal-pad"
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.retentionLabel')}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.startDateLabel')}
              </Text>
              <TextInput
                value={pkgStartDate}
                onChangeText={setPkgStartDate}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.startDateLabel')}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.dueDateLabel')}
              </Text>
              <TextInput
                value={pkgDueDate}
                onChangeText={setPkgDueDate}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.dueDateLabel')}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.pkgForm.scopeLabel')}
              </Text>
              <TextInput
                value={pkgScopeSummary}
                onChangeText={setPkgScopeSummary}
                multiline
                maxLength={SUBCONTRACT_SCOPE_SUMMARY_MAX}
                accessibilityLabel={t('teamwork.subcontracts.pkgForm.scopeLabel')}
                placeholder={t('teamwork.subcontracts.pkgForm.scopePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { minHeight: 88, textAlignVertical: 'top', color: palette.text, borderColor: palette.border },
                ]}
              />

              <PrimaryButton
                label={
                  pkgModalMode === 'create'
                    ? t('teamwork.subcontracts.action.create')
                    : t('teamwork.subcontracts.action.save')
                }
                busy={busyKeys.size > 0}
                disabled={busyKeys.size > 0}
                onPress={() => void handleSavePackage()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* ===================================================================== */}
      {/* Create / Edit Acceptance Certificate Modal                             */}
      {/* ===================================================================== */}
      <Modal
        visible={certModalOpen}
        animationType="slide"
        onRequestClose={() => setCertModalOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView
              style={styles.scrollContainer}
              contentContainerStyle={styles.scrollContent}
            >
              <View style={styles.row}>
                <SectionHeading>
                  {certModalMode === 'create'
                    ? t('teamwork.subcontracts.certForm.createTitle')
                    : t('teamwork.subcontracts.certForm.editTitle', {
                        num: String(
                          activeCerts.find((c) => c.id === certEditingId)?.certNo ?? '',
                        ),
                      })}
                </SectionHeading>
                <SecondaryButton
                  label={t('teamwork.subcontracts.action.cancel')}
                  onPress={() => setCertModalOpen(false)}
                />
              </View>

              {needsMfa ? (
                <Banner tone="warn">
                  <Body tone="warning">{mfaFeedback || t('stepUp.kernel')}</Body>
                  {onVerifyMfa ? (
                    <PrimaryButton
                      label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                      busy={verifyingMfa}
                      disabled={verifyingMfa}
                      onPress={onVerifyMfa}
                    />
                  ) : null}
                </Banner>
              ) : null}

              {certStaleConflict ? (
                <Banner tone="danger">
                  <Body tone="danger">{certFormError || t('teamwork.subcontracts.error.staleCert')}</Body>
                  <SecondaryButton
                    label={t('teamwork.subcontracts.action.reloadLatest')}
                    onPress={() => {
                      setCertWaitingReload(true);
                      reloadAll();
                    }}
                  />
                </Banner>
              ) : certFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{certFormError}</Body>
                </Banner>
              ) : null}

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.statusLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {SUBCONTRACT_CERT_EDITABLE_STATUSES.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={t(subcontractCertStatusLabelKey(st))}
                    selected={certStatus === st}
                    onPress={() => setCertStatus(st)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.periodFromLabel')}
              </Text>
              <TextInput
                value={certPeriodFrom}
                onChangeText={setCertPeriodFrom}
                accessibilityLabel={t('teamwork.subcontracts.certForm.periodFromLabel')}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.periodToLabel')}
              </Text>
              <TextInput
                value={certPeriodTo}
                onChangeText={setCertPeriodTo}
                accessibilityLabel={t('teamwork.subcontracts.certForm.periodToLabel')}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.siteLogLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.subcontracts.certForm.noSiteLog')}
                  selected={certSiteLogId === null}
                  onPress={() => setCertSiteLogId(null)}
                />
                {mergedSiteLogs.map((log) => (
                  <ChoiceChip
                    key={log.id}
                    label={t('teamwork.subcontracts.certForm.siteLogOption', {
                      date: formatDateShort(log.logDate, locale),
                      title: log.title,
                      photos: String(log.photoCount),
                    })}
                    selected={certSiteLogId === log.id}
                    onPress={() => setCertSiteLogId(log.id)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.claimedLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                })}
              </Text>
              <TextInput
                value={certClaimedAmount}
                onChangeText={setCertClaimedAmount}
                keyboardType="decimal-pad"
                accessibilityLabel={t('teamwork.subcontracts.certForm.claimedLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                })}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.certifiedLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                })}
              </Text>
              <TextInput
                value={certCertifiedAmount}
                onChangeText={(val) => {
                  setCertCertifiedAmount(val);
                  if (!certRetentionTouched) {
                    setCertRetentionHeld('');
                  }
                }}
                keyboardType="decimal-pad"
                accessibilityLabel={t('teamwork.subcontracts.certForm.certifiedLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                })}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.retentionLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                  pct: activePackage?.retentionPercent ?? '0.00',
                })}
              </Text>
              <TextInput
                value={certRetentionHeld}
                onChangeText={(val) => {
                  setCertRetentionHeld(val);
                  setCertRetentionTouched(val.trim() !== '');
                }}
                keyboardType="decimal-pad"
                accessibilityLabel={t('teamwork.subcontracts.certForm.retentionLabel', {
                  currency: activePackage?.currency ?? effectiveCurrency,
                  pct: activePackage?.retentionPercent ?? '0.00',
                })}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              {certPreview?.ok && activePackage ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                      {t('teamwork.subcontracts.certForm.previewTitle')}
                    </Text>
                    <Badge
                      label={
                        certPreview.isManualRetention
                          ? t('teamwork.subcontracts.certForm.previewManualRetention')
                          : t('teamwork.subcontracts.certForm.previewAutoRetention', {
                              pct: activePackage.retentionPercent,
                            })
                      }
                      tone="info"
                    />
                  </View>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('teamwork.subcontracts.certs.certified', {
                      amount: formatMoney(certPreview.certifiedAmount, activePackage.currency, locale),
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.subcontracts.certs.retention', {
                      amount: formatMoney(certPreview.retentionHeld, activePackage.currency, locale),
                    })}
                  </Text>
                  <Text style={[styles.body, { color: palette.primary, fontWeight: '700' }]}>
                    {t('teamwork.subcontracts.certs.netPayable', {
                      amount: formatMoney(certPreview.netPayable, activePackage.currency, locale),
                    })}
                  </Text>
                  {certOverProjection?.isOverContract ? (
                    <Text style={[styles.meta, { color: palette.warning, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.certForm.previewOverContract', {
                        over: formatMoney(
                          certOverProjection.overAmount,
                          activePackage.currency,
                          locale,
                        ),
                      })}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.workSummaryLabel')}
              </Text>
              <TextInput
                value={certWorkSummary}
                onChangeText={setCertWorkSummary}
                multiline
                maxLength={SUBCONTRACT_WORK_SUMMARY_MAX}
                accessibilityLabel={t('teamwork.subcontracts.certForm.workSummaryLabel')}
                placeholder={t('teamwork.subcontracts.certForm.workSummaryPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { minHeight: 72, textAlignVertical: 'top', color: palette.text, borderColor: palette.border },
                ]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.subcontracts.certForm.inspectionNotesLabel')}
              </Text>
              <TextInput
                value={certInspectionNotes}
                onChangeText={setCertInspectionNotes}
                multiline
                maxLength={SUBCONTRACT_INSPECTION_NOTES_MAX}
                accessibilityLabel={t('teamwork.subcontracts.certForm.inspectionNotesLabel')}
                placeholder={t('teamwork.subcontracts.certForm.inspectionNotesPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { minHeight: 72, textAlignVertical: 'top', color: palette.text, borderColor: palette.border },
                ]}
              />

              <PrimaryButton
                label={
                  certModalMode === 'create'
                    ? t('teamwork.subcontracts.action.create')
                    : t('teamwork.subcontracts.action.save')
                }
                busy={busyKeys.size > 0}
                disabled={busyKeys.size > 0}
                onPress={() => void handleSaveCert()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* ===================================================================== */}
      {/* Human-Approved Decide Certificate Modal (Pinned Concurrency Tokens)    */}
      {/* ===================================================================== */}
      <Modal
        visible={Boolean(decideCertId && decideSnapshot && decidingCert && activePackage)}
        animationType="slide"
        onRequestClose={() => setDecideCertId(null)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            {decideSnapshot && decidingCert && activePackage ? (
              <ScrollView
                style={styles.scrollContainer}
                contentContainerStyle={styles.scrollContent}
              >
                <View style={styles.row}>
                  <SectionHeading>
                    {t('teamwork.subcontracts.decide.title', {
                      num: String(decidingCert.certNo),
                    })}
                  </SectionHeading>
                  <SecondaryButton
                    label={t('teamwork.subcontracts.action.cancel')}
                    onPress={() => setDecideCertId(null)}
                  />
                </View>

                <Banner tone="info">
                  <Body tone="muted">
                    {t('teamwork.subcontracts.decide.humanApprovalNotice')}
                  </Body>
                </Banner>

                {needsMfa ? (
                  <Banner tone="warn">
                    <Body tone="warning">{mfaFeedback || t('stepUp.kernel')}</Body>
                    {onVerifyMfa ? (
                      <PrimaryButton
                        label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                        busy={verifyingMfa}
                        disabled={verifyingMfa}
                        onPress={onVerifyMfa}
                      />
                    ) : null}
                  </Banner>
                ) : null}

                {decideStaleConflict ? (
                  <Banner tone="danger">
                    <Body tone="danger">
                      {decideError || t('teamwork.subcontracts.error.staleCert')}
                    </Body>
                    <SecondaryButton
                      label={t('teamwork.subcontracts.action.reloadLatest')}
                      onPress={() => {
                        setDecideWaitingReload(true);
                        reloadAll();
                      }}
                    />
                  </Banner>
                ) : decideError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{decideError}</Body>
                  </Banner>
                ) : null}

                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('teamwork.subcontracts.decide.approveTab')}
                    selected={decideSnapshot.decision === 'approve'}
                    disabled={
                      !canApproveSubcontractCert(decidingCert, activePackage, canMutate) ||
                      busyKeys.size > 0
                    }
                    onPress={() =>
                      setDecideSnapshot((prev) =>
                        prev ? { ...prev, decision: 'approve' } : prev,
                      )
                    }
                  />
                  <ChoiceChip
                    label={t('teamwork.subcontracts.decide.rejectTab')}
                    selected={decideSnapshot.decision === 'reject'}
                    disabled={busyKeys.size > 0}
                    onPress={() =>
                      setDecideSnapshot((prev) =>
                        prev ? { ...prev, decision: 'reject' } : prev,
                      )
                    }
                  />
                </View>

                {decideSnapshot.decision === 'approve' ? (
                  <>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.decide.certifiedLabel', {
                        currency: activePackage.currency,
                      })}
                    </Text>
                    <TextInput
                      value={decideSnapshot.certifiedAmount}
                      onChangeText={(val) =>
                        setDecideSnapshot((prev) =>
                          prev
                            ? {
                                ...prev,
                                certifiedAmount: val,
                                retentionHeld: prev.retentionTouched ? prev.retentionHeld : '',
                              }
                            : prev,
                        )
                      }
                      keyboardType="decimal-pad"
                      accessibilityLabel={t('teamwork.subcontracts.decide.certifiedLabel', {
                        currency: activePackage.currency,
                      })}
                      style={[styles.input, { color: palette.text, borderColor: palette.border }]}
                    />

                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.subcontracts.decide.retentionLabel', {
                        currency: activePackage.currency,
                        pct: activePackage.retentionPercent,
                      })}
                    </Text>
                    <TextInput
                      value={decideSnapshot.retentionHeld}
                      onChangeText={(val) =>
                        setDecideSnapshot((prev) =>
                          prev
                            ? {
                                ...prev,
                                retentionHeld: val,
                                retentionTouched: val.trim() !== '',
                              }
                            : prev,
                        )
                      }
                      keyboardType="decimal-pad"
                      accessibilityLabel={t('teamwork.subcontracts.decide.retentionLabel', {
                        currency: activePackage.currency,
                        pct: activePackage.retentionPercent,
                      })}
                      style={[styles.input, { color: palette.text, borderColor: palette.border }]}
                    />

                    {decideApprovePreview?.ok && decideOverProjection ? (
                      <View
                        style={[
                          styles.card,
                          { backgroundColor: palette.surface, borderColor: palette.border },
                        ]}
                      >
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                          {t('teamwork.subcontracts.decide.breakdownTitle')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.subcontracts.certs.certified', {
                            amount: formatMoney(
                              decideApprovePreview.certifiedAmount,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.subcontracts.certs.retention', {
                            amount: formatMoney(
                              decideApprovePreview.retentionHeld,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                        <Text style={[styles.amount, { color: palette.primary }]}>
                          {t('teamwork.subcontracts.certs.netPayable', {
                            amount: formatMoney(
                              decideApprovePreview.netPayable,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                        <View style={[styles.divider, { backgroundColor: palette.border }]} />
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.subcontracts.decide.previousCumulative', {
                            amount: formatMoney(
                              decideOverProjection.previousCumulative,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                        <Text
                          style={[
                            styles.meta,
                            {
                              color: decideOverProjection.isOverContract
                                ? palette.danger
                                : palette.text,
                              fontWeight: '600',
                            },
                          ]}
                        >
                          {t('teamwork.subcontracts.decide.projectedCumulative', {
                            amount: formatMoney(
                              decideOverProjection.projectedCumulative,
                              activePackage.currency,
                              locale,
                            ),
                            pct: decideOverProjection.projectedPercent,
                          })}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.subcontracts.decide.contractCap', {
                            amount: formatMoney(
                              decideOverProjection.contractAmount,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                        <Text
                          style={[
                            styles.meta,
                            {
                              color: isSubcontractRemainingNegative(
                                decideOverProjection.remainingAfterApproval,
                              )
                                ? palette.danger
                                : palette.text,
                              fontWeight: '600',
                            },
                          ]}
                        >
                          {t('teamwork.subcontracts.decide.remainingAfter', {
                            amount: formatMoney(
                              decideOverProjection.remainingAfterApproval,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Text>
                      </View>
                    ) : null}

                    {decideOverProjection?.isOverContract ? (
                      <Banner tone="danger">
                        <Text style={[styles.body, { color: palette.danger, fontWeight: '700' }]}>
                          {t('teamwork.subcontracts.decide.overContractTitle')}
                        </Text>
                        <Body tone="danger">
                          {t('teamwork.subcontracts.decide.overContractBody', {
                            projected: formatMoney(
                              decideOverProjection.projectedCumulative,
                              activePackage.currency,
                              locale,
                            ),
                            contract: formatMoney(
                              decideOverProjection.contractAmount,
                              activePackage.currency,
                              locale,
                            ),
                            over: formatMoney(
                              decideOverProjection.overAmount,
                              activePackage.currency,
                              locale,
                            ),
                          })}
                        </Body>
                        <CheckboxRow
                          label={t('teamwork.subcontracts.decide.allowOverContractLabel')}
                          checked={decideSnapshot.allowOverContract}
                          disabled={busyKeys.size > 0}
                          onToggle={() =>
                            setDecideSnapshot((prev) =>
                              prev
                                ? { ...prev, allowOverContract: !prev.allowOverContract }
                                : prev,
                            )
                          }
                        />
                      </Banner>
                    ) : null}

                    {/* Optional Atomic Project Expense Handoff (guarded against archived BOQ & zero net) */}
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <CheckboxRow
                        label={t('teamwork.subcontracts.decide.recordExpenseLabel')}
                        checked={Boolean(
                          !linkedBoqArchived &&
                            !(decideApprovePreview?.ok && decideApprovePreview.isZeroNetPayable) &&
                            decideSnapshot.recordExpense,
                        )}
                        disabled={
                          linkedBoqArchived ||
                          Boolean(
                            decideApprovePreview?.ok && decideApprovePreview.isZeroNetPayable,
                          ) ||
                          busyKeys.size > 0
                        }
                        onToggle={() =>
                          setDecideSnapshot((prev) =>
                            prev ? { ...prev, recordExpense: !prev.recordExpense } : prev,
                          )
                        }
                      />

                      {linkedBoqArchived && selectedDetail?.budgetLine ? (
                        <Banner tone="warn">
                          <Body tone="warning">
                            {t('teamwork.subcontracts.decide.recordExpenseBoqArchivedHint', {
                              code: selectedDetail.budgetLine.code,
                            })}
                          </Body>
                        </Banner>
                      ) : decideApprovePreview?.ok && decideApprovePreview.isZeroNetPayable ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.subcontracts.decide.recordExpenseZeroHint')}
                        </Text>
                      ) : decideSnapshot.recordExpense ? (
                        <View style={{ gap: 8 }}>
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.subcontracts.decide.incurredOnLabel')}
                          </Text>
                          <TextInput
                            value={decideSnapshot.incurredOn}
                            onChangeText={(val) =>
                              setDecideSnapshot((prev) =>
                                prev ? { ...prev, incurredOn: val } : prev,
                              )
                            }
                            accessibilityLabel={t('teamwork.subcontracts.decide.incurredOnLabel')}
                            placeholder="YYYY-MM-DD"
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />
                          <CheckboxRow
                            label={t('teamwork.subcontracts.decide.billableLabel')}
                            checked={decideSnapshot.billable}
                            disabled={busyKeys.size > 0}
                            onToggle={() =>
                              setDecideSnapshot((prev) =>
                                prev ? { ...prev, billable: !prev.billable } : prev,
                              )
                            }
                          />
                        </View>
                      ) : null}
                    </View>
                  </>
                ) : (
                  <Banner tone="info">
                    <Body tone="muted">{t('teamwork.subcontracts.decide.rejectHint')}</Body>
                  </Banner>
                )}

                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('teamwork.subcontracts.decide.notesLabel')}
                </Text>
                <TextInput
                  value={decideSnapshot.inspectionNotes}
                  onChangeText={(val) =>
                    setDecideSnapshot((prev) =>
                      prev ? { ...prev, inspectionNotes: val } : prev,
                    )
                  }
                  multiline
                  maxLength={SUBCONTRACT_INSPECTION_NOTES_MAX}
                  accessibilityLabel={t('teamwork.subcontracts.decide.notesLabel')}
                  placeholder={t('teamwork.subcontracts.decide.notesPlaceholder')}
                  placeholderTextColor={palette.muted}
                  style={[
                    styles.input,
                    {
                      minHeight: 72,
                      textAlignVertical: 'top',
                      color: palette.text,
                      borderColor: palette.border,
                    },
                  ]}
                />

                {decideSnapshot.decision === 'reject' ? (
                  <DangerButton
                    label={t('teamwork.subcontracts.decide.confirmRejectBtn')}
                    busy={busyKeys.size > 0}
                    disabled={busyKeys.size > 0}
                    onPress={handleConfirmDecideCert}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.subcontracts.decide.confirmApproveBtn')}
                    busy={busyKeys.size > 0}
                    disabled={
                      busyKeys.size > 0 ||
                      !decideApprovePreview?.ok ||
                      Boolean(
                        decideOverProjection?.isOverContract && !decideSnapshot.allowOverContract,
                      )
                    }
                    onPress={handleConfirmDecideCert}
                  />
                )}
              </ScrollView>
            ) : null}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
    </View>
  );
}
