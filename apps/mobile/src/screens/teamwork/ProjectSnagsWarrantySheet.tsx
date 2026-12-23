// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Snags & Post-Handover Warranty Sheet (Wave 38B Slice 1, issue #12052):
// Segmented tabs for Pre- & Post-Handover Snags/Punch List, Warranties & R2 StepUpGate Retention Holdback
// + Quick Warranty QR/Code Lookup, and Click-Only Metered @{gm} Warranty Advisor (manager-only).
// Works 100% with AI off; offline mode renders scoped Keychain-cached read-only snapshot and blocks all writes.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Clipboard,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { StepUpGate } from '../../auth/step-up.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import {
  deviceReceiptMedia,
  type CapturedReceiptAsset,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { stepUp as runtimeStepUp, t, teamworkSnagsWarrantyCache } from '../../runtime.ts';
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
import {
  formatDateShort,
  formatDateTimeShort,
  formatMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type {
  CachedProjectSnagsWarrantySnapshot,
  CachedSnagItem,
  CachedSnagSeverity,
  CachedSnagStatus,
  CachedSnagWarrantyCurrency,
  CachedWarrantyItem,
  TeamworkSnagsWarrantyCache,
} from './snags-warranty-cache.ts';
import {
  MAX_SNAG_DESC_LEN,
  MAX_SNAG_LOCATION_LEN,
  MAX_SNAG_RESOLUTION_NOTE_LEN,
  MAX_SNAG_TITLE_LEN,
  MAX_VENDOR_NAME_LEN,
  MAX_WARRANTY_NOTE_LEN,
  MAX_WARRANTY_SCOPE_LEN,
  MAX_WARRANTY_TITLE_LEN,
  SNAG_PHASES,
  SNAG_SEVERITIES,
  SNAG_STATUSES,
  SNAG_WO_VAT_RATES,
  WARRANTY_CURRENCIES,
  WARRANTY_RETENTION_MARK_TARGETS,
  adviseWarrantyOnServer,
  advisorFlagLabelKey,
  buildAdvisorSubcontractorWoPrefill,
  buildClientSafeWarrantyShareText,
  canTransitionSnagStatus,
  compareDecimalStrings,
  computePreHandoverOpenSnags,
  createAdvisorRequestFence,
  createOutOfWarrantyChangeOrderOnServer,
  createSnagOnServer,
  createSnagsWarrantyActionLock,
  createWarrantyOnServer,
  deriveSnagPhase,
  deriveWarrantyDisplayState,
  dispatchSnagWorkOrderOnServer,
  filterSnags,
  findMatchingWarranty,
  formatAdvisorQuoteAmountPrefill,
  formatConflictActionFeedback,
  linkSnagTaskOnServer,
  loadProjectSnagsWarrantyFromServer,
  mapAdvisorVerdictToSnagVerdict,
  markWarrantyRetentionStatusOnServer,
  mergePartialSnagsWarrantySnapshot,
  parseWarrantyQrOrCodeLookup,
  purgeSnagsWarrantyCacheOnError,
  requestWarrantyRetentionReleaseOnServer,
  retentionStatusLabelKey,
  retentionStatusTone,
  sharedSnagsWarrantyIdempotencyStore,
  shouldPurgeCacheForActionError,
  shouldRetainIdempotencyKeyAfterError,
  snagSeverityLabelKey,
  snagSeverityTone,
  snagStatusLabelKey,
  snagStatusTone,
  snagVerdictLabelKey,
  snagVerdictTone,
  spawnWarrantyMaintenanceTaskOnServer,
  sumAdvisorQuoteLinesDecimal,
  transitionSnagOnServer,
  updateSnagOnServer,
  validateSnagPhotoAsset,
  warrantyDisplayStateLabelKey,
  warrantyDisplayStateTone,
  type ScopedSnagsWarrantyIdempotencyStore,
  type SnagPhaseFilter,
  type SnagWorkOrderVatRate,
  type SnagWorkOrderVendorKind,
  type SnagsWarrantyActionOutcome,
  type SnagsWarrantyClient,
  type SnagsWarrantyTab,
  type WarrantyAdvisorApiResult,
  type WarrantyAdvisorDispatchRecommendation,
  type WarrantyRetentionMarkTarget,
} from './snags-warranty-model.ts';
import { readClipboardText } from './voice-capture-model.ts';

export interface ProjectSnagsWarrantyTarget {
  projectId: string;
  projectName: string;
  projectStatus?: CachedProjectSnagsWarrantySnapshot['projectStatus'];
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectSnagsWarrantySheetProps {
  client: SnagsWarrantyClient;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus?: CachedProjectSnagsWarrantySnapshot['projectStatus'];
  canManageFallback: boolean;
  canWriteFallback: boolean;
  locale: Locale;
  todayIso: string;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  stepUp?: StepUpGate;
  crypto?: RandomBytesPort;
  cache?: TeamworkSnagsWarrantyCache;
  idempotencyStore?: ScopedSnagsWarrantyIdempotencyStore;
  sharePort?: SharePort;
  mediaPort?: ReceiptMediaPort;
  onQueueSnagTaskPhoto?: (input: {
    projectId: string;
    taskId: string;
    asset: CapturedReceiptAsset;
  }) => Promise<{ ok: boolean }>;
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function mapValidationCodeToText(code: string | null): string {
  switch (code) {
    case 'INVALID_AMOUNT':
      return t('teamwork.snagsWarranty.validation.invalidAmount');
    case 'INVALID_RETENTION_AMOUNT':
      return t('teamwork.snagsWarranty.validation.invalidRetentionAmount');
    case 'INVALID_DATE':
      return t('teamwork.snagsWarranty.validation.invalidDate');
    case 'INVALID_DATE_RANGE':
      return t('teamwork.snagsWarranty.validation.invalidDateRange');
    case 'INVALID_SLA':
      return t('teamwork.snagsWarranty.validation.invalidSla');
    case 'INVALID_FX_RATE':
      return t('teamwork.snagsWarranty.validation.invalidFxRate');
    default:
      return t('teamwork.snagsWarranty.validation.requiredFields');
  }
}

function formatBytesCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function addOneYearIso(startYmd: string): string {
  const parts = startYmd.split('-');
  if (parts.length !== 3) return startYmd;
  const year = Number.parseInt(parts[0] ?? '2026', 10);
  if (!Number.isFinite(year)) return startYmd;
  const month = parts[1] ?? '01';
  const day = parts[2] ?? '01';
  const safeDay = month === '02' && day === '29' ? '28' : day;
  return `${String(year + 1)}-${month}-${safeDay}`;
}

export function ProjectSnagsWarrantySheet(props: ProjectSnagsWarrantySheetProps) {
  const {
    client,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    projectStatus = 'active',
    canManageFallback,
    canWriteFallback,
    locale,
    todayIso,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    stepUp = runtimeStepUp,
    crypto = deviceCrypto,
    cache = teamworkSnagsWarrantyCache,
    idempotencyStore = sharedSnagsWarrantyIdempotencyStore,
    mediaPort = deviceReceiptMedia,
    onQueueSnagTaskPhoto,
    isScopeStillActive,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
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

  const [activeTab, setActiveTab] = useState<SnagsWarrantyTab>('snags');
  const [snapshot, setSnapshot] = useState<CachedProjectSnagsWarrantySnapshot | null>(null);
  const [snagsFromLive, setSnagsFromLive] = useState(false);
  const [warrantiesFromLive, setWarrantiesFromLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [partialWarning, setPartialWarning] = useState(false);
  const [loadFailedOffline, setLoadFailedOffline] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Snags filters & create form
  const [phaseFilter, setPhaseFilter] = useState<SnagPhaseFilter>('all');
  const [statusFilter, setStatusFilter] = useState<CachedSnagStatus | 'all'>('all');
  const [severityFilter, setSeverityFilter] = useState<CachedSnagSeverity | 'all'>('all');
  const [newSnagOpen, setNewSnagOpen] = useState(false);
  const [snagTitle, setSnagTitle] = useState('');
  const [snagSeverity, setSnagSeverity] = useState<CachedSnagSeverity>('major');
  const [snagLocation, setSnagLocation] = useState('');
  const [snagDesc, setSnagDesc] = useState('');
  const [snagDueOn, setSnagDueOn] = useState('');
  const [snagWarrantyId, setSnagWarrantyId] = useState<string | null>(null);

  // Snag transition note & work order dispatch form
  const [expandedSnagNoteId, setExpandedSnagNoteId] = useState<string | null>(null);
  const [transitionNote, setTransitionNote] = useState('');
  const [transitionNoteEdited, setTransitionNoteEdited] = useState(false);
  const [dispatchWoSnagId, setDispatchWoSnagId] = useState<string | null>(null);
  const [woVendorPartyId, setWoVendorPartyId] = useState<string | null>(null);
  const [woVendorName, setWoVendorName] = useState('');
  const [woVendorKind, setWoVendorKind] = useState<SnagWorkOrderVendorKind>('person');
  const [woAmount, setWoAmount] = useState('');
  const [woCurrency, setWoCurrency] = useState<CachedSnagWarrantyCurrency | null>(null);
  const [woVatRate, setWoVatRate] = useState<SnagWorkOrderVatRate>('KCT');
  const [woDueOn, setWoDueOn] = useState('');
  const [woScope, setWoScope] = useState('');
  const [woConfirmChecked, setWoConfirmChecked] = useState(false);

  // Warranties QR lookup, create form, and retention release/status forms
  const [qrInput, setQrInput] = useState('');
  const [qrMatchedWarrantyId, setQrMatchedWarrantyId] = useState<string | null>(null);
  const [qrValidatedPortalUrl, setQrValidatedPortalUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);

  const [newWarrantyOpen, setNewWarrantyOpen] = useState(false);
  const [warTitle, setWarTitle] = useState('');
  const [warStartOn, setWarStartOn] = useState(todayIso);
  const [warEndOn, setWarEndOn] = useState(() => addOneYearIso(todayIso));
  const [warSlaHours, setWarSlaHours] = useState('24');
  const [warScope, setWarScope] = useState('');
  const [warRetAmount, setWarRetAmount] = useState('0');
  const [warRetCurrency, setWarRetCurrency] = useState<CachedSnagWarrantyCurrency>('VND');
  const [warRetDueOn, setWarRetDueOn] = useState('');

  const [releaseWarrantyId, setReleaseWarrantyId] = useState<string | null>(null);
  const [releaseFxRate, setReleaseFxRate] = useState('');
  const [releaseVoucherDate, setReleaseVoucherDate] = useState(todayIso);
  const [releaseConfirmChecked, setReleaseConfirmChecked] = useState(false);

  const [markRetentionWarrantyId, setMarkRetentionWarrantyId] = useState<string | null>(null);
  const [markRetentionTarget, setMarkRetentionTarget] =
    useState<WarrantyRetentionMarkTarget>('released');
  const [markRetentionNote, setMarkRetentionNote] = useState('');
  const [markRetentionConfirmChecked, setMarkRetentionConfirmChecked] = useState(false);

  // Click-only @Vy (gm) Warranty Advisor state (ZERO auto-spend on mount)
  const [advisorSnagId, setAdvisorSnagId] = useState<string | null>(null);
  const [advisorLoading, setAdvisorLoading] = useState(false);
  const [advisorResult, setAdvisorResult] = useState<WarrantyAdvisorApiResult | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [confirmApplyVerdict, setConfirmApplyVerdict] = useState(false);
  const [applyAlsoLinkWarranty, setApplyAlsoLinkWarranty] = useState(true);
  const [confirmAssignRecId, setConfirmAssignRecId] = useState<string | null>(null);
  const [coFormOpen, setCoFormOpen] = useState(false);
  const [coBillableAmount, setCoBillableAmount] = useState('');
  const [coConfirmChecked, setCoConfirmChecked] = useState(false);

  const actionLockRef = useRef(createSnagsWarrantyActionLock());
  const advisorFenceRef = useRef(createAdvisorRequestFence());
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const liveScopeRef = useRef({ orgId, projectId, snagId: advisorSnagId ?? '' });
  liveScopeRef.current = { orgId, projectId, snagId: advisorSnagId ?? '' };
  const dispatchWoSnagIdRef = useRef<string | null>(null);
  dispatchWoSnagIdRef.current = dispatchWoSnagId;
  const releaseWarrantyIdRef = useRef<string | null>(null);
  releaseWarrantyIdRef.current = releaseWarrantyId;
  const markRetentionWarrantyIdRef = useRef<string | null>(null);
  markRetentionWarrantyIdRef.current = markRetentionWarrantyId;

  const cacheScope = useMemo(
    () => (orgId && userId ? { serverUrl, orgId, userId } : null),
    [serverUrl, orgId, userId],
  );
  const idemScopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}|${projectId}`;
  const isEffectiveOffline = isOfflineOrReadOnly || loadFailedOffline;
  const snagsWriteBlocked = isEffectiveOffline || !snagsFromLive;
  const warrantiesWriteBlocked = isEffectiveOffline || !warrantiesFromLive;

  const canViewManage = snapshot?.canManage ?? canManageFallback;
  const canWrite = snapshot?.canWrite ?? canWriteFallback;
  const canManage = canViewManage && canWrite;
  const projectCurrency: CachedSnagWarrantyCurrency | null = snapshot?.projectCurrency ?? null;

  useEffect(() => {
    mountedRef.current = true;
    const fence = advisorFenceRef.current;
    return () => {
      mountedRef.current = false;
      fence.invalidate({ orgId: null, projectId: '', snagId: '' });
    };
  }, []);

  useEffect(() => {
    setSnagsFromLive(false);
    setWarrantiesFromLive(false);
    setExpandedSnagNoteId(null);
    setTransitionNote('');
    setTransitionNoteEdited(false);
    setQrInput('');
    setQrMatchedWarrantyId(null);
    setQrValidatedPortalUrl(null);
    setQrError(null);
    setDispatchWoSnagId(null);
    setWoVendorPartyId(null);
    setWoVendorName('');
    setWoVendorKind('person');
    setWoAmount('');
    setWoCurrency(null);
    setWoVatRate('KCT');
    setWoDueOn('');
    setWoScope('');
    setWoConfirmChecked(false);
    setReleaseWarrantyId(null);
    setReleaseFxRate('');
    setReleaseConfirmChecked(false);
    setMarkRetentionWarrantyId(null);
    setMarkRetentionNote('');
    setMarkRetentionConfirmChecked(false);
  }, [orgId, projectId]);

  useEffect(() => {
    advisorFenceRef.current.invalidate({ orgId, projectId, snagId: advisorSnagId ?? '' });
    setAdvisorLoading(false);
  }, [orgId, projectId, advisorSnagId]);

  useEffect(() => {
    if (!canViewManage && activeTab === 'advisor') {
      setActiveTab('snags');
    }
  }, [canViewManage, activeTab]);

  const syncBusySet = useCallback(() => {
    setBusyKeys(actionLockRef.current.lockedKeys());
  }, []);

  const loadData = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      const seq = ++loadSeqRef.current;
      const expectedEpoch = cache.epoch();
      if (opts?.isRefresh) setRefreshing(true);
      else setLoading(true);
      setErrorText(null);
      setNeedsMfa(false);

      // Hydrate encrypted Keychain cache first for fast/offline display.
      let cached: CachedProjectSnagsWarrantySnapshot | null = null;
      if (cacheScope) {
        cached = await cache.loadProject(cacheScope, projectId).catch(() => null);
      } else {
        const slugSnapshot = await cache
          .loadByVerifiedSlug(serverUrl, orgSlug, userId)
          .catch(() => null);
        cached = slugSnapshot?.projects.find((p) => p.projectId === projectId) ?? null;
      }
      if (
        cached &&
        mountedRef.current &&
        loadSeqRef.current === seq &&
        (!isScopeStillActive || isScopeStillActive())
      ) {
        setSnapshot((prev) => prev ?? cached);
      }

      if (isOfflineOrReadOnly) {
        if (mountedRef.current && loadSeqRef.current === seq) {
          setSnagsFromLive(false);
          setWarrantiesFromLive(false);
          setLoadFailedOffline(true);
          setLoading(false);
          setRefreshing(false);
        }
        return;
      }

      const outcome = await loadProjectSnagsWarrantyFromServer({
        client,
        projectId,
        projectName,
        projectStatus,
        canManageFallback,
        canWriteFallback,
        onKernelError,
      });

      if (
        !mountedRef.current ||
        loadSeqRef.current !== seq ||
        (isScopeStillActive && !isScopeStillActive())
      ) {
        return;
      }

      if (!outcome.ok) {
        await purgeSnagsWarrantyCacheOnError({
          kind: outcome.kind,
          cache,
          scope: cacheScope,
          projectId,
        });
        if (
          outcome.kind === 'forbidden' ||
          outcome.kind === 'not-found' ||
          outcome.kind === 'auth' ||
          outcome.kind === 'module-disabled'
        ) {
          setSnagsFromLive(false);
          setWarrantiesFromLive(false);
          setSnapshot(null);
          setAdvisorResult(null);
        }
        if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
        } else if (outcome.kind === 'offline') {
          setSnagsFromLive(false);
          setWarrantiesFromLive(false);
          setLoadFailedOffline(true);
        } else if (outcome.kind === 'forbidden') {
          setErrorText(t('teamwork.snagsWarranty.forbidden'));
        } else {
          setErrorText(t('teamwork.snagsWarranty.errorGeneric'));
        }
        setLoading(false);
        setRefreshing(false);
        return;
      }

      setLoadFailedOffline(false);
      setSnagsFromLive(!outcome.sectionErrors.snags);
      setWarrantiesFromLive(!outcome.sectionErrors.warranties);
      setPartialWarning(outcome.partial);
      setSnapshot((prev) =>
        outcome.partial
          ? mergePartialSnagsWarrantySnapshot(outcome.value, prev ?? cached, outcome.sectionErrors)
          : outcome.value,
      );
      setLoading(false);
      setRefreshing(false);

      if (cacheScope && !outcome.partial) {
        await cache
          .saveProject({ ...cacheScope, orgSlug }, outcome.value, { expectedEpoch })
          .catch(() => undefined);
      }
    },
    [
      cache,
      cacheScope,
      canManageFallback,
      canWriteFallback,
      client,
      isOfflineOrReadOnly,
      isScopeStillActive,
      onKernelError,
      orgSlug,
      projectId,
      projectName,
      projectStatus,
      serverUrl,
      userId,
    ],
  );

  useEffect(() => {
    void loadData();
  }, [loadData, refreshToken]);

  const snags = useMemo(() => snapshot?.snags ?? [], [snapshot]);
  const warranties = useMemo(() => snapshot?.warranties ?? [], [snapshot]);

  useEffect(() => {
    if (snags.length === 0) {
      setAdvisorSnagId(null);
      return;
    }
    if (!advisorSnagId || !snags.some((s) => s.id === advisorSnagId)) {
      setAdvisorSnagId(snags[0]?.id ?? null);
    }
  }, [snags, advisorSnagId]);

  const filteredSnags = useMemo(
    () =>
      filterSnags(snags, {
        phase: phaseFilter,
        status: statusFilter,
        severity: severityFilter,
      }),
    [snags, phaseFilter, statusFilter, severityFilter],
  );

  const preHandoverBanner = useMemo(
    () => computePreHandoverOpenSnags(snags, snapshot?.projectStatus ?? projectStatus),
    [snags, snapshot?.projectStatus, projectStatus],
  );

  const handleActionOutcome = useCallback(
    async <T,>(
      outcome: SnagsWarrantyActionOutcome<T>,
      slotKey?: string,
      onSuccess?: (value: T) => void,
    ): Promise<boolean> => {
      if (
        slotKey &&
        (outcome.ok || !shouldRetainIdempotencyKeyAfterError(outcome.kind, outcome.code))
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!mountedRef.current || (isScopeStillActive && !isScopeStillActive())) {
        return false;
      }
      if (!outcome.ok) {
        if (shouldPurgeCacheForActionError(outcome)) {
          await purgeSnagsWarrantyCacheOnError({
            kind: outcome.kind as 'auth' | 'module-disabled',
            cache,
            scope: cacheScope,
            projectId,
          });
          setSnapshot(null);
          setAdvisorResult(null);
        }
        if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
          setFeedback({ tone: 'warn', text: t('stepUp.kernelMfaPrompt') });
        } else if (outcome.kind === 'step-up-cancelled') {
          setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.stepUpCancelled') });
        } else if (outcome.kind === 'step-up-account-mismatch') {
          setFeedback({ tone: 'danger', text: t('teamwork.snagsWarranty.stepUpAccountMismatch') });
        } else if (outcome.kind === 'step-up-failed') {
          setFeedback({ tone: 'danger', text: t('teamwork.snagsWarranty.stepUpFailed') });
        } else if (outcome.kind === 'offline') {
          setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
        } else if (outcome.kind === 'validation') {
          setFeedback({ tone: 'danger', text: mapValidationCodeToText(outcome.code) });
        } else if (outcome.kind === 'forbidden') {
          setFeedback({ tone: 'danger', text: t('teamwork.snagsWarranty.forbidden') });
          if (outcome.code !== 'MANAGER_ONLY') {
            void loadData({ isRefresh: true });
          }
        } else if (outcome.kind === 'not-found') {
          setFeedback({
            tone: 'danger',
            text: outcome.message || t('teamwork.snagsWarranty.actionFailed'),
          });
          void loadData({ isRefresh: true });
        } else if (outcome.kind === 'conflict') {
          setFeedback({
            tone: 'warn',
            text: formatConflictActionFeedback(
              outcome,
              t('teamwork.snagsWarranty.conflictReload'),
            ),
          });
          void loadData({ isRefresh: true });
        } else {
          setFeedback({
            tone: 'danger',
            text: outcome.message || t('teamwork.snagsWarranty.actionFailed'),
          });
        }
        return false;
      }
      onSuccess?.(outcome.value);
      return true;
    },
    [cache, cacheScope, idemScopeKey, idempotencyStore, isScopeStillActive, loadData, projectId],
  );

  // ============================================================================
  // Snag handlers
  // ============================================================================

  const handleCreateSnag = async () => {
    if (isEffectiveOffline) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    const lockKey = 'create-snag';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([
        snagTitle.trim(),
        snagSeverity,
        snagLocation.trim(),
        snagDesc.trim(),
        snagWarrantyId ?? '',
        snagDueOn.trim(),
      ]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await createSnagOnServer({
        client,
        crypto,
        projectId,
        title: snagTitle,
        severity: snagSeverity,
        location: snagLocation,
        description: snagDesc,
        warrantyId: snagWarrantyId,
        dueOn: snagDueOn,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, (val) => {
        setSnagTitle('');
        setSnagLocation('');
        setSnagDesc('');
        setSnagDueOn('');
        setSnagWarrantyId(null);
        setNewSnagOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.snag.createdFeedback', { code: val.snag.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const executeSnagTransition = async (
    snag: CachedSnagItem,
    nextStatus: CachedSnagStatus,
    notePayload?: string | null,
  ) => {
    if (snagsWriteBlocked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    const lockKey = `transition:${snag.id}:${nextStatus}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([
        snag.id,
        nextStatus,
        notePayload === undefined ? '__OMIT__' : notePayload === null ? '__CLEAR__' : notePayload.trim(),
      ]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await transitionSnagOnServer({
        client,
        crypto,
        projectId,
        snagId: snag.id,
        status: nextStatus,
        canManage,
        ...(notePayload !== undefined ? { resolutionNote: notePayload } : {}),
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, (val) => {
        setExpandedSnagNoteId(null);
        setTransitionNote('');
        setTransitionNoteEdited(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.snag.transitionedFeedback', { code: val.snag.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const promptSnagTransition = (
    snag: CachedSnagItem,
    nextStatus: CachedSnagStatus,
    notePayload?: string | null,
  ) => {
    if (snagsWriteBlocked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    if (!canTransitionSnagStatus(nextStatus, canManage)) {
      setFeedback({ tone: 'danger', text: t('teamwork.snagsWarranty.managerOnlyHint') });
      return;
    }
    Alert.alert(
      t('teamwork.snagsWarranty.snag.transitionConfirmTitle'),
      t('teamwork.snagsWarranty.snag.transitionConfirmBody', {
        code: snag.code,
        status: t(snagStatusLabelKey(nextStatus)),
      }),
      [
        { text: t('teamwork.snagsWarranty.advisor.cancelActionBtn'), style: 'cancel' },
        {
          text: t('teamwork.snagsWarranty.advisor.confirmActionBtn'),
          onPress: () => void executeSnagTransition(snag, nextStatus, notePayload),
        },
      ],
    );
  };

  const handleLinkSnagTask = async (snag: CachedSnagItem) => {
    if (isEffectiveOffline) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    const lockKey = `link-task:${snag.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        snag.id,
        crypto,
      );
      const outcome = await linkSnagTaskOnServer({
        client,
        crypto,
        projectId,
        snagId: snag.id,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.snag.linkedTaskFeedback', { code: snag.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleSnagFieldPhoto = async (snag: CachedSnagItem, source: 'camera' | 'library') => {
    if (!snag.linkedTaskId) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.snag.photoNeedTaskHint') });
      return;
    }
    const lockKey = `photo:${snag.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const picked =
        source === 'camera' ? await mediaPort.capturePhoto() : await mediaPort.pickImage();
      if (!mountedRef.current) return;
      if (picked.status === 'cancelled') return;
      if (picked.status === 'permission-denied') {
        setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.snag.photoPermissionDenied') });
        return;
      }
      if (picked.status !== 'picked') {
        setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.snag.photoUnavailable') });
        return;
      }
      const checked = validateSnagPhotoAsset(picked.asset);
      if (!checked.ok) {
        setFeedback({ tone: 'danger', text: t('teamwork.snagsWarranty.snag.photoInvalid') });
        return;
      }
      if (onQueueSnagTaskPhoto) {
        const queued = await onQueueSnagTaskPhoto({
          projectId,
          taskId: snag.linkedTaskId,
          asset: {
            uri: checked.asset.uri,
            bytes: checked.asset.bytes,
            filename: checked.asset.filename,
            mimeType: checked.asset.mimeType,
            sizeBytes: checked.asset.sizeBytes,
          },
        });
        if (!mountedRef.current) return;
        if (queued.ok) {
          setFeedback({
            tone: 'info',
            text: t('teamwork.snagsWarranty.snag.photoQueuedFeedback', {
              name: checked.asset.filename,
              code: snag.code,
            }),
          });
        } else {
          setFeedback({
            tone: 'danger',
            text: t('teamwork.snagsWarranty.actionFailed'),
          });
        }
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.snagsWarranty.snag.photoValidatedHint', {
          name: checked.asset.filename,
          size: formatBytesCompact(checked.asset.sizeBytes),
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleDispatchWorkOrder = async (snag: CachedSnagItem) => {
    if (isEffectiveOffline) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    if (!woConfirmChecked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.validation.confirmRequired') });
      return;
    }
    const lockKey = `dispatch-wo:${snag.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([
        snag.id,
        woVendorPartyId ?? '',
        woVendorName.trim(),
        woVendorKind,
        woAmount.trim(),
        woCurrency ?? '',
        woVatRate,
        woDueOn.trim(),
        woScope.trim(),
      ]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await dispatchSnagWorkOrderOnServer({
        client,
        crypto,
        projectId,
        snagId: snag.id,
        canManage,
        vendorPartyId: woVendorPartyId,
        vendorName: woVendorName,
        vendorKind: woVendorKind,
        agreedAmount: woAmount,
        currency: woCurrency,
        vatRate: woVatRate,
        dueOn: woDueOn,
        scopeMd: woScope,
        locale,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        if (dispatchWoSnagIdRef.current === snag.id) {
          setDispatchWoSnagId(null);
          setWoVendorPartyId(null);
          setWoVendorName('');
          setWoAmount('');
          setWoDueOn('');
          setWoScope('');
          setWoConfirmChecked(false);
        }
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.snag.woDispatchedFeedback', { code: snag.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  // ============================================================================
  // Warranty, QR Lookup & Retention handlers
  // ============================================================================

  const handleRunQrLookup = (rawOverride?: string) => {
    const raw = rawOverride ?? qrInput;
    setQrError(null);
    setQrMatchedWarrantyId(null);
    setQrValidatedPortalUrl(null);
    const parsed = parseWarrantyQrOrCodeLookup(raw, serverUrl);
    if (!parsed.ok) {
      setQrError(t('teamwork.snagsWarranty.warranty.qrInvalid'));
      return;
    }
    if (parsed.kind === 'portal_url' && !parsed.code && !parsed.warrantyId) {
      setQrError(t('teamwork.snagsWarranty.warranty.qrPortalLinkNoCode'));
      return;
    }
    const matched = findMatchingWarranty(warranties, parsed);
    if (!matched) {
      setQrError(
        snapshot?.warrantiesTruncated
          ? t('teamwork.snagsWarranty.warranty.qrNotFoundTruncated', {
              shown: String(warranties.length),
            })
          : t('teamwork.snagsWarranty.warranty.qrNotFound'),
      );
      return;
    }
    if (parsed.portalUrl) {
      setQrValidatedPortalUrl(parsed.portalUrl);
    }
    setQrMatchedWarrantyId(matched.id);
    setFeedback({
      tone: 'info',
      text: t('teamwork.snagsWarranty.warranty.qrMatchedBanner', {
        code: matched.code,
        title: matched.title,
      }),
    });
  };

  const handlePasteQrLookup = async () => {
    const text = await readClipboardText({
      getClipboardString: () => Clipboard.getString(),
    });
    if (!mountedRef.current) return;
    if (!text) {
      setQrError(t('teamwork.snagsWarranty.warranty.qrPasteEmpty'));
      return;
    }
    setQrInput(text.trim());
    handleRunQrLookup(text.trim());
  };

  const handleCopyValidatedPortalLink = async () => {
    if (!qrValidatedPortalUrl) return;
    const copied = await sharePort.copyText(qrValidatedPortalUrl);
    if (!mountedRef.current) return;
    setFeedback({
      tone: copied ? 'info' : 'warn',
      text: copied
        ? t('teamwork.snagsWarranty.warranty.copiedLinkFeedback')
        : t('teamwork.snagsWarranty.warranty.copyShareFailed'),
    });
  };

  const handleShareWarrantySummary = async (w: CachedWarrantyItem) => {
    // Strictly client-safe warranty summary (NEVER includes internal retention holdback amounts
    // or arbitrary pasted portal capability URLs that may belong to another project).
    const message = buildClientSafeWarrantyShareText({
      projectName,
      warranty: w,
      periodLine: t('teamwork.snagsWarranty.warranty.periodLabel', {
        start: formatDateShort(w.warrantyStartOn, locale),
        end: formatDateShort(w.warrantyEndOn, locale),
      }),
      slaLine: t('teamwork.snagsWarranty.warranty.slaLabel', { hours: String(w.slaResponseHours) }),
    });
    const result = await sharePort.shareText({
      title: `${w.code}: ${w.title}`,
      message,
    });
    if (!mountedRef.current) return;
    if (result === 'shared') {
      setFeedback({
        tone: 'info',
        text: t('teamwork.snagsWarranty.warranty.sharedCardFeedback'),
      });
    } else if (result === 'unavailable') {
      const copied = await sharePort.copyText(message);
      setFeedback({
        tone: copied ? 'info' : 'warn',
        text: copied
          ? t('teamwork.snagsWarranty.warranty.copiedLinkFeedback')
          : t('teamwork.snagsWarranty.warranty.copyShareFailed'),
      });
    }
  };

  const handleCreateWarranty = async () => {
    if (isEffectiveOffline) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    const lockKey = 'create-warranty';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([
        warTitle.trim(),
        warScope.trim(),
        warStartOn.trim(),
        warEndOn.trim(),
        warSlaHours.trim(),
        warRetAmount.trim(),
        warRetCurrency,
        warRetDueOn.trim(),
      ]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await createWarrantyOnServer({
        client,
        crypto,
        projectId,
        canManage,
        title: warTitle,
        scopeMd: warScope,
        warrantyStartOn: warStartOn,
        warrantyEndOn: warEndOn,
        slaResponseHours: warSlaHours,
        retentionAmount: warRetAmount,
        retentionCurrency: warRetCurrency,
        retentionReleaseDueOn: warRetDueOn,
        locale,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, (val) => {
        setWarTitle('');
        setWarScope('');
        setWarRetAmount('0');
        setWarRetDueOn('');
        setNewWarrantyOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.warranty.createdFeedback', { code: val.warranty.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleRequestRetentionRelease = async (w: CachedWarrantyItem) => {
    if (warrantiesWriteBlocked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    if (!releaseConfirmChecked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.validation.confirmRequired') });
      return;
    }
    const lockKey = `release-retention:${w.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const currency = w.retentionCurrency ?? projectCurrency ?? 'VND';
      const fingerprint = JSON.stringify([w.id, releaseFxRate.trim(), releaseVoucherDate.trim()]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await requestWarrantyRetentionReleaseOnServer({
        client,
        stepUp,
        crypto,
        projectId,
        warrantyId: w.id,
        canManage,
        currency,
        exchangeRate: releaseFxRate,
        voucherDate: releaseVoucherDate,
        locale,
        stepUpPrompt: t('teamwork.snagsWarranty.warranty.releaseStepUpPrompt', { code: w.code }),
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, (val) => {
        if (releaseWarrantyIdRef.current === w.id) {
          setReleaseWarrantyId(null);
          setReleaseFxRate('');
          setReleaseConfirmChecked(false);
        }
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.warranty.releasedProposalFeedback', {
            code: w.code,
            amount: formatMoney(val.vndAmount, 'VND', locale),
          }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleMarkRetentionStatus = async (w: CachedWarrantyItem) => {
    if (warrantiesWriteBlocked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    if (!markRetentionConfirmChecked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.validation.confirmRequired') });
      return;
    }
    const lockKey = `mark-retention:${w.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([w.id, markRetentionTarget, markRetentionNote.trim()]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await markWarrantyRetentionStatusOnServer({
        client,
        stepUp,
        crypto,
        projectId,
        warrantyId: w.id,
        canManage,
        retentionStatus: markRetentionTarget,
        note: markRetentionNote,
        stepUpPrompt: t('teamwork.snagsWarranty.warranty.markStatusStepUpPrompt', {
          code: w.code,
        }),
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        if (markRetentionWarrantyIdRef.current === w.id) {
          setMarkRetentionWarrantyId(null);
          setMarkRetentionNote('');
          setMarkRetentionConfirmChecked(false);
        }
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.warranty.markStatusFeedback', { code: w.code }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleSpawnMaintenanceTask = async (w: CachedWarrantyItem) => {
    if (warrantiesWriteBlocked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.offlineWriteBlocked') });
      return;
    }
    const lockKey = `spawn-maint:${w.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        `${w.id}:${w.maintenanceNextDueOn ?? ''}`,
        crypto,
      );
      const outcome = await spawnWarrantyMaintenanceTaskOnServer({
        client,
        crypto,
        projectId,
        warrantyId: w.id,
        canManage,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.warranty.spawnedMaintenanceFeedback', {
            code: w.code,
          }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  // ============================================================================
  // Click-Only Metered @{gm} Warranty Advisor handlers
  // ============================================================================

  const handleSelectAdvisorSnag = (nextSnagId: string) => {
    if (nextSnagId === advisorSnagId) return;
    setAdvisorSnagId(nextSnagId);
    setAdvisorLoading(false);
    setAdvisorResult(null);
    setAdvisorError(null);
    setConfirmApplyVerdict(false);
    setConfirmAssignRecId(null);
    setCoFormOpen(false);
    setCoConfirmChecked(false);
  };

  const handleTriggerAdvisor = async () => {
    if (!advisorSnagId) return;
    if (isEffectiveOffline) {
      setAdvisorError(t('teamwork.snagsWarranty.offlineWriteBlocked'));
      return;
    }
    const targetSnagId = advisorSnagId;
    const lockKey = `advise:${targetSnagId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    const token = advisorFenceRef.current.begin({
      orgId,
      projectId,
      snagId: targetSnagId,
    });
    setAdvisorLoading(true);
    setAdvisorError(null);
    setConfirmApplyVerdict(false);
    setConfirmAssignRecId(null);
    setCoFormOpen(false);
    setCoConfirmChecked(false);

    try {
      const outcome = await adviseWarrantyOnServer({
        client,
        projectId,
        snagId: targetSnagId,
        canManage: canViewManage,
        locale,
        isOffline: isEffectiveOffline,
        onKernelError,
      });

      if (
        !mountedRef.current ||
        !advisorFenceRef.current.isCurrent(token, liveScopeRef.current) ||
        (isScopeStillActive && !isScopeStillActive())
      ) {
        return;
      }

      setAdvisorLoading(false);
      if (!outcome.ok) {
        setAdvisorError(
          outcome.kind === 'offline'
            ? t('teamwork.snagsWarranty.offlineWriteBlocked')
            : outcome.kind === 'forbidden'
              ? t('teamwork.snagsWarranty.managerOnlyHint')
              : outcome.message || t('teamwork.snagsWarranty.actionFailed'),
        );
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        return;
      }
      setAdvisorResult(outcome.value);
      if (outcome.value.outOfWarrantyQuoteLines.length > 0) {
        setCoBillableAmount(
          formatAdvisorQuoteAmountPrefill(
            outcome.value.outOfWarrantyQuoteLines,
            outcome.value.currency,
          ),
        );
      } else {
        setCoBillableAmount('');
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleApplyAdvisorVerdict = async () => {
    if (!advisorResult) return;
    const mapped = mapAdvisorVerdictToSnagVerdict(advisorResult);
    if (!mapped) return;
    const lockKey = `apply-verdict:${advisorResult.snagId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const linkWarrantyId =
        applyAlsoLinkWarranty &&
        advisorResult.matchedWarrantyId &&
        advisorResult.verifiedFlagCodes.includes('WITHIN_WARRANTY_WINDOW')
          ? advisorResult.matchedWarrantyId
          : undefined;
      const fingerprint = JSON.stringify([advisorResult.snagId, mapped, linkWarrantyId ?? '']);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await updateSnagOnServer({
        client,
        crypto,
        projectId,
        snagId: advisorResult.snagId,
        coverageVerdict: mapped,
        ...(linkWarrantyId !== undefined ? { warrantyId: linkWarrantyId } : {}),
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        setConfirmApplyVerdict(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.advisor.verdictAppliedFeedback'),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handleAssignRecommendedMember = async (rec: WarrantyAdvisorDispatchRecommendation) => {
    if (!advisorResult || rec.kind !== 'member') return;
    const lockKey = `assign-member:${advisorResult.snagId}:${rec.targetId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const fingerprint = JSON.stringify([advisorResult.snagId, rec.targetId]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await updateSnagOnServer({
        client,
        crypto,
        projectId,
        snagId: advisorResult.snagId,
        assigneeUserId: rec.targetId,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        setConfirmAssignRecId(null);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.advisor.memberAssignedFeedback', { name: rec.label }),
        });
        void loadData({ isRefresh: true });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const handlePrefillSubcontractorWo = (rec: WarrantyAdvisorDispatchRecommendation) => {
    if (!advisorResult) return;
    const prefill = buildAdvisorSubcontractorWoPrefill(rec, advisorResult.currency);
    setDispatchWoSnagId(advisorResult.snagId);
    setWoVendorPartyId(prefill.vendorPartyId);
    setWoVendorName(prefill.vendorName);
    setWoVendorKind(prefill.vendorKind);
    setWoAmount(prefill.agreedAmount);
    setWoCurrency(prefill.currency);
    setWoVatRate(prefill.vatRate);
    setWoDueOn(prefill.dueOn);
    setWoScope(prefill.scopeMd);
    setWoConfirmChecked(false);
    setPhaseFilter('all');
    setStatusFilter('all');
    setSeverityFilter('all');
    setActiveTab('snags');
    setFeedback({
      tone: 'info',
      text: t('teamwork.snagsWarranty.advisor.woPrefilledFeedback'),
    });
  };

  const handleCreateOutOfWarrantyChangeOrder = async () => {
    if (!advisorResult) return;
    if (!coConfirmChecked) {
      setFeedback({ tone: 'warn', text: t('teamwork.snagsWarranty.validation.confirmRequired') });
      return;
    }
    const lockKey = `oow-co:${advisorResult.snagId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusySet();
    try {
      const snagItem = snags.find((s) => s.id === advisorResult.snagId);
      const title = t('teamwork.snagsWarranty.advisor.coDraftTitle', {
        code: advisorResult.snagCode,
      });
      const fingerprint = JSON.stringify([advisorResult.snagId, title, coBillableAmount.trim()]);
      const idempotencyKey = idempotencyStore.getOrCreate(
        idemScopeKey,
        lockKey,
        fingerprint,
        crypto,
      );
      const outcome = await createOutOfWarrantyChangeOrderOnServer({
        client,
        crypto,
        projectId,
        canManage,
        title,
        advisorResult,
        snagTitle: snagItem?.title,
        billableAmount: coBillableAmount,
        locale,
        isOffline: isEffectiveOffline,
        idempotencyKey,
        onKernelError,
      });
      await handleActionOutcome(outcome, lockKey, () => {
        setCoFormOpen(false);
        setCoConfirmChecked(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.snagsWarranty.advisor.coCreatedFeedback', {
            code: advisorResult.snagCode,
          }),
        });
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusySet();
    }
  };

  const promptCopyAdvisorReply = () => {
    if (!advisorResult) return;
    const draftText = advisorResult.clientReplyDraft;
    Alert.alert(
      t('teamwork.snagsWarranty.advisor.replyConfirmTitle'),
      t('teamwork.snagsWarranty.advisor.replyConfirmBody', { gm: gmName }),
      [
        { text: t('teamwork.snagsWarranty.advisor.cancelActionBtn'), style: 'cancel' },
        {
          text: t('teamwork.snagsWarranty.advisor.confirmActionBtn'),
          onPress: () => {
            void sharePort.copyText(draftText).then((copied) => {
              if (!mountedRef.current) return;
              setFeedback({
                tone: copied ? 'info' : 'warn',
                text: copied
                  ? t('teamwork.snagsWarranty.advisor.copiedReplyFeedback')
                  : t('teamwork.snagsWarranty.warranty.copyShareFailed'),
              });
            });
          },
        },
      ],
    );
  };

  // ============================================================================
  // Render
  // ============================================================================

  const advisorMappedVerdict = advisorResult ? mapAdvisorVerdictToSnagVerdict(advisorResult) : null;
  const advisorQuoteTotal =
    advisorResult && advisorResult.outOfWarrantyQuoteLines.length > 0
      ? sumAdvisorQuoteLinesDecimal(advisorResult.outOfWarrantyQuoteLines)
      : null;
  const advisorSnagChips = useMemo(() => {
    const head = snags.slice(0, 12);
    if (advisorSnagId && !head.some((s) => s.id === advisorSnagId)) {
      const selected = snags.find((s) => s.id === advisorSnagId);
      if (selected) return [selected, ...head.slice(0, 11)];
    }
    return head;
  }, [snags, advisorSnagId]);

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void loadData({ isRefresh: true })}
          tintColor={palette.primary}
        />
      }
    >
      <View style={styles.row}>
        <SecondaryButton
          label={t('teamwork.snagsWarranty.back')}
          accessibilityLabel={t('teamwork.snagsWarranty.back')}
          onPress={onBack}
        />
        <SecondaryButton
          label={t('teamwork.snagsWarranty.refresh')}
          disabled={loading || refreshing || isOfflineOrReadOnly}
          onPress={() => void loadData({ isRefresh: true })}
        />
      </View>

      <View style={{ gap: 2 }}>
        <SectionHeading>{t('teamwork.snagsWarranty.title')}</SectionHeading>
        <Text style={[styles.meta, { color: palette.muted }]}>{projectName}</Text>
      </View>

      <Body tone="muted">{t('teamwork.snagsWarranty.aiOffHint')}</Body>

      {isEffectiveOffline ? (
        <Banner tone="warn">
          <Body tone="warning">
            {snapshot
              ? t('teamwork.snagsWarranty.offlineBanner', {
                  time: formatDateTimeShort(snapshot.savedAt, locale),
                  gm: gmName,
                })
              : t('teamwork.snagsWarranty.offlineNoCache')}
          </Body>
        </Banner>
      ) : snapshot ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.snagsWarranty.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      {partialWarning ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.snagsWarranty.partialWarning')}</Body>
        </Banner>
      ) : null}

      {needsMfa ? (
        <Banner tone="warn">
          <Body tone="warning">{mfaFeedback || t('stepUp.kernelMfaPrompt')}</Body>
          {onVerifyMfa ? (
            <PrimaryButton
              label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
              busy={verifyingMfa}
              onPress={onVerifyMfa}
            />
          ) : null}
        </Banner>
      ) : null}

      {errorText ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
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

      {preHandoverBanner.showBanner ? (
        <Banner tone="warn" accessibilityRole="alert">
          <Body tone="warning">
            {t('teamwork.snagsWarranty.preHandoverBanner', {
              open: String(preHandoverBanner.openCount),
              critical: String(preHandoverBanner.criticalCount),
            })}
          </Body>
        </Banner>
      ) : null}

      {snapshot?.snagsTruncated ? (
        <Banner tone="info">
          <Body tone="muted">
            {t('teamwork.snagsWarranty.truncatedBanner', {
              shown: String(snags.length),
              total: String(snapshot.snagsTotal),
            })}
          </Body>
        </Banner>
      ) : null}

      {snapshot?.warrantiesTruncated ? (
        <Banner tone="info">
          <Body tone="muted">
            {t('teamwork.snagsWarranty.warrantiesTruncatedBanner', {
              shown: String(warranties.length),
            })}
          </Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.snagsWarranty.tabs.snags', {
            count: String(snapshot?.snagsTotal ?? snags.length),
          })}
          selected={activeTab === 'snags'}
          onPress={() => setActiveTab('snags')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.snagsWarranty.tabs.warranties', { count: String(warranties.length) })}
          selected={activeTab === 'warranties'}
          onPress={() => setActiveTab('warranties')}
        />
        {canViewManage ? (
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.snagsWarranty.tabs.advisor', { gm: gmName })}
            selected={activeTab === 'advisor'}
            onPress={() => setActiveTab('advisor')}
          />
        ) : null}
      </View>

      {loading && !snapshot ? (
        <View style={{ paddingVertical: 24, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator color={palette.primary} />
          <Body tone="muted">{t('teamwork.snagsWarranty.loading')}</Body>
        </View>
      ) : activeTab === 'snags' ? (
        <View style={{ gap: 12 }}>
          {snapshot ? (
            <View style={styles.actionsRow}>
              <Badge
                label={t('teamwork.snagsWarranty.snag.summaryOpen', {
                  count: String(snapshot.snagsSummary.open),
                })}
                tone="warn"
              />
              <Badge
                label={t('teamwork.snagsWarranty.snag.summaryInProgress', {
                  count: String(snapshot.snagsSummary.inProgress),
                })}
                tone="info"
              />
              <Badge
                label={t('teamwork.snagsWarranty.snag.summaryFixed', {
                  count: String(snapshot.snagsSummary.fixed),
                })}
                tone="info"
              />
              <Badge
                label={t('teamwork.snagsWarranty.snag.summaryVerified', {
                  count: String(snapshot.snagsSummary.verified),
                })}
                tone="success"
              />
              {snapshot.snagsSummary.openCritical > 0 ? (
                <Badge
                  label={t('teamwork.snagsWarranty.snag.summaryCritical', {
                    count: String(snapshot.snagsSummary.openCritical),
                  })}
                  tone="danger"
                />
              ) : null}
              {snapshot.snagsSummary.slaBreachedCount > 0 ? (
                <Badge
                  label={t('teamwork.snagsWarranty.snag.summarySlaBreached', {
                    count: String(snapshot.snagsSummary.slaBreachedCount),
                  })}
                  tone="danger"
                />
              ) : null}
            </View>
          ) : null}

          {canWrite ? (
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  newSnagOpen
                    ? t('teamwork.snagsWarranty.snag.closeFormBtn')
                    : t('teamwork.snagsWarranty.snag.newBtn')
                }
                disabled={isEffectiveOffline}
                onPress={() => setNewSnagOpen((v) => !v)}
              />
            </View>
          ) : null}

          {newSnagOpen && canWrite ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.snag.formTitleLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.snag.formTitleLabel')}
                value={snagTitle}
                onChangeText={setSnagTitle}
                maxLength={MAX_SNAG_TITLE_LEN}
                placeholder={t('teamwork.snagsWarranty.snag.formTitlePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.snag.filterSeverityLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {SNAG_SEVERITIES.map((sev) => (
                  <ChoiceChip
                    key={sev}
                    label={t(snagSeverityLabelKey(sev))}
                    selected={snagSeverity === sev}
                    onPress={() => setSnagSeverity(sev)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.snag.formLocationLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.snag.formLocationLabel')}
                value={snagLocation}
                onChangeText={setSnagLocation}
                maxLength={MAX_SNAG_LOCATION_LEN}
                placeholder={t('teamwork.snagsWarranty.snag.formLocationPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.snag.formDescLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.snag.formDescLabel')}
                value={snagDesc}
                onChangeText={setSnagDesc}
                maxLength={MAX_SNAG_DESC_LEN}
                multiline
                placeholder={t('teamwork.snagsWarranty.snag.formDescPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, minHeight: 80 },
                ]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.snag.formDueLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.snag.formDueLabel')}
                value={snagDueOn}
                onChangeText={setSnagDueOn}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              {warranties.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.snagsWarranty.snag.formWarrantyLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.snagsWarranty.snag.formWarrantyNone')}
                      selected={snagWarrantyId === null}
                      onPress={() => setSnagWarrantyId(null)}
                    />
                    {warranties.map((w) => (
                      <ChoiceChip
                        key={w.id}
                        label={`${w.code}: ${w.title.slice(0, 24)}`}
                        selected={snagWarrantyId === w.id}
                        onPress={() => setSnagWarrantyId(w.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              <PrimaryButton
                label={t('teamwork.snagsWarranty.snag.createSubmitBtn')}
                busy={busyKeys.has('create-snag')}
                disabled={isEffectiveOffline}
                onPress={() => void handleCreateSnag()}
              />
            </View>
          ) : null}

          <View style={{ gap: 6 }}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.snagsWarranty.snag.filterPhaseLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {SNAG_PHASES.map((phase) => (
                <ChoiceChip
                  key={phase}
                  label={
                    phase === 'all'
                      ? t('teamwork.snagsWarranty.snag.phase.all')
                      : phase === 'pre_handover'
                        ? t('teamwork.snagsWarranty.snag.phase.pre_handover')
                        : t('teamwork.snagsWarranty.snag.phase.post_handover')
                  }
                  selected={phaseFilter === phase}
                  onPress={() => setPhaseFilter(phase)}
                />
              ))}
            </View>

            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.snagsWarranty.snag.filterStatusLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.snagsWarranty.snag.phase.all')}
                selected={statusFilter === 'all'}
                onPress={() => setStatusFilter('all')}
              />
              {SNAG_STATUSES.map((st) => (
                <ChoiceChip
                  key={st}
                  label={t(snagStatusLabelKey(st))}
                  selected={statusFilter === st}
                  onPress={() => setStatusFilter(st)}
                />
              ))}
            </View>

            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.snagsWarranty.snag.filterSeverityLabel')}
            </Text>
            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.snagsWarranty.snag.phase.all')}
                selected={severityFilter === 'all'}
                onPress={() => setSeverityFilter('all')}
              />
              {SNAG_SEVERITIES.map((sev) => (
                <ChoiceChip
                  key={sev}
                  label={t(snagSeverityLabelKey(sev))}
                  selected={severityFilter === sev}
                  onPress={() => setSeverityFilter(sev)}
                />
              ))}
            </View>
          </View>

          {filteredSnags.length === 0 ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.snagsWarranty.snag.emptyTitle')}
              </Text>
              <Body tone="muted">{t('teamwork.snagsWarranty.snag.emptyBody')}</Body>
            </View>
          ) : (
            filteredSnags.map((snag) => {
              const phase = deriveSnagPhase(snag);
              const woOpen = dispatchWoSnagId === snag.id;
              return (
                <View
                  key={snag.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {`${snag.code}: ${snag.title}`}
                    </Text>
                  </View>

                  <View style={styles.actionsRow}>
                    <Badge
                      label={
                        phase === 'pre_handover'
                          ? t('teamwork.snagsWarranty.snag.phase.pre_handover')
                          : t('teamwork.snagsWarranty.snag.phase.post_handover')
                      }
                      tone="info"
                    />
                    <Badge
                      label={t(snagSeverityLabelKey(snag.severity))}
                      tone={snagSeverityTone(snag.severity)}
                    />
                    <Badge
                      label={t(snagStatusLabelKey(snag.status))}
                      tone={snagStatusTone(snag.status)}
                    />
                    <Badge
                      label={t(snagVerdictLabelKey(snag.coverageVerdict))}
                      tone={snagVerdictTone(snag.coverageVerdict)}
                    />
                    {snag.slaBreached ? (
                      <Badge
                        label={t('teamwork.snagsWarranty.snag.slaBreachedBadge')}
                        tone="danger"
                      />
                    ) : null}
                    {snag.origin === 'portal_defect' ? (
                      <Badge
                        label={t('teamwork.snagsWarranty.snag.originPortal')}
                        tone="warn"
                      />
                    ) : null}
                    {snag.linkedTaskId ? (
                      <Badge
                        label={t('teamwork.snagsWarranty.snag.linkedTaskBadge')}
                        tone="info"
                      />
                    ) : null}
                    {snag.linkedWorkOrderId ? (
                      <Badge
                        label={t('teamwork.snagsWarranty.snag.linkedWoBadge')}
                        tone="success"
                      />
                    ) : null}
                  </View>

                  {snag.tainted ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('teamwork.snagsWarranty.snag.taintedNotice')}</Body>
                    </Banner>
                  ) : null}

                  {snag.location ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.snagsWarranty.snag.locationLabel', { location: snag.location })}
                    </Text>
                  ) : null}
                  {snag.dueOn ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.snagsWarranty.snag.dueLabel', {
                        date: formatDateShort(snag.dueOn, locale),
                      })}
                    </Text>
                  ) : null}
                  {snag.assigneeName ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.snagsWarranty.snag.assigneeLabel', { name: snag.assigneeName })}
                    </Text>
                  ) : null}
                  {snag.description ? <Body>{snag.description}</Body> : null}
                  {snag.hasPhoto ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {snag.photoFilename
                        ? t('teamwork.snagsWarranty.snag.photoAttached', {
                            name: snag.photoFilename,
                          })
                        : t('teamwork.snagsWarranty.snag.photoAttachedFallback')}
                    </Text>
                  ) : null}
                  {snag.hasResolvedPhoto ? (
                    <Text style={[styles.meta, { color: palette.success }]}>
                      {t('teamwork.snagsWarranty.snag.resolvedPhotoAttached')}
                    </Text>
                  ) : null}
                  {snag.resolutionNote ? <Body tone="muted">{snag.resolutionNote}</Body> : null}

                  {canWrite ? (
                    <View style={{ gap: 8, paddingTop: 4 }}>
                      {expandedSnagNoteId === snag.id ? (
                        <View style={{ gap: 8 }}>
                          <TextInput
                            accessibilityLabel={t('teamwork.snagsWarranty.snag.transitionNoteLabel')}
                            value={transitionNote}
                            onChangeText={(val) => {
                              setTransitionNote(val);
                              setTransitionNoteEdited(true);
                            }}
                            maxLength={MAX_SNAG_RESOLUTION_NOTE_LEN}
                            placeholder={t('teamwork.snagsWarranty.snag.transitionNotePlaceholder')}
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />
                          <View style={styles.actionsRow}>
                            <PrimaryButton
                              label={t('teamwork.snagsWarranty.snag.transitionToFixed')}
                              disabled={snagsWriteBlocked}
                              busy={busyKeys.has(`transition:${snag.id}:fixed`)}
                              onPress={() => {
                                const notePayload = !transitionNoteEdited
                                  ? undefined
                                  : transitionNote.trim().length === 0
                                    ? snag.resolutionNote
                                      ? null
                                      : undefined
                                    : transitionNote;
                                promptSnagTransition(snag, 'fixed', notePayload);
                              }}
                            />
                            <SecondaryButton
                              label={t('teamwork.snagsWarranty.advisor.cancelActionBtn')}
                              onPress={() => {
                                setExpandedSnagNoteId(null);
                                setTransitionNote('');
                                setTransitionNoteEdited(false);
                              }}
                            />
                          </View>
                        </View>
                      ) : null}

                      <View style={styles.actionsRow}>
                        {snag.status === 'open' ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.snag.transitionToInProgress')}
                            disabled={snagsWriteBlocked}
                            busy={busyKeys.has(`transition:${snag.id}:in_progress`)}
                            onPress={() => promptSnagTransition(snag, 'in_progress')}
                          />
                        ) : null}
                        {(snag.status === 'open' || snag.status === 'in_progress') &&
                        expandedSnagNoteId !== snag.id ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.snag.transitionToFixed')}
                            disabled={snagsWriteBlocked}
                            busy={busyKeys.has(`transition:${snag.id}:fixed`)}
                            onPress={() => {
                              setExpandedSnagNoteId(snag.id);
                              setTransitionNote(snag.resolutionNote ?? '');
                              setTransitionNoteEdited(false);
                            }}
                          />
                        ) : null}
                        {canManage && snag.status !== 'verified' ? (
                          <PrimaryButton
                            label={t('teamwork.snagsWarranty.snag.transitionToVerified')}
                            disabled={snagsWriteBlocked}
                            busy={busyKeys.has(`transition:${snag.id}:verified`)}
                            onPress={() => promptSnagTransition(snag, 'verified')}
                          />
                        ) : null}
                        {canManage && snag.status !== 'wont_fix' && snag.status !== 'verified' ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.snag.transitionToWontFix')}
                            disabled={snagsWriteBlocked}
                            busy={busyKeys.has(`transition:${snag.id}:wont_fix`)}
                            onPress={() => promptSnagTransition(snag, 'wont_fix')}
                          />
                        ) : null}
                        {!snag.linkedTaskId ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.snag.linkTaskBtn')}
                            disabled={isEffectiveOffline}
                            busy={busyKeys.has(`link-task:${snag.id}`)}
                            onPress={() => void handleLinkSnagTask(snag)}
                          />
                        ) : (
                          <>
                            <SecondaryButton
                              label={t('teamwork.snagsWarranty.snag.photoCaptureBtn')}
                              disabled={busyKeys.has(`photo:${snag.id}`)}
                              onPress={() => void handleSnagFieldPhoto(snag, 'camera')}
                            />
                            <SecondaryButton
                              label={t('teamwork.snagsWarranty.snag.photoLibraryBtn')}
                              disabled={busyKeys.has(`photo:${snag.id}`)}
                              onPress={() => void handleSnagFieldPhoto(snag, 'library')}
                            />
                          </>
                        )}
                        {canManage ? (
                          <SecondaryButton
                            label={
                              snag.linkedWorkOrderId
                                ? t('teamwork.snagsWarranty.snag.redispatchWoBtn')
                                : t('teamwork.snagsWarranty.snag.dispatchWoBtn')
                            }
                            disabled={isEffectiveOffline}
                            onPress={() => {
                              if (woOpen) {
                                setDispatchWoSnagId(null);
                              } else {
                                setDispatchWoSnagId(snag.id);
                                setWoVendorPartyId(null);
                                setWoVendorName('');
                                setWoVendorKind('person');
                                setWoAmount('');
                                setWoCurrency(projectCurrency);
                                setWoVatRate('KCT');
                                setWoDueOn('');
                                setWoScope('');
                              }
                              setWoConfirmChecked(false);
                            }}
                          />
                        ) : null}
                        {canViewManage ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.snag.openAdvisorBtn', { gm: gmName })}
                            onPress={() => {
                              handleSelectAdvisorSnag(snag.id);
                              setActiveTab('advisor');
                            }}
                          />
                        ) : null}
                      </View>

                      {woOpen && canManage ? (
                        <View
                          style={[
                            styles.card,
                            { backgroundColor: palette.background, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {t('teamwork.snagsWarranty.snag.dispatchWoTitle', { code: snag.code })}
                          </Text>

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.snagsWarranty.snag.woVendorNameLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t('teamwork.snagsWarranty.snag.woVendorNameLabel')}
                            value={woVendorName}
                            onChangeText={setWoVendorName}
                            maxLength={MAX_VENDOR_NAME_LEN}
                            placeholder={t('teamwork.snagsWarranty.snag.woVendorNamePlaceholder')}
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />

                          <View style={styles.actionsRow}>
                            <ChoiceChip
                              label={t('teamwork.snagsWarranty.snag.woVendorKindPerson')}
                              selected={woVendorKind === 'person'}
                              onPress={() => setWoVendorKind('person')}
                            />
                            <ChoiceChip
                              label={t('teamwork.snagsWarranty.snag.woVendorKindCompany')}
                              selected={woVendorKind === 'company'}
                              onPress={() => setWoVendorKind('company')}
                            />
                          </View>

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {woCurrency
                              ? t('teamwork.snagsWarranty.snag.woAmountLabel', {
                                  currency: woCurrency,
                                })
                              : t('teamwork.snagsWarranty.snag.woAmountLabelUnknown')}
                          </Text>
                          <TextInput
                            accessibilityLabel={
                              woCurrency
                                ? t('teamwork.snagsWarranty.snag.woAmountLabel', {
                                    currency: woCurrency,
                                  })
                                : t('teamwork.snagsWarranty.snag.woAmountLabelUnknown')
                            }
                            value={woAmount}
                            onChangeText={setWoAmount}
                            keyboardType="decimal-pad"
                            placeholder="1500000"
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.snagsWarranty.snag.woVatLabel')}
                          </Text>
                          <View style={styles.actionsRow}>
                            {SNAG_WO_VAT_RATES.map((rate) => (
                              <ChoiceChip
                                key={rate}
                                label={rate}
                                selected={woVatRate === rate}
                                onPress={() => setWoVatRate(rate)}
                              />
                            ))}
                          </View>

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.snagsWarranty.snag.woDueLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t('teamwork.snagsWarranty.snag.woDueLabel')}
                            value={woDueOn}
                            onChangeText={setWoDueOn}
                            placeholder="YYYY-MM-DD"
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.snagsWarranty.snag.woScopeLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t('teamwork.snagsWarranty.snag.woScopeLabel')}
                            value={woScope}
                            onChangeText={setWoScope}
                            maxLength={MAX_WARRANTY_SCOPE_LEN}
                            multiline
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border, minHeight: 72 },
                            ]}
                          />

                          <CheckboxRow
                            label={t('teamwork.snagsWarranty.snag.woConfirmCheck')}
                            checked={woConfirmChecked}
                            onToggle={() => setWoConfirmChecked((v) => !v)}
                          />

                          <PrimaryButton
                            label={t('teamwork.snagsWarranty.snag.woSubmitBtn')}
                            busy={busyKeys.has(`dispatch-wo:${snag.id}`)}
                            disabled={isEffectiveOffline || !woConfirmChecked}
                            onPress={() => void handleDispatchWorkOrder(snag)}
                          />
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })
          )}
        </View>
      ) : activeTab === 'warranties' ? (
        <View style={{ gap: 12 }}>
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.snagsWarranty.warranty.qrLookupHeading')}</SectionHeading>
            <TextInput
              accessibilityLabel={t('teamwork.snagsWarranty.warranty.qrLookupHeading')}
              value={qrInput}
              onChangeText={setQrInput}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={t('teamwork.snagsWarranty.warranty.qrLookupPlaceholder')}
              placeholderTextColor={palette.muted}
              style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            />
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={t('teamwork.snagsWarranty.warranty.qrPasteBtn')}
                onPress={() => void handlePasteQrLookup()}
              />
              <PrimaryButton
                label={t('teamwork.snagsWarranty.warranty.qrSearchBtn')}
                onPress={() => handleRunQrLookup()}
              />
              {qrInput.length > 0 || qrMatchedWarrantyId ? (
                <SecondaryButton
                  label={t('teamwork.snagsWarranty.warranty.qrClearBtn')}
                  onPress={() => {
                    setQrInput('');
                    setQrMatchedWarrantyId(null);
                    setQrValidatedPortalUrl(null);
                    setQrError(null);
                  }}
                />
              ) : null}
              {qrValidatedPortalUrl ? (
                <SecondaryButton
                  label={t('teamwork.snagsWarranty.warranty.copyCardLinkBtn')}
                  onPress={() => void handleCopyValidatedPortalLink()}
                />
              ) : null}
            </View>
            {qrError ? (
              <Banner tone="danger">
                <Body tone="danger">{qrError}</Body>
              </Banner>
            ) : null}
            <Body tone="muted">
              {snapshot && snapshot.liveWarrantyPortalLinkCount > 0
                ? t('teamwork.snagsWarranty.warranty.portalCardHint', {
                    count: String(snapshot.liveWarrantyPortalLinkCount),
                  })
                : t('teamwork.snagsWarranty.warranty.noPortalCardHint')}
            </Body>
          </View>

          {snapshot ? (
            <View style={styles.actionsRow}>
              <Badge
                label={t('teamwork.snagsWarranty.warranty.summaryActive', {
                  count: String(snapshot.warrantySummary.activeCount),
                })}
                tone="success"
              />
              <Badge
                label={t('teamwork.snagsWarranty.warranty.summaryExpiring', {
                  count: String(snapshot.warrantySummary.expiringSoonCount),
                })}
                tone="warn"
              />
              <Badge
                label={t('teamwork.snagsWarranty.warranty.summaryExpired', {
                  count: String(snapshot.warrantySummary.expiredCount),
                })}
                tone="danger"
              />
              {Object.entries(snapshot.warrantySummary.retentionHeldByCurrency).map(
                ([ccy, amount]) => (
                  <Badge
                    key={ccy}
                    label={t('teamwork.snagsWarranty.warranty.summaryRetentionHeld', {
                      amount: formatMoney(amount, ccy, locale),
                    })}
                    tone="warn"
                  />
                ),
              )}
            </View>
          ) : null}

          {canManage ? (
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  newWarrantyOpen
                    ? t('teamwork.snagsWarranty.snag.closeFormBtn')
                    : t('teamwork.snagsWarranty.warranty.newBtn')
                }
                disabled={isEffectiveOffline}
                onPress={() => setNewWarrantyOpen((v) => !v)}
              />
            </View>
          ) : null}

          {newWarrantyOpen && canManage ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formTitleLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formTitleLabel')}
                value={warTitle}
                onChangeText={setWarTitle}
                maxLength={MAX_WARRANTY_TITLE_LEN}
                placeholder={t('teamwork.snagsWarranty.warranty.formTitlePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formStartLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formStartLabel')}
                value={warStartOn}
                onChangeText={setWarStartOn}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formEndLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formEndLabel')}
                value={warEndOn}
                onChangeText={setWarEndOn}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formSlaResponseLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formSlaResponseLabel')}
                value={warSlaHours}
                onChangeText={setWarSlaHours}
                keyboardType="number-pad"
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formScopeLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formScopeLabel')}
                value={warScope}
                onChangeText={setWarScope}
                maxLength={MAX_WARRANTY_SCOPE_LEN}
                multiline
                placeholder={t('teamwork.snagsWarranty.warranty.formScopePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, minHeight: 72 },
                ]}
              />

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formRetentionAmountLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formRetentionAmountLabel')}
                value={warRetAmount}
                onChangeText={setWarRetAmount}
                keyboardType="decimal-pad"
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <View style={styles.actionsRow}>
                {WARRANTY_CURRENCIES.map((ccy) => (
                  <ChoiceChip
                    key={ccy}
                    label={ccy}
                    selected={warRetCurrency === ccy}
                    onPress={() => setWarRetCurrency(ccy)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.snagsWarranty.warranty.formRetentionDueLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.snagsWarranty.warranty.formRetentionDueLabel')}
                value={warRetDueOn}
                onChangeText={setWarRetDueOn}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <PrimaryButton
                label={t('teamwork.snagsWarranty.warranty.createSubmitBtn')}
                busy={busyKeys.has('create-warranty')}
                disabled={isEffectiveOffline}
                onPress={() => void handleCreateWarranty()}
              />
            </View>
          ) : null}

          {warranties.length === 0 ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.snagsWarranty.warranty.emptyTitle')}
              </Text>
              <Body tone="muted">{t('teamwork.snagsWarranty.warranty.emptyBody')}</Body>
            </View>
          ) : (
            warranties.map((w) => {
              const display = deriveWarrantyDisplayState(w, todayIso);
              const isHighlighted = qrMatchedWarrantyId === w.id;
              const retCurrency = w.retentionCurrency ?? projectCurrency ?? 'VND';
              const hasPositiveRetention =
                w.retentionAmount !== null &&
                compareDecimalStrings(w.retentionAmount, '0') === 1;
              const canReleaseRetention =
                canManage && hasPositiveRetention && w.retentionStatus === 'held';
              const canMarkRetention =
                canManage &&
                w.retentionStatus !== null &&
                w.retentionStatus !== 'none' &&
                w.retentionStatus !== 'forfeited';
              const allowedMarkTargets: readonly WarrantyRetentionMarkTarget[] =
                w.retentionStatus === 'released' ? ['held'] : WARRANTY_RETENTION_MARK_TARGETS;
              const releaseOpen = releaseWarrantyId === w.id;
              const markOpen = markRetentionWarrantyId === w.id;

              return (
                <View
                  key={w.id}
                  style={[
                    styles.card,
                    {
                      backgroundColor: palette.surface,
                      borderColor: isHighlighted ? palette.primary : palette.border,
                      borderWidth: isHighlighted ? 2 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {`${w.code}: ${w.title}`}
                  </Text>

                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(warrantyDisplayStateLabelKey(display.state))}
                      tone={warrantyDisplayStateTone(display.state)}
                    />
                    {display.daysRemaining !== null ? (
                      <Badge
                        label={
                          display.daysRemaining >= 0
                            ? t('teamwork.snagsWarranty.warranty.daysRemaining', {
                                days: String(display.daysRemaining),
                              })
                            : t('teamwork.snagsWarranty.warranty.daysExpired', {
                                days: String(Math.abs(display.daysRemaining)),
                              })
                        }
                        tone={display.daysRemaining < 0 ? 'danger' : 'info'}
                      />
                    ) : null}
                    {w.retentionStatus ? (
                      <Badge
                        label={t(retentionStatusLabelKey(w.retentionStatus))}
                        tone={retentionStatusTone(w.retentionStatus)}
                      />
                    ) : null}
                  </View>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.snagsWarranty.warranty.periodLabel', {
                      start: formatDateShort(w.warrantyStartOn, locale),
                      end: formatDateShort(w.warrantyEndOn, locale),
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.snagsWarranty.warranty.slaLabel', {
                      hours: String(w.slaResponseHours),
                    })}
                    {w.slaResolutionHours
                      ? ` | ${t('teamwork.snagsWarranty.warranty.slaResolutionLabel', {
                          hours: String(w.slaResolutionHours),
                        })}`
                      : ''}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.snagsWarranty.warranty.openSnagsCount', {
                      count: String(w.openSnagCount),
                    })}
                  </Text>
                  {w.scopePreview ? <Body>{w.scopePreview}</Body> : null}

                  {canViewManage && w.retentionAmount !== null ? (
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.background, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                        {t('teamwork.snagsWarranty.warranty.retentionHeading')}
                      </Text>
                      <Text style={[styles.amount, { color: palette.text }]}>
                        {t('teamwork.snagsWarranty.warranty.retentionAmountLabel', {
                          amount: formatMoney(w.retentionAmount, retCurrency, locale),
                        })}
                      </Text>
                      {w.retentionReleaseDueOn ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.snagsWarranty.warranty.retentionDueLabel', {
                            date: formatDateShort(w.retentionReleaseDueOn, locale),
                          })}
                        </Text>
                      ) : null}

                      <View style={styles.actionsRow}>
                        {canReleaseRetention ? (
                          <PrimaryButton
                            label={t('teamwork.snagsWarranty.warranty.releaseBtn')}
                            disabled={warrantiesWriteBlocked}
                            onPress={() => {
                              setReleaseWarrantyId(releaseOpen ? null : w.id);
                              setReleaseFxRate('');
                              setReleaseVoucherDate(todayIso);
                              setReleaseConfirmChecked(false);
                            }}
                          />
                        ) : null}
                        {canMarkRetention ? (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.warranty.markStatusBtn')}
                            disabled={warrantiesWriteBlocked}
                            onPress={() => {
                              setMarkRetentionWarrantyId(markOpen ? null : w.id);
                              setMarkRetentionTarget(
                                w.retentionStatus === 'released' ? 'held' : 'released',
                              );
                              setMarkRetentionNote('');
                              setMarkRetentionConfirmChecked(false);
                            }}
                          />
                        ) : null}
                      </View>

                      {releaseOpen ? (
                        <View style={{ gap: 8, paddingTop: 6 }}>
                          {retCurrency !== 'VND' ? (
                            <>
                              <Text
                                style={[styles.meta, { color: palette.text, fontWeight: '600' }]}
                              >
                                {t('teamwork.snagsWarranty.warranty.releaseFxLabel')}
                              </Text>
                              <TextInput
                                accessibilityLabel={t(
                                  'teamwork.snagsWarranty.warranty.releaseFxLabel',
                                )}
                                value={releaseFxRate}
                                onChangeText={setReleaseFxRate}
                                keyboardType="decimal-pad"
                                placeholder="25400"
                                placeholderTextColor={palette.muted}
                                style={[
                                  styles.input,
                                  { color: palette.text, borderColor: palette.border },
                                ]}
                              />
                            </>
                          ) : null}

                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('teamwork.snagsWarranty.warranty.releaseDateLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t(
                              'teamwork.snagsWarranty.warranty.releaseDateLabel',
                            )}
                            value={releaseVoucherDate}
                            onChangeText={setReleaseVoucherDate}
                            placeholder="YYYY-MM-DD"
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />

                          <CheckboxRow
                            label={t('teamwork.snagsWarranty.warranty.releaseConfirmCheck')}
                            checked={releaseConfirmChecked}
                            onToggle={() => setReleaseConfirmChecked((v) => !v)}
                          />

                          <PrimaryButton
                            label={t('teamwork.snagsWarranty.warranty.releaseSubmitBtn')}
                            busy={busyKeys.has(`release-retention:${w.id}`)}
                            disabled={warrantiesWriteBlocked || !releaseConfirmChecked}
                            onPress={() => void handleRequestRetentionRelease(w)}
                          />
                        </View>
                      ) : null}

                      {markOpen ? (
                        <View style={{ gap: 8, paddingTop: 6 }}>
                          <View style={styles.actionsRow}>
                            {allowedMarkTargets.map((target) => (
                              <ChoiceChip
                                key={target}
                                label={t(retentionStatusLabelKey(target))}
                                selected={markRetentionTarget === target}
                                onPress={() => setMarkRetentionTarget(target)}
                              />
                            ))}
                          </View>

                          <TextInput
                            accessibilityLabel={t(
                              'teamwork.snagsWarranty.snag.transitionNoteLabel',
                            )}
                            value={markRetentionNote}
                            onChangeText={setMarkRetentionNote}
                            maxLength={MAX_WARRANTY_NOTE_LEN}
                            placeholder={t('teamwork.snagsWarranty.snag.transitionNotePlaceholder')}
                            placeholderTextColor={palette.muted}
                            style={[
                              styles.input,
                              { color: palette.text, borderColor: palette.border },
                            ]}
                          />

                          <CheckboxRow
                            label={t('teamwork.snagsWarranty.warranty.markStatusConfirmCheck')}
                            checked={markRetentionConfirmChecked}
                            onToggle={() => setMarkRetentionConfirmChecked((v) => !v)}
                          />

                          <PrimaryButton
                            label={t('teamwork.snagsWarranty.warranty.markStatusSubmitBtn')}
                            busy={busyKeys.has(`mark-retention:${w.id}`)}
                            disabled={warrantiesWriteBlocked || !markRetentionConfirmChecked}
                            onPress={() => void handleMarkRetentionStatus(w)}
                          />
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.snagsWarranty.warranty.shareCardBtn')}
                      onPress={() => void handleShareWarrantySummary(w)}
                    />
                    {canManage && w.maintenanceCadence !== 'none' ? (
                      <SecondaryButton
                        label={t('teamwork.snagsWarranty.warranty.spawnMaintenanceBtn')}
                        busy={busyKeys.has(`spawn-maint:${w.id}`)}
                        disabled={warrantiesWriteBlocked}
                        onPress={() => void handleSpawnMaintenanceTask(w)}
                      />
                    ) : null}
                  </View>
                </View>
              );
            })
          )}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>
              {t('teamwork.snagsWarranty.advisor.heading', { gm: gmName })}
            </SectionHeading>
            <Body tone="muted">{t('teamwork.snagsWarranty.advisor.subtitle')}</Body>

            {snags.length === 0 ? (
              <Body tone="muted">{t('teamwork.snagsWarranty.advisor.noSnagsHint')}</Body>
            ) : (
              <>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('teamwork.snagsWarranty.advisor.pickSnagLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {advisorSnagChips.map((s) => (
                    <ChoiceChip
                      key={s.id}
                      label={`${s.code}: ${s.title.slice(0, 22)}`}
                      selected={advisorSnagId === s.id}
                      onPress={() => handleSelectAdvisorSnag(s.id)}
                    />
                  ))}
                </View>

                <PrimaryButton
                  label={
                    advisorResult
                      ? t('teamwork.snagsWarranty.advisor.refreshBtn', { gm: gmName })
                      : t('teamwork.snagsWarranty.advisor.triggerBtn', { gm: gmName })
                  }
                  busy={
                    advisorLoading ||
                    Boolean(advisorSnagId && busyKeys.has(`advise:${advisorSnagId}`))
                  }
                  disabled={
                    isEffectiveOffline ||
                    !advisorSnagId ||
                    advisorLoading ||
                    busyKeys.has(`advise:${advisorSnagId}`)
                  }
                  onPress={() => void handleTriggerAdvisor()}
                />

                {advisorLoading ? (
                  <Body tone="muted">
                    {t('teamwork.snagsWarranty.advisor.loading', { gm: gmName })}
                  </Body>
                ) : !advisorResult && !advisorError ? (
                  <Body tone="muted">
                    {t('teamwork.snagsWarranty.advisor.idleHint', { gm: gmName })}
                  </Body>
                ) : null}
              </>
            )}

            {advisorError ? (
              <Banner tone="danger">
                <Body tone="danger">{advisorError}</Body>
              </Banner>
            ) : null}
          </View>

          {advisorResult ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    advisorResult.mode === 'ai'
                      ? t('teamwork.snagsWarranty.advisor.badgeAi', { gm: gmName })
                      : t('teamwork.snagsWarranty.advisor.badgeDeterministic')
                  }
                  tone={advisorResult.mode === 'ai' ? 'info' : 'warn'}
                />
                {advisorResult.verifiedFlagCodes.map((flag) => (
                  <Badge key={flag} label={t(advisorFlagLabelKey(flag))} tone="info" />
                ))}
              </View>

              <Banner tone="warn">
                <Body tone="warning">
                  {t('teamwork.snagsWarranty.advisor.taintedNotice', { gm: gmName })}
                </Body>
              </Banner>

              {advisorResult.notice ? <Body tone="muted">{advisorResult.notice}</Body> : null}

              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.snagsWarranty.advisor.verdictHeading')}
              </Text>
              <Badge
                label={
                  advisorResult.coverageVerdict === 'in_warranty'
                    ? t('teamwork.snagsWarranty.advisor.verdict.in_warranty')
                    : advisorResult.coverageVerdict === 'out_of_warranty'
                      ? t('teamwork.snagsWarranty.advisor.verdict.out_of_warranty')
                      : t('teamwork.snagsWarranty.advisor.verdict.needs_inspection')
                }
                tone={
                  advisorResult.coverageVerdict === 'in_warranty'
                    ? 'success'
                    : advisorResult.coverageVerdict === 'out_of_warranty'
                      ? 'danger'
                      : 'warn'
                }
              />
              <Body>{advisorResult.coverageRationale}</Body>

              {advisorResult.highlights.map((hl, idx) => (
                <Text key={idx} style={[styles.meta, { color: palette.muted }]}>
                  {`- ${hl}`}
                </Text>
              ))}

              {advisorMappedVerdict === null ? (
                <Body tone="muted">{t('teamwork.snagsWarranty.advisor.needsInspectionNote')}</Body>
              ) : confirmApplyVerdict ? (
                <Banner tone="info">
                  <Body>
                    {t('teamwork.snagsWarranty.advisor.applyVerdictConfirm', {
                      verdict: t(snagVerdictLabelKey(advisorMappedVerdict)),
                    })}
                  </Body>
                  {advisorResult.matchedWarrantyId &&
                  advisorResult.matchedWarrantyCode &&
                  advisorResult.verifiedFlagCodes.includes('WITHIN_WARRANTY_WINDOW') ? (
                    <CheckboxRow
                      label={t('teamwork.snagsWarranty.advisor.alsoLinkWarranty', {
                        code: advisorResult.matchedWarrantyCode,
                      })}
                      checked={applyAlsoLinkWarranty}
                      onToggle={() => setApplyAlsoLinkWarranty((v) => !v)}
                    />
                  ) : null}
                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={t('teamwork.snagsWarranty.advisor.confirmActionBtn')}
                      busy={busyKeys.has(`apply-verdict:${advisorResult.snagId}`)}
                      disabled={isEffectiveOffline}
                      onPress={() => void handleApplyAdvisorVerdict()}
                    />
                    <SecondaryButton
                      label={t('teamwork.snagsWarranty.advisor.cancelActionBtn')}
                      onPress={() => setConfirmApplyVerdict(false)}
                    />
                  </View>
                </Banner>
              ) : (
                <SecondaryButton
                  label={t('teamwork.snagsWarranty.advisor.applyVerdictBtn')}
                  disabled={isEffectiveOffline || !canManage}
                  onPress={() => setConfirmApplyVerdict(true)}
                />
              )}

              {advisorResult.dispatchRecommendations.length > 0 ? (
                <View style={{ gap: 8, paddingTop: 6 }}>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('teamwork.snagsWarranty.advisor.dispatchHeading')}
                  </Text>
                  {advisorResult.dispatchRecommendations.map((rec) => {
                    const isConfirming = confirmAssignRecId === rec.targetId;
                    return (
                      <View
                        key={`${rec.kind}:${rec.targetId}`}
                        style={[
                          styles.card,
                          { backgroundColor: palette.background, borderColor: palette.border },
                        ]}
                      >
                        <View style={styles.actionsRow}>
                          <Badge
                            label={
                              rec.kind === 'member'
                                ? t('teamwork.snagsWarranty.advisor.dispatchKindMember')
                                : t('teamwork.snagsWarranty.advisor.dispatchKindSubcontractor')
                            }
                            tone="info"
                          />
                        </View>
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                          {rec.label}
                        </Text>
                        <Body tone="muted">{rec.rationale}</Body>
                        {rec.kind === 'member' ? (
                          isConfirming ? (
                            <Banner tone="info">
                              <Body>
                                {t('teamwork.snagsWarranty.advisor.assignMemberConfirm', {
                                  name: rec.label,
                                })}
                              </Body>
                              <View style={styles.actionsRow}>
                                <PrimaryButton
                                  label={t('teamwork.snagsWarranty.advisor.confirmActionBtn')}
                                  busy={busyKeys.has(
                                    `assign-member:${advisorResult.snagId}:${rec.targetId}`,
                                  )}
                                  disabled={isEffectiveOffline}
                                  onPress={() => void handleAssignRecommendedMember(rec)}
                                />
                                <SecondaryButton
                                  label={t('teamwork.snagsWarranty.advisor.cancelActionBtn')}
                                  onPress={() => setConfirmAssignRecId(null)}
                                />
                              </View>
                            </Banner>
                          ) : (
                            <SecondaryButton
                              label={t('teamwork.snagsWarranty.advisor.assignMemberBtn')}
                              disabled={isEffectiveOffline || !canManage}
                              onPress={() => setConfirmAssignRecId(rec.targetId)}
                            />
                          )
                        ) : (
                          <SecondaryButton
                            label={t('teamwork.snagsWarranty.advisor.prefillWoBtn')}
                            disabled={isEffectiveOffline || !canManage}
                            onPress={() => handlePrefillSubcontractorWo(rec)}
                          />
                        )}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {advisorResult.outOfWarrantyQuoteLines.length > 0 ? (
                <View style={{ gap: 8, paddingTop: 6 }}>
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('teamwork.snagsWarranty.advisor.quoteHeading')}
                  </Text>
                  {advisorResult.outOfWarrantyQuoteLines.map((line, idx) => (
                    <View
                      key={idx}
                      style={[
                        styles.card,
                        { backgroundColor: palette.background, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                        {line.description}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {`${line.quantity} ${line.unit} x ${formatMoney(line.estimatedUnitPrice, advisorResult.currency, locale)} = ${formatMoney(line.estimatedTotal, advisorResult.currency, locale)}`}
                      </Text>
                    </View>
                  ))}
                  {advisorQuoteTotal ? (
                    <Text style={[styles.amount, { color: palette.text }]}>
                      {t('teamwork.snagsWarranty.advisor.quoteTotalLabel', {
                        amount: formatMoney(advisorQuoteTotal, advisorResult.currency, locale),
                      })}
                    </Text>
                  ) : null}

                  {coFormOpen ? (
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.background, borderColor: palette.border },
                      ]}
                    >
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('teamwork.snagsWarranty.advisor.coAmountLabel', {
                          currency: advisorResult.currency,
                        })}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('teamwork.snagsWarranty.advisor.coAmountLabel', {
                          currency: advisorResult.currency,
                        })}
                        value={coBillableAmount}
                        onChangeText={setCoBillableAmount}
                        keyboardType="decimal-pad"
                        style={[
                          styles.input,
                          { color: palette.text, borderColor: palette.border },
                        ]}
                      />
                      <CheckboxRow
                        label={t('teamwork.snagsWarranty.advisor.coConfirmCheck')}
                        checked={coConfirmChecked}
                        onToggle={() => setCoConfirmChecked((v) => !v)}
                      />
                      <View style={styles.actionsRow}>
                        <PrimaryButton
                          label={t('teamwork.snagsWarranty.advisor.coSubmitBtn')}
                          busy={busyKeys.has(`oow-co:${advisorResult.snagId}`)}
                          disabled={isEffectiveOffline || !coConfirmChecked}
                          onPress={() => void handleCreateOutOfWarrantyChangeOrder()}
                        />
                        <SecondaryButton
                          label={t('teamwork.snagsWarranty.advisor.cancelActionBtn')}
                          onPress={() => {
                            setCoFormOpen(false);
                            setCoConfirmChecked(false);
                          }}
                        />
                      </View>
                    </View>
                  ) : (
                    <SecondaryButton
                      label={t('teamwork.snagsWarranty.advisor.coCreateBtn')}
                      disabled={isEffectiveOffline || !canManage}
                      onPress={() => {
                        setCoFormOpen(true);
                        setCoConfirmChecked(false);
                      }}
                    />
                  )}
                </View>
              ) : null}

              <View style={{ gap: 6, paddingTop: 6 }}>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('teamwork.snagsWarranty.advisor.replyHeading')}
                </Text>
                <Body tone="muted">{t('teamwork.snagsWarranty.advisor.replyNotice')}</Body>
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border },
                  ]}
                >
                  <Body>{advisorResult.clientReplyDraft}</Body>
                </View>
                <SecondaryButton
                  label={t('teamwork.snagsWarranty.advisor.copyReplyBtn')}
                  onPress={promptCopyAdvisorReply}
                />
              </View>
            </View>
          ) : null}
        </View>
      )}
    </ScrollView>
  );
}
