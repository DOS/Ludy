// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Punch List, Site Verification Photos, Persistent Offline Field Snag & Photo
// Queue, Client Handover Sign-Off, and Click-Only Metered @{gm} Handover Readiness Advisor
// Sheet (Wave 43A Slice 1, issue #12882).
// Enforces project/filter request fencing, optimistic concurrency (expectedUpdatedAt) with
// explicit "Reload latest", zero post-delete detail refetch, authenticated photo upload &
// preview (zero URL tokens), persistent encrypted offline queue with stable client idempotency
// keys, RBAC parity (viewer/member/manager/archived), and click-only @{gm} advisor.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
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
import type { CryptoPort } from '../../auth/pkce.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import {
  deviceReceiptBlobPort,
  deviceReceiptMedia,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import type { SharePort } from '../../platform/share.ts';
import { t, teamworkPunchHandoverQueue } from '../../runtime.ts';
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
  type Locale,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { ScopedFieldOpsIdempotencyStore } from './field-ops-model.ts';
import { computeBytesSha256Hex } from './photo-queue.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { formatBytesShort } from './proofs-model.ts';
import { PunchHandoverAdvisorCard } from './PunchHandoverAdvisorCard.tsx';
import {
  HANDOVER_CLIENT_CONTACT_MAX,
  HANDOVER_CLIENT_NAME_MAX,
  HANDOVER_NUMBER_MAX,
  HANDOVER_SCOPE_SUMMARY_MAX,
  HANDOVER_SIGNED_BY_MAX,
  HANDOVER_STATUS_FILTERS,
  HANDOVER_TITLE_MAX,
  MAX_OFFLINE_PHOTOS_PER_DRAFT,
  MAX_OFFLINE_PUNCH_ITEMS,
  MAX_OFFLINE_PUNCH_PHOTOS,
  MAX_PUNCH_PHOTO_PREVIEW_CACHE,
  PUNCH_ITEM_CODE_MAX,
  PUNCH_ITEM_DESCRIPTION_MAX,
  PUNCH_ITEM_LIST_LIMIT_MAX,
  PUNCH_ITEM_LIST_STEP,
  PUNCH_ITEM_LOCATION_MAX,
  PUNCH_ITEM_RESOLUTION_NOTE_MAX,
  PUNCH_ITEM_SEARCH_MAX,
  PUNCH_ITEM_SEVERITIES,
  PUNCH_ITEM_SEVERITY_FILTERS,
  PUNCH_ITEM_STATUS_FILTERS,
  PUNCH_ITEM_TITLE_MAX,
  PUNCH_PHOTOS_MAX_PER_ITEM,
  PUNCH_PHOTO_CAPTION_MAX,
  PUNCH_PHOTO_KINDS,
  allowedPunchTransitionsForRole,
  applyMutatedHandoverToList,
  applyMutatedPunchItemToList,
  canDeleteHandover,
  canDeletePunchItem,
  canDeletePunchPhoto,
  canDowngradeCriticalSeverity,
  canEditHandover,
  canEditPunchItem,
  canLoadMorePunchItems,
  canManagePunchHandover,
  canMarkHandoverReady,
  canMutatePunchItems,
  canSignHandover,
  canUploadPunchPhoto,
  canUsePunchHandoverAdvisor,
  canVoidHandover,
  countTotalPunchPhotos,
  createProjectHandoverOnServer,
  createProjectPunchItemOnServer,
  createPunchHandoverActionLock,
  createPunchHandoverRequestFence,
  deleteProjectHandoverOnServer,
  deleteProjectPunchItemOnServer,
  deleteProjectPunchPhotoOnServer,
  evictPunchPhotoPreviewsOverBudget,
  fetchProjectPunchPhotoPreviewOnServer,
  flushPunchHandoverQueue,
  getProjectHandoverOnServer,
  getProjectPunchItemOnServer,
  handoverStatusLabelKey,
  handoverStatusTone,
  isHandoverSignedImmutable,
  isPunchItemLocked,
  isPunchQueueIdempotencyExpired,
  isQueuedPunchDraftAutoRetryEligible,
  isQueuedPunchPhotoAutoRetryEligible,
  listProjectHandoversOnServer,
  listProjectPunchItemsOnServer,
  loadPunchPickersOnServer,
  markProjectHandoverReadyOnServer,
  punchPhotoKindLabelKey,
  punchPhotoKindTone,
  punchSeverityLabelKey,
  punchSeverityTone,
  punchStatusLabelKey,
  punchStatusTone,
  removeDeletedHandoverFromList,
  removeDeletedPunchItemFromList,
  requiresOpenCriticalAck,
  sharedPunchHandoverIdempotencyStore,
  shouldRetainPunchIdempotencyKeyAfterError,
  signProjectHandoverOnServer,
  transitionProjectPunchItemOnServer,
  updateProjectHandoverOnServer,
  updateProjectPunchItemOnServer,
  validateHandoverFormInput,
  validatePunchItemFormInput,
  validatePunchPhotoAsset,
  voidProjectHandoverOnServer,
  type HandoverDetailApiResult,
  type HandoverStatusFilter,
  type HandoverView,
  type PunchHandoverActionOutcome,
  type PunchHandoverClient,
  type PunchHandoverQueueScope,
  type PunchItemDetailApiResult,
  type PunchItemPhotoItem,
  type PunchItemPhotoKind,
  type PunchItemSeverity,
  type PunchItemSeverityFilter,
  type PunchItemStatus,
  type PunchItemStatusFilter,
  type PunchItemView,
  type PunchListSummary,
  type PunchMemberPickerOption,
  type PunchPhotoPreviewCacheEntry,
  type PunchPhotoValidationReason,
  type PunchSubcontractPickerOption,
  type PunchTaskPickerOption,
  type QueuedPunchItemDraft,
  type QueuedPunchPhotoUpload,
  type TeamworkPunchHandoverQueue,
} from './punch-handover-model.ts';

export interface ProjectPunchHandoverTarget {
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectPunchHandoverSheetProps {
  client: PunchHandoverClient;
  getAccessToken: () => Promise<string | null>;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  canWrite: boolean;
  locale: Locale;
  todayIso: string;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: CryptoPort;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  punchQueue?: TeamworkPunchHandoverQueue;
  mediaPort?: ReceiptMediaPort;
  blobPort?: ReceiptBlobPort;
  sharePort?: SharePort;
  fetchFn?: typeof fetch;
  isScopeStillActive?: () => boolean;
  onRetryConnection?: () => void;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

type SheetTab = 'punch' | 'handovers';

interface DraftPhotoPending {
  localId: string;
  kind: PunchItemPhotoKind;
  caption: string;
  asset: CapturedReceiptAsset;
  sha256: string | null;
}

function mapPhotoValidationError(reason: PunchPhotoValidationReason): string {
  switch (reason) {
    case 'empty':
      return t('teamwork.punchHandover.photos.errorEmpty');
    case 'too_large':
      return t('teamwork.punchHandover.photos.errorTooLarge');
    case 'unsupported_type':
      return t('teamwork.punchHandover.photos.errorUnsupported');
    default:
      return t('teamwork.punchHandover.photos.errorInvalidSource');
  }
}

export function ProjectPunchHandoverSheet(props: ProjectPunchHandoverSheetProps) {
  const {
    client,
    getAccessToken,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    projectStatus,
    canManage,
    canWrite,
    locale,
    todayIso,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    idempotencyStore = sharedPunchHandoverIdempotencyStore,
    punchQueue = teamworkPunchHandoverQueue,
    mediaPort = deviceReceiptMedia,
    blobPort = deviceReceiptBlobPort,
    sharePort,
    fetchFn,
    isScopeStillActive,
    onRetryConnection,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const fieldLabelStyle = useMemo(
    () => [styles.meta, { color: palette.text, fontWeight: '600' as const }],
    [palette.text],
  );
  const scopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}`;
  const idemScopeKey = `${scopeKey}|${projectId}`;
  const queueScope: PunchHandoverQueueScope | null = useMemo(() => {
    if (!serverUrl || !orgId || !userId) return null;
    return { serverUrl, orgId, orgSlug, userId };
  }, [serverUrl, orgId, orgSlug, userId]);

  const isArchived = projectStatus === 'archived';
  const effectiveCanManage = canManage;
  const effectiveCanWrite = canWrite || canManage;
  const isViewer = !effectiveCanWrite && !effectiveCanManage;
  const canMutatePunch = canMutatePunchItems(effectiveCanWrite, projectStatus);
  const canManageActive = canManagePunchHandover(effectiveCanManage, projectStatus);
  const canUseAdvisor = canUsePunchHandoverAdvisor(effectiveCanWrite, effectiveCanManage);

  // Active tab & list state
  const [activeTab, setActiveTab] = useState<SheetTab>('punch');
  const [statusFilter, setStatusFilter] = useState<PunchItemStatusFilter>('all');
  const [severityFilter, setSeverityFilter] = useState<PunchItemSeverityFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [punchLimit, setPunchLimit] = useState<number>(PUNCH_ITEM_LIST_STEP);

  const [punchItems, setPunchItems] = useState<PunchItemView[]>([]);
  const punchItemsRef = useRef<PunchItemView[]>([]);
  punchItemsRef.current = punchItems;
  const [summary, setSummary] = useState<PunchListSummary | null>(null);
  const [selectedPunchId, setSelectedPunchId] = useState<string | null>(null);
  const [selectedPunchDetail, setSelectedPunchDetail] = useState<PunchItemDetailApiResult | null>(
    null,
  );
  const [photoKindFilter, setPhotoKindFilter] = useState<'all' | PunchItemPhotoKind>('all');

  const [handoverStatusFilter, setHandoverStatusFilter] = useState<HandoverStatusFilter>('all');
  const [handovers, setHandovers] = useState<HandoverView[]>([]);
  const [selectedHandoverId, setSelectedHandoverId] = useState<string | null>(null);
  const [selectedHandoverDetail, setSelectedHandoverDetail] =
    useState<HandoverDetailApiResult | null>(null);

  // Loading & error state
  const [loadingList, setLoadingList] = useState<boolean>(!isOfflineOrReadOnly);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [loadingHandovers, setLoadingHandovers] = useState<boolean>(false);
  const [loadingHandoverDetail, setLoadingHandoverDetail] = useState<boolean>(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [handoversError, setHandoversError] = useState<string | null>(null);
  const [handoverDetailError, setHandoverDetailError] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Offline field queue state
  const [queuedDrafts, setQueuedDrafts] = useState<QueuedPunchItemDraft[]>([]);
  const [queuedPhotos, setQueuedPhotos] = useState<QueuedPunchPhotoUpload[]>([]);
  const [syncingQueue, setSyncingQueue] = useState<boolean>(false);
  const [queueAutoPaused, setQueueAutoPaused] = useState<boolean>(false);
  const queueCooldownUntilRef = useRef<number>(0);

  // Picker options
  const [members, setMembers] = useState<PunchMemberPickerOption[]>([]);
  const [subcontracts, setSubcontracts] = useState<PunchSubcontractPickerOption[]>([]);
  const [tasks, setTasks] = useState<PunchTaskPickerOption[]>([]);

  // Site photo upload & authenticated preview state
  const [uploadPhotoKind, setUploadPhotoKind] = useState<PunchItemPhotoKind>('before');
  const [uploadPhotoCaption, setUploadPhotoCaption] = useState('');
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [photoPreviews, setPhotoPreviews] = useState<Record<string, PunchPhotoPreviewCacheEntry>>(
    {},
  );
  const photoPreviewsRef = useRef<Record<string, PunchPhotoPreviewCacheEntry>>({});
  photoPreviewsRef.current = photoPreviews;
  const [fullscreenPhoto, setFullscreenPhoto] = useState<PunchItemPhotoItem | null>(null);
  const fullscreenPhotoIdRef = useRef<string | null>(null);
  fullscreenPhotoIdRef.current = fullscreenPhoto?.id ?? null;
  const [requestedPreviewPhotoId, setRequestedPreviewPhotoId] = useState<string | null>(null);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);

  // Punch item create / edit / edit-queued modal state
  const [punchFormOpen, setPunchFormOpen] = useState(false);
  const [punchFormMode, setPunchFormMode] = useState<'create' | 'edit' | 'edit-queued'>('create');
  const [editingPunchId, setEditingPunchId] = useState<string | null>(null);
  const [editingQueuedDraftId, setEditingQueuedDraftId] = useState<string | null>(null);
  const [editPunchExpectedUpdatedAt, setEditPunchExpectedUpdatedAt] = useState('');
  const [editPunchOriginalSeverity, setEditPunchOriginalSeverity] =
    useState<PunchItemSeverity>('major');
  const [punchCode, setPunchCode] = useState('');
  const [punchTitle, setPunchTitle] = useState('');
  const [punchSeverity, setPunchSeverity] = useState<PunchItemSeverity>('major');
  const [punchLocation, setPunchLocation] = useState('');
  const [punchDueDate, setPunchDueDate] = useState('');
  const [punchAssigneeId, setPunchAssigneeId] = useState<string | null>(null);
  const [punchSubcontractId, setPunchSubcontractId] = useState<string | null>(null);
  const [punchTaskId, setPunchTaskId] = useState<string | null>(null);
  const [punchDescription, setPunchDescription] = useState('');
  const [punchResolutionNote, setPunchResolutionNote] = useState('');
  const [draftPhotos, setDraftPhotos] = useState<DraftPhotoPending[]>([]);
  const [draftPhotoKind, setDraftPhotoKind] = useState<PunchItemPhotoKind>('before');
  const [draftPhotoCaption, setDraftPhotoCaption] = useState('');
  const [punchFormError, setPunchFormError] = useState<string | null>(null);
  const [punchFormStale, setPunchFormStale] = useState(false);

  // Punch transition modal state
  const [transitionOpen, setTransitionOpen] = useState(false);
  const [transitionTargetStatus, setTransitionTargetStatus] =
    useState<PunchItemStatus>('in_progress');
  const [transitionExpectedUpdatedAt, setTransitionExpectedUpdatedAt] = useState('');
  const [transitionNote, setTransitionNote] = useState('');
  const [transitionError, setTransitionError] = useState<string | null>(null);
  const [transitionStale, setTransitionStale] = useState(false);

  // Handover create / edit modal state
  const [handoverFormOpen, setHandoverFormOpen] = useState(false);
  const [handoverFormMode, setHandoverFormMode] = useState<'create' | 'edit'>('create');
  const [editingHandoverId, setEditingHandoverId] = useState<string | null>(null);
  const [editHandoverExpectedUpdatedAt, setEditHandoverExpectedUpdatedAt] = useState('');
  const [handoverNumber, setHandoverNumber] = useState('');
  const [handoverTitle, setHandoverTitle] = useState('');
  const [handoverDate, setHandoverDate] = useState(todayIso);
  const [handoverClientName, setHandoverClientName] = useState('');
  const [handoverClientContact, setHandoverClientContact] = useState('');
  const [handoverScopeSummary, setHandoverScopeSummary] = useState('');
  const [handoverPortalVisible, setHandoverPortalVisible] = useState(false);
  const [handoverFormError, setHandoverFormError] = useState<string | null>(null);
  const [handoverFormStale, setHandoverFormStale] = useState(false);

  // Mark Ready & Sign Handover modals (with open-critical acknowledgment)
  const [markReadyOpen, setMarkReadyOpen] = useState(false);
  const [markReadyAckCritical, setMarkReadyAckCritical] = useState(false);
  const [markReadyError, setMarkReadyError] = useState<string | null>(null);
  const [markReadyStale, setMarkReadyStale] = useState(false);

  const [signOpen, setSignOpen] = useState(false);
  const [signClientName, setSignClientName] = useState('');
  const [signAckCritical, setSignAckCritical] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);
  const [signStale, setSignStale] = useState(false);

  // Refs & request fences
  const mountedRef = useRef(true);
  const listFenceRef = useRef(createPunchHandoverRequestFence());
  const detailFenceRef = useRef(createPunchHandoverRequestFence());
  const handoversFenceRef = useRef(createPunchHandoverRequestFence());
  const handoverDetailFenceRef = useRef(createPunchHandoverRequestFence());
  const pickerFenceRef = useRef(createPunchHandoverRequestFence());
  const actionLockRef = useRef(createPunchHandoverActionLock());
  const prevOfflineRef = useRef<boolean>(isOfflineOrReadOnly);
  const draftPhotoSeqRef = useRef(1);

  const getAccessTokenRef = useRef(getAccessToken);
  getAccessTokenRef.current = getAccessToken;
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const fetchFnRef = useRef(fetchFn);
  fetchFnRef.current = fetchFn;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;

  const canStillApply = useCallback(
    () => mountedRef.current && (isScopeStillActiveRef.current?.() ?? true),
    [],
  );

  const syncBusyKeys = useCallback(() => {
    if (!mountedRef.current) return;
    setBusyKeys(actionLockRef.current.lockedKeys());
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const lf = listFenceRef.current;
    const df = detailFenceRef.current;
    const hf = handoversFenceRef.current;
    const hdf = handoverDetailFenceRef.current;
    const pf = pickerFenceRef.current;
    return () => {
      mountedRef.current = false;
      lf.invalidate();
      df.invalidate();
      hf.invalidate();
      hdf.invalidate();
      pf.invalidate();
    };
  }, []);

  // Release any edit lease if unmounted while editing a queued draft
  useEffect(() => {
    const leasedId = editingQueuedDraftId;
    return () => {
      if (leasedId) {
        punchQueue.endEdit(leasedId);
      }
    };
  }, [editingQueuedDraftId, punchQueue]);

  // Debounce search query
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Reset all project-scoped state when projectId or scopeKey changes (request fencing)
  useEffect(() => {
    listFenceRef.current.invalidate();
    detailFenceRef.current.invalidate();
    handoversFenceRef.current.invalidate();
    handoverDetailFenceRef.current.invalidate();
    pickerFenceRef.current.invalidate();
    setActiveTab('punch');
    setStatusFilter('all');
    setSeverityFilter('all');
    setSearchInput('');
    setDebouncedSearch('');
    setPunchLimit(PUNCH_ITEM_LIST_STEP);
    setPunchItems([]);
    setSummary(null);
    setSelectedPunchId(null);
    setSelectedPunchDetail(null);
    setPhotoKindFilter('all');
    setHandoverStatusFilter('all');
    setHandovers([]);
    setSelectedHandoverId(null);
    setSelectedHandoverDetail(null);
    setLoadingList(false);
    setRefreshing(false);
    setLoadingMore(false);
    setLoadingDetail(false);
    setLoadingHandovers(false);
    setLoadingHandoverDetail(false);
    setListError(null);
    setDetailError(null);
    setHandoversError(null);
    setHandoverDetailError(null);
    setNeedsMfa(false);
    setQueueAutoPaused(false);
    queueCooldownUntilRef.current = 0;
    setFeedback(null);
    setMembers([]);
    setSubcontracts([]);
    setTasks([]);
    setPhotoPreviews({});
    photoPreviewsRef.current = {};
    setFullscreenPhoto(null);
    setPunchFormOpen(false);
    setTransitionOpen(false);
    setHandoverFormOpen(false);
    setMarkReadyOpen(false);
    setSignOpen(false);
  }, [projectId, scopeKey]);

  const mapErrorText = useCallback(
    (
      outcome: Extract<PunchHandoverActionOutcome<unknown>, { ok: false }>,
      entity: 'punch' | 'handover',
    ): string => {
      if (outcome.kind === 'mfa') return t('stepUp.kernel');
      if (outcome.kind === 'offline') {
        return t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName });
      }
      if (outcome.kind === 'forbidden') return t('teamwork.punchHandover.error.restricted');
      if (outcome.kind === 'stale') {
        return entity === 'handover'
          ? t('teamwork.punchHandover.error.staleHandover')
          : t('teamwork.punchHandover.error.stalePunch');
      }
      if (outcome.kind === 'locked') {
        if (entity === 'handover') {
          return outcome.code === 'PROJECT_HANDOVER_SIGNED_IMMUTABLE'
            ? t('teamwork.punchHandover.error.handoverSignedImmutable')
            : t('teamwork.punchHandover.error.handoverLocked');
        }
        return t('teamwork.punchHandover.error.punchLocked');
      }
      if (outcome.kind === 'open-critical') {
        return t('teamwork.punchHandover.error.openCriticalRequired');
      }
      if (outcome.kind === 'duplicate-code') {
        return entity === 'handover'
          ? t('teamwork.punchHandover.error.handoverNumberExists')
          : t('teamwork.punchHandover.error.codeExists');
      }
      if (outcome.kind === 'photo-limit') {
        return t('teamwork.punchHandover.photos.limitReached', {
          max: String(PUNCH_PHOTOS_MAX_PER_ITEM),
        });
      }
      return outcome.message?.trim() || t('teamwork.punchHandover.error.generic');
    },
    [gmName],
  );

  // Load persisted offline queue items for this project
  const refreshQueueState = useCallback(async () => {
    if (!queueScope) {
      if (canStillApply()) {
        setQueuedDrafts([]);
        setQueuedPhotos([]);
      }
      return;
    }
    const projectQueue = await punchQueue.loadProject(queueScope, projectId);
    if (!canStillApply()) return;
    setQueuedDrafts(projectQueue.drafts);
    setQueuedPhotos(projectQueue.photos);
  }, [queueScope, punchQueue, projectId, canStillApply]);

  useEffect(() => {
    void refreshQueueState();
    const unsub = punchQueue.subscribe(() => {
      void refreshQueueState();
    });
    return unsub;
  }, [refreshQueueState, punchQueue, refreshToken]);

  // Load punch list & summary
  const loadPunchList = useCallback(
    async (opts?: { isRefresh?: boolean; limitOverride?: number }) => {
      if (isOfflineOrReadOnly) {
        if (canStillApply()) {
          setLoadingList(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
        return;
      }
      const effectiveLimit = opts?.limitOverride ?? punchLimit;
      const filterScope = `${scopeKey}|${statusFilter}|${severityFilter}|${debouncedSearch}|${effectiveLimit}`;
      const token = listFenceRef.current.next(filterScope, projectId);
      if (opts?.isRefresh) {
        setRefreshing(true);
      } else if (opts?.limitOverride && opts.limitOverride > punchLimit) {
        setLoadingMore(true);
      } else {
        setLoadingList(true);
      }
      setListError(null);

      try {
        const outcome = await listProjectPunchItemsOnServer({
          client,
          projectId,
          ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
          ...(severityFilter !== 'all' ? { severity: severityFilter } : {}),
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          limit: effectiveLimit,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !listFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setListError(mapErrorText(outcome, 'punch'));
          return;
        }
        setNeedsMfa(false);
        setPunchItems(outcome.value.items);
        setSummary(outcome.value.summary);
        setListError(null);
      } finally {
        if (canStillApply() && listFenceRef.current.isCurrent(token)) {
          setLoadingList(false);
          setRefreshing(false);
          setLoadingMore(false);
        }
      }
    },
    [
      client,
      projectId,
      scopeKey,
      statusFilter,
      severityFilter,
      debouncedSearch,
      punchLimit,
      isOfflineOrReadOnly,
      canStillApply,
      mapErrorText,
    ],
  );

  // Load punch detail
  const loadPunchDetail = useCallback(
    async (punchItemId: string) => {
      if (isOfflineOrReadOnly) {
        if (canStillApply()) {
          setLoadingDetail(false);
          setSelectedPunchDetail((prev) => {
            if (prev && prev.item.id === punchItemId) return prev;
            const cached = punchItemsRef.current.find((it) => it.id === punchItemId);
            if (!cached) return prev;
            return {
              item: cached,
              photos: [],
              canEdit: effectiveCanWrite,
              canManage: effectiveCanManage,
            };
          });
        }
        return;
      }
      const token = detailFenceRef.current.next(`${scopeKey}|${punchItemId}`, projectId);
      setLoadingDetail(true);
      setDetailError(null);

      try {
        const outcome = await getProjectPunchItemOnServer({
          client,
          projectId,
          punchItemId,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !detailFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setDetailError(mapErrorText(outcome, 'punch'));
          return;
        }
        setNeedsMfa(false);
        setSelectedPunchDetail(outcome.value);
        setPunchItems((prev) =>
          applyMutatedPunchItemToList(prev, outcome.value.item, {
            statusFilter,
            severityFilter,
          }),
        );
        setDetailError(null);
      } finally {
        if (canStillApply() && detailFenceRef.current.isCurrent(token)) {
          setLoadingDetail(false);
        }
      }
    },
    [
      client,
      projectId,
      scopeKey,
      statusFilter,
      severityFilter,
      isOfflineOrReadOnly,
      effectiveCanWrite,
      effectiveCanManage,
      canStillApply,
      mapErrorText,
    ],
  );

  // Load handovers list
  const loadHandovers = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      if (isOfflineOrReadOnly) {
        if (canStillApply()) {
          setLoadingHandovers(false);
          setRefreshing(false);
        }
        return;
      }
      const token = handoversFenceRef.current.next(
        `${scopeKey}|${handoverStatusFilter}`,
        projectId,
      );
      if (opts?.isRefresh) {
        setRefreshing(true);
      } else {
        setLoadingHandovers(true);
      }
      setHandoversError(null);

      try {
        const outcome = await listProjectHandoversOnServer({
          client,
          projectId,
          ...(handoverStatusFilter !== 'all' ? { status: handoverStatusFilter } : {}),
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !handoversFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setHandoversError(mapErrorText(outcome, 'handover'));
          return;
        }
        setNeedsMfa(false);
        setHandovers(outcome.value.items);
        setSummary(outcome.value.punchSummary);
        setHandoversError(null);
      } finally {
        if (canStillApply() && handoversFenceRef.current.isCurrent(token)) {
          setLoadingHandovers(false);
          setRefreshing(false);
        }
      }
    },
    [
      client,
      projectId,
      scopeKey,
      handoverStatusFilter,
      isOfflineOrReadOnly,
      canStillApply,
      mapErrorText,
    ],
  );

  // Load handover detail
  const loadHandoverDetail = useCallback(
    async (handoverId: string) => {
      if (isOfflineOrReadOnly) {
        if (canStillApply()) setLoadingHandoverDetail(false);
        return;
      }
      const token = handoverDetailFenceRef.current.next(`${scopeKey}|${handoverId}`, projectId);
      setLoadingHandoverDetail(true);
      setHandoverDetailError(null);

      try {
        const outcome = await getProjectHandoverOnServer({
          client,
          projectId,
          handoverId,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !handoverDetailFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setHandoverDetailError(mapErrorText(outcome, 'handover'));
          return;
        }
        setNeedsMfa(false);
        setSelectedHandoverDetail(outcome.value);
        setSummary(outcome.value.punchSummary);
        setHandovers((prev) =>
          applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
        );
        setHandoverDetailError(null);
      } finally {
        if (canStillApply() && handoverDetailFenceRef.current.isCurrent(token)) {
          setLoadingHandoverDetail(false);
        }
      }
    },
    [
      client,
      projectId,
      scopeKey,
      handoverStatusFilter,
      isOfflineOrReadOnly,
      canStillApply,
      mapErrorText,
    ],
  );

  // Resume auto-flush when parent triggers a refreshToken bump (e.g. after MFA step-up succeeds)
  useEffect(() => {
    if (refreshToken > 0) {
      setQueueAutoPaused(false);
      queueCooldownUntilRef.current = 0;
    }
  }, [refreshToken]);

  // Initial & filter-driven data loads
  useEffect(() => {
    void loadPunchList();
  }, [loadPunchList, refreshToken]);

  useEffect(() => {
    void loadHandovers();
  }, [loadHandovers, refreshToken]);

  useEffect(() => {
    if (!selectedPunchId) {
      setSelectedPunchDetail(null);
      setDetailError(null);
      return;
    }
    void loadPunchDetail(selectedPunchId);
  }, [selectedPunchId, loadPunchDetail]);

  useEffect(() => {
    if (!selectedHandoverId) {
      setSelectedHandoverDetail(null);
      setHandoverDetailError(null);
      return;
    }
    void loadHandoverDetail(selectedHandoverId);
  }, [selectedHandoverId, loadHandoverDetail]);

  // Load optional picker data (members, subcontracts, tasks) for forms
  useEffect(() => {
    if (isOfflineOrReadOnly || !canMutatePunch) return;
    const token = pickerFenceRef.current.next(scopeKey, projectId);
    void loadPunchPickersOnServer({
      client,
      projectId,
      canManage: effectiveCanManage,
    }).then((res) => {
      if (!canStillApply() || !pickerFenceRef.current.isCurrent(token)) return;
      setMembers(res.members);
      setSubcontracts(res.subcontracts);
      setTasks(res.tasks);
    });
  }, [client, projectId, scopeKey, isOfflineOrReadOnly, canMutatePunch, effectiveCanManage, canStillApply]);

  // Lazy authenticated preview download for currently filtered visible photos (strictly capped to MAX_PUNCH_PHOTO_PREVIEW_CACHE)
  const selectedPhotos = selectedPunchDetail?.photos ?? [];
  useEffect(() => {
    setRequestedPreviewPhotoId(null);
  }, [selectedPunchId, photoKindFilter, scopeKey]);

  useEffect(() => {
    if (isOfflineOrReadOnly || !selectedPunchId || selectedPhotos.length === 0) return;
    const controller = new AbortController();
    const filteredForPreview =
      photoKindFilter === 'all'
        ? selectedPhotos
        : selectedPhotos.filter((p) => p.kind === photoKindFilter);
    const prioritized: PunchItemPhotoItem[] = [];
    const seenIds = new Set<string>();
    const addCandidate = (photo: PunchItemPhotoItem | undefined) => {
      if (!photo || seenIds.has(photo.id) || prioritized.length >= MAX_PUNCH_PHOTO_PREVIEW_CACHE) {
        return;
      }
      seenIds.add(photo.id);
      prioritized.push(photo);
    };
    const fsId = fullscreenPhotoIdRef.current;
    if (fsId) {
      addCandidate(selectedPhotos.find((p) => p.id === fsId));
    }
    if (requestedPreviewPhotoId) {
      addCandidate(selectedPhotos.find((p) => p.id === requestedPreviewPhotoId));
    }
    for (const photo of filteredForPreview) {
      if (prioritized.length >= MAX_PUNCH_PHOTO_PREVIEW_CACHE) break;
      addCandidate(photo);
    }
    const visibleIds = new Set(prioritized.map((p) => p.id));

    const toFetch = prioritized.filter((photo) => {
      const entry = photoPreviewsRef.current[photo.id];
      return !entry;
    });
    if (toFetch.length === 0) return;

    const fetchedIds = new Set(toFetch.map((p) => p.id));
    const nowMs = Date.now();
    setPhotoPreviews((prev) => {
      const next: Record<string, PunchPhotoPreviewCacheEntry> = { ...prev };
      for (const p of toFetch) {
        next[p.id] = { status: 'loading', touchedAt: nowMs };
      }
      return evictPunchPhotoPreviewsOverBudget(next, visibleIds);
    });

    void (async () => {
      for (const photo of toFetch) {
        if (controller.signal.aborted || !canStillApply()) break;
        const res = await fetchProjectPunchPhotoPreviewOnServer(
          {
            serverUrl,
            orgSlug,
            photoId: photo.id,
            signal: controller.signal,
          },
          {
            fetchFn: fetchFnRef.current,
            getAccessToken: () => getAccessTokenRef.current(),
            onKernelError: (err) => onKernelErrorRef.current?.(err),
          },
        );
        if (controller.signal.aborted || !canStillApply()) break;
        const keepNow = new Set(visibleIds);
        const currentFsId = fullscreenPhotoIdRef.current;
        if (currentFsId && !keepNow.has(currentFsId)) {
          if (keepNow.size >= MAX_PUNCH_PHOTO_PREVIEW_CACHE) {
            const firstId = keepNow.values().next().value;
            if (firstId) keepNow.delete(firstId);
          }
          keepNow.add(currentFsId);
        }
        setPhotoPreviews((prev) => {
          const next: Record<string, PunchPhotoPreviewCacheEntry> = { ...prev };
          if (res.ok) {
            next[photo.id] = {
              status: 'loaded',
              dataUri: res.value.dataUri,
              mimeType: res.value.mimeType,
              touchedAt: Date.now(),
            };
          } else {
            next[photo.id] = {
              status: 'error',
              errorCode: res.code,
              touchedAt: Date.now(),
            };
          }
          return evictPunchPhotoPreviewsOverBudget(next, keepNow);
        });
      }
    })();

    return () => {
      controller.abort();
      // Synchronously clear aborted loading entries from both the ref and React state so a
      // re-triggered effect before the next render immediately restarts downloads cleanly.
      const nextRef: Record<string, PunchPhotoPreviewCacheEntry> = { ...photoPreviewsRef.current };
      let refChanged = false;
      for (const id of fetchedIds) {
        if (nextRef[id]?.status === 'loading') {
          delete nextRef[id];
          refChanged = true;
        }
      }
      if (refChanged) {
        photoPreviewsRef.current = nextRef;
      }
      setPhotoPreviews((prev) => {
        let changed = false;
        const next: Record<string, PunchPhotoPreviewCacheEntry> = { ...prev };
        for (const id of fetchedIds) {
          if (next[id]?.status === 'loading') {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
  }, [
    isOfflineOrReadOnly,
    selectedPunchId,
    selectedPhotos,
    photoKindFilter,
    requestedPreviewPhotoId,
    serverUrl,
    orgSlug,
    previewRetryNonce,
    canStillApply,
  ]);

  // Flush offline field queue (snag drafts + promoted photos + direct queued photos)
  const runFlushQueue = useCallback(
    async (opts: { forceRetry: boolean; showFeedback: boolean }) => {
      if (!queueScope || isOfflineOrReadOnly) {
        if (opts.showFeedback && canStillApply()) {
          setFeedback({ tone: 'warn', text: t('teamwork.punchHandover.queue.syncStillOffline') });
        }
        return;
      }
      const lockKey = `punch:queue-flush:${projectId}`;
      if (!actionLockRef.current.tryAcquire(lockKey)) return;
      syncBusyKeys();
      setSyncingQueue(true);
      if (opts.forceRetry) {
        setQueueAutoPaused(false);
        queueCooldownUntilRef.current = 0;
      }

      try {
        const res = await flushPunchHandoverQueue({
          queue: punchQueue,
          scope: queueScope,
          projectId,
          client,
          getAccessToken: () => getAccessTokenRef.current(),
          blobPort,
          crypto,
          fetchFn: fetchFnRef.current,
          forceRetry: opts.forceRetry,
          // Keep session/org guard independent of sheet mount so Back during a flush commits cleanly.
          isScopeStillActive: () => isScopeStillActiveRef.current?.() ?? true,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply()) return;
        setQueuedDrafts(res.state.drafts.filter((d) => d.projectId === projectId));
        setQueuedPhotos(res.state.photos.filter((p) => p.projectId === projectId));

        if (res.stoppedReason === 'mfa' || res.stoppedReason === 'auth') {
          setQueueAutoPaused(true);
          if (res.stoppedReason === 'mfa') setNeedsMfa(true);
        } else if (res.stoppedReason === 'storage_error') {
          queueCooldownUntilRef.current = Date.now() + 10_000;
        } else if (res.stoppedReason === 'done' || res.stoppedReason === 'empty') {
          setQueueAutoPaused(false);
          queueCooldownUntilRef.current = 0;
        }
        if (res.syncedCount > 0) {
          if (res.lastSummary) {
            setSummary(res.lastSummary);
          }
          void loadPunchList({ isRefresh: true });
          if (selectedPunchId) {
            void loadPunchDetail(selectedPunchId);
          }
        }
        if (opts.showFeedback) {
          if (res.stoppedReason === 'offline' && res.syncedCount === 0) {
            setFeedback({
              tone: 'warn',
              text: t('teamwork.punchHandover.queue.syncStillOffline'),
            });
          } else if (res.syncedCount > 0 && res.remainingCount === 0) {
            setFeedback({
              tone: 'info',
              text: t('teamwork.punchHandover.queue.syncDone', {
                synced: String(res.syncedCount),
              }),
            });
          } else if (res.syncedCount > 0 && res.remainingCount > 0) {
            setFeedback({
              tone: 'warn',
              text: t('teamwork.punchHandover.queue.syncPartial', {
                synced: String(res.syncedCount),
                remaining: String(res.remainingCount),
              }),
            });
          } else if (res.stoppedReason === 'mfa') {
            setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
          }
        }
      } finally {
        actionLockRef.current.release(lockKey);
        syncBusyKeys();
        if (canStillApply()) setSyncingQueue(false);
      }
    },
    [
      queueScope,
      isOfflineOrReadOnly,
      projectId,
      punchQueue,
      client,
      blobPort,
      crypto,
      canStillApply,
      syncBusyKeys,
      loadPunchList,
      loadPunchDetail,
      selectedPunchId,
    ],
  );

  // Auto-flush queue when transitioning from offline -> online
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if (wasOffline && !isOfflineOrReadOnly && queueScope) {
      setQueueAutoPaused(false);
      queueCooldownUntilRef.current = 0;
      const hasRetryable =
        queuedDrafts.some((d) => isQueuedPunchDraftAutoRetryEligible(d)) ||
        queuedPhotos.some((p) => isQueuedPunchPhotoAutoRetryEligible(p));
      if (hasRetryable || queuedDrafts.length > 0 || queuedPhotos.length > 0) {
        void runFlushQueue({ forceRetry: true, showFeedback: false });
      }
    }
  }, [isOfflineOrReadOnly, queueScope, queuedDrafts, queuedPhotos, runFlushQueue]);

  // Automatic backoff timer while sheet stays open so retryable drafts/photos flush on schedule
  useEffect(() => {
    if (isOfflineOrReadOnly || !queueScope || syncingQueue || queueAutoPaused || needsMfa) return;
    const nowMs = Date.now();
    let earliestDue: number | null = null;
    for (const d of queuedDrafts) {
      if (!isQueuedPunchDraftAutoRetryEligible(d, nowMs)) continue;
      if (punchQueue.isEditing(d.id)) continue;
      const due = d.nextRetryAt ?? nowMs;
      if (earliestDue === null || due < earliestDue) earliestDue = due;
    }
    for (const p of queuedPhotos) {
      if (!isQueuedPunchPhotoAutoRetryEligible(p)) continue;
      const due = p.nextRetryAt ?? nowMs;
      if (earliestDue === null || due < earliestDue) earliestDue = due;
    }
    if (earliestDue === null) return;
    const targetTime = Math.max(earliestDue, queueCooldownUntilRef.current);
    const delayMs = Math.max(250, targetTime - nowMs);
    const timer = setTimeout(() => {
      void runFlushQueue({ forceRetry: false, showFeedback: false });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    isOfflineOrReadOnly,
    queueScope,
    syncingQueue,
    queueAutoPaused,
    needsMfa,
    editingQueuedDraftId,
    queuedDrafts,
    queuedPhotos,
    punchQueue,
    runFlushQueue,
  ]);

  // -------------------------------------------------------------------------
  // Punch Item Form Handlers (Create online / offline, Edit online, Edit queued)
  // -------------------------------------------------------------------------

  const closePunchForm = () => {
    if (editingQueuedDraftId) {
      punchQueue.endEdit(editingQueuedDraftId);
    }
    setPunchFormOpen(false);
    setEditingPunchId(null);
    setEditingQueuedDraftId(null);
    setDraftPhotos([]);
    setPunchFormError(null);
    setPunchFormStale(false);
  };

  const openCreatePunchForm = () => {
    setPunchFormMode('create');
    setEditingPunchId(null);
    setEditingQueuedDraftId(null);
    setEditPunchExpectedUpdatedAt('');
    setEditPunchOriginalSeverity('major');
    setPunchCode('');
    setPunchTitle('');
    setPunchSeverity('major');
    setPunchLocation('');
    setPunchDueDate('');
    setPunchAssigneeId(null);
    setPunchSubcontractId(null);
    setPunchTaskId(null);
    setPunchDescription('');
    setPunchResolutionNote('');
    setDraftPhotos([]);
    setDraftPhotoKind('before');
    setDraftPhotoCaption('');
    setPunchFormError(null);
    setPunchFormStale(false);
    setPunchFormOpen(true);
  };

  const openEditPunchForm = (item: PunchItemView) => {
    setPunchFormMode('edit');
    setEditingPunchId(item.id);
    setEditingQueuedDraftId(null);
    setEditPunchExpectedUpdatedAt(item.updatedAt);
    setEditPunchOriginalSeverity(item.severity);
    setPunchCode(item.code);
    setPunchTitle(item.title);
    setPunchSeverity(item.severity);
    setPunchLocation(item.location);
    setPunchDueDate(item.dueDate ?? '');
    setPunchAssigneeId(item.assigneeMemberId);
    setPunchSubcontractId(item.subcontractId);
    setPunchTaskId(item.taskId);
    setPunchDescription(item.description);
    setPunchResolutionNote(item.resolutionNote);
    setDraftPhotos([]);
    setPunchFormError(null);
    setPunchFormStale(false);
    setPunchFormOpen(true);
  };

  const openEditQueuedDraftForm = (draft: QueuedPunchItemDraft) => {
    if (draft.syncStatus === 'syncing') {
      setFeedback({ tone: 'warn', text: t('teamwork.punchHandover.queue.draftAlreadySyncing') });
      return;
    }
    if (draft.outcomeUnknown) {
      setFeedback({ tone: 'warn', text: t('teamwork.punchHandover.queue.outcomeUnknownHint') });
      return;
    }
    punchQueue.beginEdit(draft.id);
    setPunchFormMode('edit-queued');
    setEditingPunchId(null);
    setEditingQueuedDraftId(draft.id);
    setEditPunchExpectedUpdatedAt('');
    setEditPunchOriginalSeverity(draft.severity);
    setPunchCode(draft.code);
    setPunchTitle(draft.title);
    setPunchSeverity(draft.severity);
    setPunchLocation(draft.location);
    setPunchDueDate(draft.dueDate ?? '');
    setPunchAssigneeId(draft.assigneeMemberId);
    setPunchSubcontractId(draft.subcontractId);
    setPunchTaskId(draft.taskId);
    setPunchDescription(draft.description);
    setPunchResolutionNote('');
    setDraftPhotos([]);
    setPunchFormError(null);
    setPunchFormStale(false);
    setPunchFormOpen(true);
  };

  const handlePickDraftPhoto = async (source: 'camera' | 'library') => {
    if (draftPhotos.length >= MAX_OFFLINE_PHOTOS_PER_DRAFT) {
      setPunchFormError(
        t('teamwork.punchHandover.photos.limitReached', {
          max: String(MAX_OFFLINE_PHOTOS_PER_DRAFT),
        }),
      );
      return;
    }
    setPunchFormError(null);
    const pick =
      source === 'camera' ? await mediaPort.capturePhoto() : await mediaPort.pickImage();
    if (!canStillApply()) return;
    if (pick.status === 'cancelled') return;
    if (pick.status === 'permission-denied') {
      setPunchFormError(t('teamwork.punchHandover.photos.permissionDenied'));
      return;
    }
    if (pick.status === 'unavailable') {
      setPunchFormError(t('teamwork.punchHandover.photos.mediaUnavailable'));
      return;
    }
    if (pick.status !== 'picked') {
      setPunchFormError(t('teamwork.punchHandover.photos.errorInvalidSource'));
      return;
    }
    const checked = validatePunchPhotoAsset(pick.asset);
    if (!checked.ok) {
      setPunchFormError(mapPhotoValidationError(checked.reason));
      return;
    }
    let sha256: string | null = null;
    if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
      sha256 = await computeBytesSha256Hex(crypto, checked.value.bytes);
    }
    const localId = `draft-photo-${draftPhotoSeqRef.current++}`;
    setDraftPhotos((prev) => [
      ...prev,
      {
        localId,
        kind: draftPhotoKind,
        caption: draftPhotoCaption.trim().slice(0, PUNCH_PHOTO_CAPTION_MAX),
        asset: pick.asset,
        sha256,
      },
    ]);
    setDraftPhotoCaption('');
  };

  const handleSubmitPunchForm = async () => {
    const validation = validatePunchItemFormInput({
      code: punchCode,
      title: punchTitle,
      dueDate: punchDueDate,
    });
    if (!validation.ok) {
      const msgKey =
        validation.reason === 'titleRequired'
          ? 'teamwork.punchHandover.error.titleRequired'
          : validation.reason === 'codeInvalid'
            ? 'teamwork.punchHandover.error.codeInvalid'
            : 'teamwork.punchHandover.error.dateInvalid';
      setPunchFormError(t(msgKey));
      return;
    }

    if (punchFormMode === 'edit-queued' && editingQueuedDraftId) {
      if (!queueScope) {
        setPunchFormError(t('teamwork.punchHandover.error.generic'));
        return;
      }
      const lockKey = `punch:edit-queued:${editingQueuedDraftId}`;
      if (!actionLockRef.current.tryAcquire(lockKey)) return;
      syncBusyKeys();
      try {
        const res = await punchQueue.updateDraft(
          queueScope,
          editingQueuedDraftId,
          {
            code: punchCode,
            title: punchTitle,
            description: punchDescription,
            location: punchLocation,
            severity: punchSeverity,
            dueDate: punchDueDate.trim() || null,
            assigneeMemberId: punchAssigneeId,
            subcontractId: punchSubcontractId,
            taskId: punchTaskId,
          },
          { crypto },
          { isScopeStillActive: () => canStillApply() },
        );
        if (!canStillApply()) return;
        if (!res.ok) {
          if (res.reason === 'in_flight' || res.reason === 'not_found') {
            setPunchFormError(t('teamwork.punchHandover.queue.draftAlreadySyncing'));
          } else if (res.reason === 'outcome_unknown') {
            setPunchFormError(t('teamwork.punchHandover.queue.outcomeUnknownHint'));
          } else if (res.reason === 'too_large') {
            setPunchFormError(t('teamwork.punchHandover.queue.tooLarge'));
          } else {
            setPunchFormError(t('teamwork.punchHandover.error.generic'));
          }
          return;
        }
        closePunchForm();
        setFeedback({ tone: 'info', text: t('teamwork.punchHandover.queue.draftUpdated') });
        void refreshQueueState();
      } finally {
        actionLockRef.current.release(lockKey);
        syncBusyKeys();
      }
      return;
    }

    if (punchFormMode === 'edit' && editingPunchId) {
      const lockKey = `punch:update:${editingPunchId}`;
      if (!actionLockRef.current.tryAcquire(lockKey)) return;
      syncBusyKeys();
      setPunchFormError(null);
      setPunchFormStale(false);
      const slotKey = `punch:update:${editingPunchId}:${editPunchExpectedUpdatedAt}`;
      const sig = `${punchCode}|${punchTitle}|${punchSeverity}|${punchLocation}|${punchDueDate}|${punchDescription}|${punchResolutionNote}|${punchAssigneeId ?? ''}|${punchSubcontractId ?? ''}|${punchTaskId ?? ''}`;
      const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

      try {
        const outcome = await updateProjectPunchItemOnServer({
          client,
          crypto,
          projectId,
          punchItemId: editingPunchId,
          expectedUpdatedAt: editPunchExpectedUpdatedAt,
          code: punchCode.trim() || undefined,
          title: punchTitle,
          description: punchDescription,
          location: punchLocation,
          severity: punchSeverity,
          assigneeMemberId: punchAssigneeId,
          subcontractId: punchSubcontractId,
          taskId: punchTaskId,
          dueDate: punchDueDate.trim() || null,
          resolutionNote: punchResolutionNote,
          idempotencyKey,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (
          outcome.ok ||
          !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
        ) {
          idempotencyStore.clear(idemScopeKey, slotKey);
        }
        if (!canStillApply()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          if (outcome.kind === 'stale') setPunchFormStale(true);
          setPunchFormError(mapErrorText(outcome, 'punch'));
          return;
        }
        setPunchItems((prev) =>
          applyMutatedPunchItemToList(prev, outcome.value.item, {
            statusFilter,
            severityFilter,
          }),
        );
        setSummary(outcome.value.summary);
        setSelectedPunchDetail((prev) =>
          prev && prev.item.id === outcome.value.item.id
            ? { ...prev, item: outcome.value.item }
            : prev,
        );
        closePunchForm();
        setFeedback({
          tone: 'info',
          text: t('teamwork.punchHandover.feedback.punchUpdated', {
            code: outcome.value.item.code,
          }),
        });
      } finally {
        actionLockRef.current.release(lockKey);
        syncBusyKeys();
      }
      return;
    }

    // Create punch item (offline queue directly when offline, or online with network fallback)
    const lockKey = 'punch:create';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setPunchFormError(null);

    const enqueueLocalDraft = async (opts: {
      idempotencyKey?: string;
      outcomeUnknown: boolean;
      toastKey: 'teamwork.punchHandover.queue.savedOffline' | 'teamwork.punchHandover.queue.networkFallbackSaved';
    }): Promise<boolean> => {
      if (!queueScope) {
        setPunchFormError(t('teamwork.punchHandover.offlineWriteBlocked', { gm: gmName }));
        return false;
      }
      const queued = await punchQueue.enqueueDraft(
        queueScope,
        {
          projectId,
          projectName,
          code: punchCode,
          title: punchTitle,
          description: punchDescription,
          location: punchLocation,
          severity: punchSeverity,
          dueDate: punchDueDate.trim() || null,
          assigneeMemberId: punchAssigneeId,
          subcontractId: punchSubcontractId,
          taskId: punchTaskId,
          queuedPhotos: draftPhotos.map((p) => ({
            kind: p.kind,
            caption: p.caption,
            asset: p.asset,
            sha256: p.sha256,
          })),
          idempotencyKey: opts.idempotencyKey,
          outcomeUnknown: opts.outcomeUnknown,
        },
        { crypto },
        { isScopeStillActive: () => canStillApply() },
      );
      if (!canStillApply()) return false;
      if (!queued.ok) {
        if (queued.reason === 'queue_full') {
          setPunchFormError(
            t('teamwork.punchHandover.queue.queueFull', {
              max: String(MAX_OFFLINE_PUNCH_ITEMS),
            }),
          );
        } else if (queued.reason === 'too_large') {
          setPunchFormError(t('teamwork.punchHandover.queue.tooLarge'));
        } else {
          setPunchFormError(t('teamwork.punchHandover.error.generic'));
        }
        return false;
      }
      closePunchForm();
      setFeedback({ tone: 'info', text: t(opts.toastKey) });
      void refreshQueueState();
      return true;
    };

    try {
      if (isOfflineOrReadOnly) {
        await enqueueLocalDraft({
          outcomeUnknown: false,
          toastKey: 'teamwork.punchHandover.queue.savedOffline',
        });
        return;
      }

      const slotKey = 'punch:create';
      const sig = `${punchCode}|${punchTitle}|${punchSeverity}|${punchLocation}|${punchDueDate}|${punchDescription}|${punchAssigneeId ?? ''}|${punchSubcontractId ?? ''}|${punchTaskId ?? ''}`;
      const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);
      const outcome = await createProjectPunchItemOnServer({
        client,
        crypto,
        projectId,
        code: punchCode.trim() || undefined,
        title: punchTitle,
        description: punchDescription,
        location: punchLocation,
        severity: punchSeverity,
        assigneeMemberId: punchAssigneeId,
        subcontractId: punchSubcontractId,
        taskId: punchTaskId,
        dueDate: punchDueDate.trim() || null,
        idempotencyKey,
        isOffline: false,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'offline' && queueScope) {
          const saved = await enqueueLocalDraft({
            idempotencyKey,
            outcomeUnknown: true,
            toastKey: 'teamwork.punchHandover.queue.networkFallbackSaved',
          });
          if (saved) {
            idempotencyStore.clear(idemScopeKey, slotKey);
          }
          return;
        }
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setPunchFormError(mapErrorText(outcome, 'punch'));
        return;
      }

      const created = outcome.value.item;
      setPunchItems((prev) =>
        applyMutatedPunchItemToList(prev, created, { statusFilter, severityFilter }),
      );
      setSummary(outcome.value.summary);

      // If the user attached site photos while creating online, enqueue and flush them right away
      const photosToUpload = [...draftPhotos];
      let failedPhotos = 0;
      let queuedOkCount = 0;
      if (photosToUpload.length > 0) {
        if (!queueScope) {
          failedPhotos = photosToUpload.length;
        } else {
          for (const p of photosToUpload) {
            const enq = await punchQueue.enqueuePhoto(
              queueScope,
              {
                projectId,
                punchItemId: created.id,
                kind: p.kind,
                caption: p.caption,
                asset: p.asset,
                sha256: p.sha256,
                existingServerPhotoCount: 0,
              },
              { crypto },
              { isScopeStillActive: () => canStillApply() },
            );
            if (enq.ok) {
              queuedOkCount += 1;
            } else {
              failedPhotos += 1;
            }
          }
        }
      }
      if (!canStillApply()) return;
      closePunchForm();
      if (failedPhotos > 0) {
        setSelectedPunchId(created.id);
        setFeedback({
          tone: 'warn',
          text: t('teamwork.punchHandover.photos.partialQueueFailed', {
            code: created.code,
            failed: String(failedPhotos),
          }),
        });
      } else {
        setFeedback({
          tone: 'info',
          text: t('teamwork.punchHandover.feedback.punchCreated', { code: created.code }),
        });
      }
      if (queuedOkCount > 0) {
        void runFlushQueue({ forceRetry: false, showFeedback: false });
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Reload latest inside Punch Edit modal on stale conflict
  const handleReloadLatestForPunchEdit = async () => {
    if (!editingPunchId) return;
    const outcome = await getProjectPunchItemOnServer({
      client,
      projectId,
      punchItemId: editingPunchId,
      isOffline: isOfflineOrReadOnly,
      onKernelError: (err) => onKernelErrorRef.current?.(err),
    });
    if (!canStillApply() || !outcome.ok) return;
    const fresh = outcome.value.item;
    setSelectedPunchDetail(outcome.value);
    setPunchItems((prev) =>
      applyMutatedPunchItemToList(prev, fresh, { statusFilter, severityFilter }),
    );
    setEditPunchExpectedUpdatedAt(fresh.updatedAt);
    setEditPunchOriginalSeverity(fresh.severity);
    setPunchCode(fresh.code);
    setPunchTitle(fresh.title);
    setPunchSeverity(fresh.severity);
    setPunchLocation(fresh.location);
    setPunchDueDate(fresh.dueDate ?? '');
    setPunchAssigneeId(fresh.assigneeMemberId);
    setPunchSubcontractId(fresh.subcontractId);
    setPunchTaskId(fresh.taskId);
    setPunchDescription(fresh.description);
    setPunchResolutionNote(fresh.resolutionNote);
    setPunchFormStale(false);
    setPunchFormError(null);
  };

  // -------------------------------------------------------------------------
  // Punch Transition & Delete Handlers
  // -------------------------------------------------------------------------

  const openTransitionModal = (item: PunchItemView, nextStatus: PunchItemStatus) => {
    setTransitionTargetStatus(nextStatus);
    setTransitionExpectedUpdatedAt(item.updatedAt);
    setTransitionNote(item.resolutionNote);
    setTransitionError(null);
    setTransitionStale(false);
    setTransitionOpen(true);
  };

  const handleConfirmTransition = async () => {
    const current = selectedPunchDetail?.item;
    if (!current) return;
    const lockKey = `punch:transition:${current.id}:${transitionTargetStatus}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setTransitionError(null);
    setTransitionStale(false);

    const slotKey = `punch:transition:${current.id}:${transitionTargetStatus}:${transitionExpectedUpdatedAt}`;
    const sig = `${transitionTargetStatus}|${transitionNote.trim()}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      const outcome = await transitionProjectPunchItemOnServer({
        client,
        crypto,
        projectId,
        punchItemId: current.id,
        expectedUpdatedAt: transitionExpectedUpdatedAt,
        status: transitionTargetStatus,
        resolutionNote: transitionNote,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setTransitionStale(true);
        setTransitionError(mapErrorText(outcome, 'punch'));
        return;
      }
      setPunchItems((prev) =>
        applyMutatedPunchItemToList(prev, outcome.value.item, { statusFilter, severityFilter }),
      );
      setSummary(outcome.value.summary);
      setSelectedPunchDetail((prev) =>
        prev && prev.item.id === outcome.value.item.id
          ? { ...prev, item: outcome.value.item }
          : prev,
      );
      setTransitionOpen(false);
      setFeedback({
        tone: 'info',
        text: t('teamwork.punchHandover.feedback.punchTransitioned', {
          code: outcome.value.item.code,
          status: t(punchStatusLabelKey(outcome.value.item.status)),
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const handleReloadLatestForTransition = async () => {
    const id = selectedPunchDetail?.item.id;
    if (!id) return;
    const outcome = await getProjectPunchItemOnServer({
      client,
      projectId,
      punchItemId: id,
      isOffline: isOfflineOrReadOnly,
      onKernelError: (err) => onKernelErrorRef.current?.(err),
    });
    if (!canStillApply() || !outcome.ok) return;
    setSelectedPunchDetail(outcome.value);
    setTransitionExpectedUpdatedAt(outcome.value.item.updatedAt);
    setTransitionNote(outcome.value.item.resolutionNote);
    setTransitionStale(false);
    setTransitionError(null);
  };

  const confirmDeletePunchItem = (item: PunchItemView) => {
    Alert.alert(
      t('teamwork.punchHandover.punch.delete.title'),
      t('teamwork.punchHandover.punch.delete.body', { title: item.title }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.punch.delete.confirm'),
          style: 'destructive',
          onPress: () => void executeDeletePunchItem(item),
        },
      ],
    );
  };

  // Zero post-delete detail refetch: on success, invalidate detailFenceRef, remove from list
  // synchronously, clear selection, and NEVER call loadPunchDetail(item.id).
  const executeDeletePunchItem = async (item: PunchItemView) => {
    const lockKey = `punch:delete:${item.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `punch:delete:${item.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, item.id, crypto);

    try {
      const outcome = await deleteProjectPunchItemOnServer({
        client,
        crypto,
        projectId,
        punchItemId: item.id,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorText(outcome, 'punch') });
        if (outcome.kind === 'locked' || outcome.kind === 'stale') {
          void loadPunchDetail(item.id);
        }
        return;
      }
      listFenceRef.current.invalidate();
      detailFenceRef.current.invalidate();
      setLoadingList(false);
      setLoadingMore(false);
      setPunchItems((prev) => removeDeletedPunchItemFromList(prev, item.id));
      setSummary(outcome.value.summary);
      setSelectedPunchId(null);
      setSelectedPunchDetail(null);
      setDetailError(null);
      setFeedback({ tone: 'info', text: t('teamwork.punchHandover.feedback.punchDeleted') });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // -------------------------------------------------------------------------
  // Site Verification Photo Capture, Enqueue, Upload & Delete
  // -------------------------------------------------------------------------

  const handleAddSitePhoto = async (source: 'camera' | 'library') => {
    const item = selectedPunchDetail?.item;
    if (!item || !queueScope) return;
    const itemQueuedCount = queuedPhotos.filter((p) => p.punchItemId === item.id).length;
    const knownServerPhotoCount = Math.max(selectedPhotos.length, item.photoCount);
    if (
      !canUploadPunchPhoto(item, knownServerPhotoCount + itemQueuedCount, {
        canWrite: effectiveCanWrite,
        projectStatus,
      })
    ) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.punchHandover.photos.limitReached', {
          max: String(PUNCH_PHOTOS_MAX_PER_ITEM),
        }),
      });
      return;
    }

    const lockKey = `punch:photo-add:${item.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setProcessingPhoto(true);
    try {
      const pick =
        source === 'camera' ? await mediaPort.capturePhoto() : await mediaPort.pickImage();
      if (!canStillApply()) return;
      if (pick.status === 'cancelled') return;
      if (pick.status === 'permission-denied') {
        setFeedback({ tone: 'danger', text: t('teamwork.punchHandover.photos.permissionDenied') });
        return;
      }
      if (pick.status === 'unavailable') {
        setFeedback({ tone: 'warn', text: t('teamwork.punchHandover.photos.mediaUnavailable') });
        return;
      }
      if (pick.status !== 'picked') {
        setFeedback({ tone: 'danger', text: t('teamwork.punchHandover.photos.errorInvalidSource') });
        return;
      }
      const checked = validatePunchPhotoAsset(pick.asset);
      if (!checked.ok) {
        setFeedback({ tone: 'danger', text: mapPhotoValidationError(checked.reason) });
        return;
      }
      let sha256: string | null = null;
      if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
        sha256 = await computeBytesSha256Hex(crypto, checked.value.bytes);
      }

      const enqueued = await punchQueue.enqueuePhoto(
        queueScope,
        {
          projectId,
          punchItemId: item.id,
          kind: uploadPhotoKind,
          caption: uploadPhotoCaption.trim().slice(0, PUNCH_PHOTO_CAPTION_MAX),
          asset: pick.asset,
          sha256,
          existingServerPhotoCount: knownServerPhotoCount,
        },
        { crypto },
        { isScopeStillActive: () => canStillApply() },
      );
      if (!canStillApply()) return;
      if (!enqueued.ok) {
        if (enqueued.reason === 'photo_limit') {
          setFeedback({
            tone: 'warn',
            text: t('teamwork.punchHandover.photos.limitReached', {
              max: String(PUNCH_PHOTOS_MAX_PER_ITEM),
            }),
          });
        } else if (enqueued.reason === 'queue_full') {
          setFeedback({
            tone: 'warn',
            text: t('teamwork.punchHandover.queue.queueFull', {
              max: String(MAX_OFFLINE_PUNCH_PHOTOS),
            }),
          });
        } else if (enqueued.reason === 'too_large') {
          setFeedback({ tone: 'danger', text: t('teamwork.punchHandover.queue.tooLarge') });
        } else {
          setFeedback({ tone: 'danger', text: t('teamwork.punchHandover.error.generic') });
        }
        return;
      }
      setUploadPhotoCaption('');
      void refreshQueueState();

      if (isOfflineOrReadOnly) {
        setFeedback({ tone: 'info', text: t('teamwork.punchHandover.photos.queued') });
        return;
      }

      // Immediately flush online so the photo uploads right away via raw binary HTTP
      const flushRes = await flushPunchHandoverQueue({
        queue: punchQueue,
        scope: queueScope,
        projectId,
        client,
        getAccessToken: () => getAccessTokenRef.current(),
        blobPort,
        crypto,
        fetchFn: fetchFnRef.current,
        forceRetry: false,
        // Keep session/org guard independent of sheet mount so Back during a flush commits cleanly.
        isScopeStillActive: () => isScopeStillActiveRef.current?.() ?? true,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply()) return;
      setQueuedDrafts(flushRes.state.drafts.filter((d) => d.projectId === projectId));
      setQueuedPhotos(flushRes.state.photos.filter((p) => p.projectId === projectId));
      if (flushRes.stoppedReason === 'mfa' || flushRes.stoppedReason === 'auth') {
        setQueueAutoPaused(true);
        if (flushRes.stoppedReason === 'mfa') {
          setNeedsMfa(true);
          setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
        }
      } else if (flushRes.syncedPhotoCount > 0) {
        setFeedback({ tone: 'info', text: t('teamwork.punchHandover.photos.uploaded') });
        void loadPunchDetail(item.id);
        void loadPunchList({ isRefresh: true });
      } else {
        const latestEnqueued = flushRes.state.photos.find((p) => p.id === enqueued.photo.id);
        if (latestEnqueued?.syncStatus === 'failed') {
          setFeedback({
            tone: 'danger',
            text:
              latestEnqueued.lastErrorMessage?.trim() ||
              t('teamwork.punchHandover.error.generic'),
          });
        } else {
          setFeedback({ tone: 'info', text: t('teamwork.punchHandover.photos.queued') });
        }
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
      if (canStillApply()) setProcessingPhoto(false);
    }
  };

  const confirmDeletePhoto = (photo: PunchItemPhotoItem) => {
    Alert.alert(
      t('teamwork.punchHandover.photos.deleteTitle'),
      t('teamwork.punchHandover.photos.deleteBody', { name: photo.filename || photo.id }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.photos.deleteConfirm'),
          style: 'destructive',
          onPress: () => void executeDeletePhoto(photo),
        },
      ],
    );
  };

  const executeDeletePhoto = async (photo: PunchItemPhotoItem) => {
    const lockKey = `punch:photo-delete:${photo.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `punch:photo-delete:${photo.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, photo.id, crypto);

    try {
      const outcome = await deleteProjectPunchPhotoOnServer({
        client,
        crypto,
        projectId,
        punchItemId: photo.punchItemId,
        photoId: photo.id,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorText(outcome, 'punch') });
        return;
      }
      setFullscreenPhoto((cur) => (cur?.id === photo.id ? null : cur));
      setSelectedPunchDetail((prev) => {
        if (!prev || prev.item.id !== photo.punchItemId) return prev;
        const nextPhotos = prev.photos.filter((p) => p.id !== photo.id);
        return {
          ...prev,
          item: { ...prev.item, photoCount: nextPhotos.length },
          photos: nextPhotos,
        };
      });
      setPunchItems((prev) =>
        prev.map((it) =>
          it.id === photo.punchItemId
            ? { ...it, photoCount: Math.max(0, it.photoCount - 1) }
            : it,
        ),
      );
      setFeedback({ tone: 'info', text: t('teamwork.punchHandover.photos.deleted') });
      // Server bumps parent punch item's updated_at on photo delete; refresh parent detail so
      // subsequent edits/transitions carry the latest expectedUpdatedAt.
      if (selectedPunchId === photo.punchItemId) {
        void loadPunchDetail(photo.punchItemId);
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmDiscardQueuedDraft = (draft: QueuedPunchItemDraft) => {
    if (!queueScope) return;
    Alert.alert(
      t('teamwork.punchHandover.queue.discardTitle'),
      t('teamwork.punchHandover.queue.discardBody', { name: draft.title }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.queue.discardConfirm'),
          style: 'destructive',
          onPress: () => {
            void punchQueue
              .removeDraft(queueScope, draft.id, { isScopeStillActive: () => canStillApply() })
              .then((res) => {
                if (!canStillApply()) return;
                if (res.ok) {
                  setFeedback({
                    tone: 'info',
                    text: t('teamwork.punchHandover.queue.draftDiscarded'),
                  });
                }
                void refreshQueueState();
              });
          },
        },
      ],
    );
  };

  const confirmDiscardQueuedPhoto = (photo: QueuedPunchPhotoUpload) => {
    if (!queueScope) return;
    Alert.alert(
      t('teamwork.punchHandover.queue.discardTitle'),
      t('teamwork.punchHandover.queue.discardBody', { name: photo.filename }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.queue.discardConfirm'),
          style: 'destructive',
          onPress: () => {
            void punchQueue
              .removePhoto(queueScope, photo.id, { isScopeStillActive: () => canStillApply() })
              .then((res) => {
                if (!canStillApply()) return;
                if (res.ok) {
                  setFeedback({
                    tone: 'info',
                    text: t('teamwork.punchHandover.queue.draftDiscarded'),
                  });
                }
                void refreshQueueState();
              });
          },
        },
      ],
    );
  };

  // -------------------------------------------------------------------------
  // Client Handover CRUD, Portal Toggle, Mark Ready, Sign, Void, Delete
  // -------------------------------------------------------------------------

  const openCreateHandoverForm = () => {
    setHandoverFormMode('create');
    setEditingHandoverId(null);
    setEditHandoverExpectedUpdatedAt('');
    setHandoverNumber('');
    setHandoverTitle('');
    setHandoverDate(todayIso);
    setHandoverClientName('');
    setHandoverClientContact('');
    setHandoverScopeSummary('');
    setHandoverPortalVisible(false);
    setHandoverFormError(null);
    setHandoverFormStale(false);
    setHandoverFormOpen(true);
  };

  const openEditHandoverForm = (handover: HandoverView) => {
    setHandoverFormMode('edit');
    setEditingHandoverId(handover.id);
    setEditHandoverExpectedUpdatedAt(handover.updatedAt);
    setHandoverNumber(handover.handoverNumber);
    setHandoverTitle(handover.title);
    setHandoverDate(handover.handoverDate);
    setHandoverClientName(handover.clientName);
    setHandoverClientContact(handover.clientContact);
    setHandoverScopeSummary(handover.scopeSummary);
    setHandoverPortalVisible(handover.portalVisible);
    setHandoverFormError(null);
    setHandoverFormStale(false);
    setHandoverFormOpen(true);
  };

  const handleSubmitHandoverForm = async () => {
    const validation = validateHandoverFormInput({
      handoverNumber,
      title: handoverTitle,
      handoverDate,
    });
    if (!validation.ok) {
      const msgKey =
        validation.reason === 'titleRequired'
          ? 'teamwork.punchHandover.error.titleRequired'
          : validation.reason === 'codeInvalid'
            ? 'teamwork.punchHandover.error.codeInvalid'
            : 'teamwork.punchHandover.error.dateInvalid';
      setHandoverFormError(t(msgKey));
      return;
    }

    if (handoverFormMode === 'edit' && editingHandoverId) {
      const lockKey = `handover:update:${editingHandoverId}`;
      if (!actionLockRef.current.tryAcquire(lockKey)) return;
      syncBusyKeys();
      setHandoverFormError(null);
      setHandoverFormStale(false);
      const slotKey = `handover:update:${editingHandoverId}:${editHandoverExpectedUpdatedAt}`;
      const sig = `${handoverNumber}|${handoverTitle}|${handoverDate}|${handoverClientName}|${handoverClientContact}|${handoverScopeSummary}|${handoverPortalVisible}`;
      const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

      try {
        const outcome = await updateProjectHandoverOnServer({
          client,
          crypto,
          projectId,
          handoverId: editingHandoverId,
          expectedUpdatedAt: editHandoverExpectedUpdatedAt,
          handoverNumber: handoverNumber.trim() || undefined,
          title: handoverTitle,
          handoverDate,
          clientName: handoverClientName,
          clientContact: handoverClientContact,
          scopeSummary: handoverScopeSummary,
          portalVisible: handoverPortalVisible,
          idempotencyKey,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (
          outcome.ok ||
          !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
        ) {
          idempotencyStore.clear(idemScopeKey, slotKey);
        }
        if (!canStillApply()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          if (outcome.kind === 'stale') setHandoverFormStale(true);
          setHandoverFormError(mapErrorText(outcome, 'handover'));
          return;
        }
        setHandovers((prev) =>
          applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
        );
        setSelectedHandoverDetail((prev) =>
          prev && prev.handover.id === outcome.value.handover.id
            ? {
                ...prev,
                handover: outcome.value.handover,
                punchSummary: outcome.value.punchSummary,
              }
            : prev,
        );
        setSummary(outcome.value.punchSummary);
        setHandoverFormOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.punchHandover.feedback.handoverUpdated', {
            number: outcome.value.handover.handoverNumber,
          }),
        });
      } finally {
        actionLockRef.current.release(lockKey);
        syncBusyKeys();
      }
      return;
    }

    const lockKey = 'handover:create';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setHandoverFormError(null);
    const slotKey = 'handover:create';
    const sig = `${handoverNumber}|${handoverTitle}|${handoverDate}|${handoverClientName}|${handoverClientContact}|${handoverScopeSummary}|${handoverPortalVisible}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      const outcome = await createProjectHandoverOnServer({
        client,
        crypto,
        projectId,
        handoverNumber: handoverNumber.trim() || undefined,
        title: handoverTitle,
        handoverDate,
        clientName: handoverClientName,
        clientContact: handoverClientContact,
        scopeSummary: handoverScopeSummary,
        portalVisible: handoverPortalVisible,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setHandoverFormError(mapErrorText(outcome, 'handover'));
        return;
      }
      setHandovers((prev) =>
        applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
      );
      setSummary(outcome.value.punchSummary);
      setHandoverFormOpen(false);
      setFeedback({
        tone: 'info',
        text: t('teamwork.punchHandover.feedback.handoverCreated', {
          number: outcome.value.handover.handoverNumber,
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const handleReloadLatestForHandoverEdit = async () => {
    if (!editingHandoverId) return;
    const outcome = await getProjectHandoverOnServer({
      client,
      projectId,
      handoverId: editingHandoverId,
      isOffline: isOfflineOrReadOnly,
      onKernelError: (err) => onKernelErrorRef.current?.(err),
    });
    if (!canStillApply() || !outcome.ok) return;
    const fresh = outcome.value.handover;
    setSelectedHandoverDetail(outcome.value);
    setHandovers((prev) => applyMutatedHandoverToList(prev, fresh, handoverStatusFilter));
    setEditHandoverExpectedUpdatedAt(fresh.updatedAt);
    setHandoverNumber(fresh.handoverNumber);
    setHandoverTitle(fresh.title);
    setHandoverDate(fresh.handoverDate);
    setHandoverClientName(fresh.clientName);
    setHandoverClientContact(fresh.clientContact);
    setHandoverScopeSummary(fresh.scopeSummary);
    setHandoverPortalVisible(fresh.portalVisible);
    setHandoverFormStale(false);
    setHandoverFormError(null);
  };

  const handleToggleHandoverPortal = async (handover: HandoverView) => {
    const lockKey = `handover:portal:${handover.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `handover:portal:${handover.id}:${handover.updatedAt}`;
    const idempotencyKey = idempotencyStore.getOrCreate(
      idemScopeKey,
      slotKey,
      String(!handover.portalVisible),
      crypto,
    );

    try {
      const outcome = await updateProjectHandoverOnServer({
        client,
        crypto,
        projectId,
        handoverId: handover.id,
        expectedUpdatedAt: handover.updatedAt,
        portalVisible: !handover.portalVisible,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorText(outcome, 'handover') });
        if (outcome.kind === 'stale') void loadHandoverDetail(handover.id);
        return;
      }
      setHandovers((prev) =>
        applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
      );
      setSelectedHandoverDetail((prev) =>
        prev && prev.handover.id === outcome.value.handover.id
          ? {
              ...prev,
              handover: outcome.value.handover,
              punchSummary: outcome.value.punchSummary,
            }
          : prev,
      );
      setSummary(outcome.value.punchSummary);
      setFeedback({ tone: 'info', text: t('teamwork.punchHandover.feedback.portalUpdated') });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const openMarkReadyModal = () => {
    // Unchecked by default when open critical snags exist
    setMarkReadyAckCritical(false);
    setMarkReadyError(null);
    setMarkReadyStale(false);
    setMarkReadyOpen(true);
  };

  const handleConfirmMarkReady = async () => {
    const handover = selectedHandoverDetail?.handover;
    if (!handover) return;
    const effectiveSummary = summary ?? selectedHandoverDetail?.punchSummary;
    if (requiresOpenCriticalAck(effectiveSummary) && !markReadyAckCritical) {
      setMarkReadyError(t('teamwork.punchHandover.error.openCriticalRequired'));
      return;
    }

    const lockKey = `handover:ready:${handover.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setMarkReadyError(null);
    setMarkReadyStale(false);
    const slotKey = `handover:ready:${handover.id}:${handover.updatedAt}`;
    const idempotencyKey = idempotencyStore.getOrCreate(
      idemScopeKey,
      slotKey,
      String(markReadyAckCritical),
      crypto,
    );

    try {
      const outcome = await markProjectHandoverReadyOnServer({
        client,
        crypto,
        projectId,
        handoverId: handover.id,
        expectedUpdatedAt: handover.updatedAt,
        acknowledgeOpenCritical: markReadyAckCritical,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setMarkReadyStale(true);
        if (outcome.kind === 'open-critical') void loadHandoverDetail(handover.id);
        setMarkReadyError(mapErrorText(outcome, 'handover'));
        return;
      }
      setHandovers((prev) =>
        applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
      );
      setSelectedHandoverDetail((prev) =>
        prev && prev.handover.id === outcome.value.handover.id
          ? {
              ...prev,
              handover: outcome.value.handover,
              punchSummary: outcome.value.punchSummary,
            }
          : prev,
      );
      setSummary(outcome.value.punchSummary);
      setMarkReadyOpen(false);
      setFeedback({
        tone: 'info',
        text: t('teamwork.punchHandover.feedback.handoverReady', {
          number: outcome.value.handover.handoverNumber,
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const openSignModal = (handover: HandoverView) => {
    setSignClientName(handover.clientContact || handover.clientName || '');
    // Unchecked by default when open critical snags exist
    setSignAckCritical(false);
    setSignError(null);
    setSignStale(false);
    setSignOpen(true);
  };

  const handleConfirmSign = async () => {
    const handover = selectedHandoverDetail?.handover;
    if (!handover) return;
    if (!signClientName.trim()) {
      setSignError(t('teamwork.punchHandover.error.signedByRequired'));
      return;
    }
    const effectiveSummary = summary ?? selectedHandoverDetail?.punchSummary;
    if (requiresOpenCriticalAck(effectiveSummary) && !signAckCritical) {
      setSignError(t('teamwork.punchHandover.error.openCriticalRequired'));
      return;
    }

    const lockKey = `handover:sign:${handover.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setSignError(null);
    setSignStale(false);
    const slotKey = `handover:sign:${handover.id}:${handover.updatedAt}`;
    const sig = `${signClientName.trim()}|${signAckCritical}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      const outcome = await signProjectHandoverOnServer({
        client,
        crypto,
        projectId,
        handoverId: handover.id,
        expectedUpdatedAt: handover.updatedAt,
        signedByClientName: signClientName,
        acknowledgeOpenCritical: signAckCritical,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setSignStale(true);
        if (outcome.kind === 'open-critical') void loadHandoverDetail(handover.id);
        setSignError(mapErrorText(outcome, 'handover'));
        return;
      }
      setHandovers((prev) =>
        applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
      );
      setSelectedHandoverDetail((prev) =>
        prev && prev.handover.id === outcome.value.handover.id
          ? {
              ...prev,
              handover: outcome.value.handover,
              punchSummary: outcome.value.punchSummary,
            }
          : prev,
      );
      setSummary(outcome.value.punchSummary);
      setSignOpen(false);
      setFeedback({
        tone: 'info',
        text: t('teamwork.punchHandover.feedback.handoverSigned', {
          number: outcome.value.handover.handoverNumber,
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmVoidHandover = (handover: HandoverView) => {
    Alert.alert(
      t('teamwork.punchHandover.handover.voidDialog.title'),
      t('teamwork.punchHandover.handover.voidDialog.body', { title: handover.title }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.handover.voidDialog.confirm'),
          style: 'destructive',
          onPress: () => void executeVoidHandover(handover),
        },
      ],
    );
  };

  const executeVoidHandover = async (handover: HandoverView) => {
    const lockKey = `handover:void:${handover.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `handover:void:${handover.id}:${handover.updatedAt}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, handover.id, crypto);

    try {
      const outcome = await voidProjectHandoverOnServer({
        client,
        crypto,
        projectId,
        handoverId: handover.id,
        expectedUpdatedAt: handover.updatedAt,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorText(outcome, 'handover') });
        if (outcome.kind === 'stale' || outcome.kind === 'locked') {
          void loadHandoverDetail(handover.id);
        }
        return;
      }
      setHandovers((prev) =>
        applyMutatedHandoverToList(prev, outcome.value.handover, handoverStatusFilter),
      );
      setSelectedHandoverDetail((prev) =>
        prev && prev.handover.id === outcome.value.handover.id
          ? {
              ...prev,
              handover: outcome.value.handover,
              punchSummary: outcome.value.punchSummary,
            }
          : prev,
      );
      setSummary(outcome.value.punchSummary);
      setFeedback({
        tone: 'info',
        text: t('teamwork.punchHandover.feedback.handoverVoided', {
          number: outcome.value.handover.handoverNumber,
        }),
      });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmDeleteHandover = (handover: HandoverView) => {
    Alert.alert(
      t('teamwork.punchHandover.handover.deleteDialog.title'),
      t('teamwork.punchHandover.handover.deleteDialog.body', { title: handover.title }),
      [
        { text: t('teamwork.punchHandover.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.punchHandover.handover.deleteDialog.confirm'),
          style: 'destructive',
          onPress: () => void executeDeleteHandover(handover),
        },
      ],
    );
  };

  // Zero post-delete detail refetch for handovers as well
  const executeDeleteHandover = async (handover: HandoverView) => {
    const lockKey = `handover:delete:${handover.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `handover:delete:${handover.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, handover.id, crypto);

    try {
      const outcome = await deleteProjectHandoverOnServer({
        client,
        crypto,
        projectId,
        handoverId: handover.id,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainPunchIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorText(outcome, 'handover') });
        if (outcome.kind === 'locked' || outcome.kind === 'stale') {
          void loadHandoverDetail(handover.id);
        }
        return;
      }
      handoversFenceRef.current.invalidate();
      handoverDetailFenceRef.current.invalidate();
      setLoadingHandovers(false);
      setHandovers((prev) => removeDeletedHandoverFromList(prev, handover.id));
      setSelectedHandoverId(null);
      setSelectedHandoverDetail(null);
      setHandoverDetailError(null);
      setFeedback({ tone: 'info', text: t('teamwork.punchHandover.feedback.handoverDeleted') });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // -------------------------------------------------------------------------
  // Derived UI Metrics & Helpers
  // -------------------------------------------------------------------------

  const totalQueueCount = queuedDrafts.length + queuedPhotos.length;
  const totalPhotosCount = useMemo(() => countTotalPunchPhotos(punchItems), [punchItems]);
  const filteredDetailPhotos = useMemo(() => {
    if (photoKindFilter === 'all') return selectedPhotos;
    return selectedPhotos.filter((p) => p.kind === photoKindFilter);
  }, [selectedPhotos, photoKindFilter]);

  const activeItemQueuedPhotos = useMemo(
    () => (selectedPunchId ? queuedPhotos.filter((p) => p.punchItemId === selectedPunchId) : []),
    [queuedPhotos, selectedPunchId],
  );

  const canLoadMore = canLoadMorePunchItems({
    itemCount: punchItems.length,
    currentLimit: punchLimit,
    loadingMore,
    loadingList,
    refreshing,
    isOfflineOrReadOnly,
  });

  const handleLoadMore = () => {
    if (!canLoadMore) return;
    const nextLimit = Math.min(PUNCH_ITEM_LIST_LIMIT_MAX, punchLimit + PUNCH_ITEM_LIST_STEP);
    setPunchLimit(nextLimit);
    void loadPunchList({ limitOverride: nextLimit });
  };

  const handleRefreshAll = () => {
    void loadPunchList({ isRefresh: true });
    void loadHandovers({ isRefresh: true });
    if (selectedPunchId) void loadPunchDetail(selectedPunchId);
    if (selectedHandoverId) void loadHandoverDetail(selectedHandoverId);
    if (totalQueueCount > 0 && !isOfflineOrReadOnly) {
      void runFlushQueue({ forceRetry: false, showFeedback: false });
    }
  };

  const activeHandoverSummary = summary ?? selectedHandoverDetail?.punchSummary;
  const openCriticalCount = activeHandoverSummary?.openCriticalCount ?? 0;
  const isAnyFormBusy =
    busyKeys.has('punch:create') ||
    (editingPunchId !== null && busyKeys.has(`punch:update:${editingPunchId}`)) ||
    (editingQueuedDraftId !== null && busyKeys.has(`punch:edit-queued:${editingQueuedDraftId}`));
  const isHandoverFormBusy =
    busyKeys.has('handover:create') ||
    (editingHandoverId !== null && busyKeys.has(`handover:update:${editingHandoverId}`));

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handleRefreshAll}
            tintColor={palette.primary}
          />
        }
      >
        {/* Top bar */}
        <View style={styles.row}>
          <SecondaryButton
            label={t('teamwork.punchHandover.back')}
            accessibilityLabel={t('teamwork.punchHandover.back')}
            onPress={onBack}
          />
          {!isOfflineOrReadOnly ? (
            <SecondaryButton
              label={t('teamwork.punchHandover.refresh')}
              disabled={refreshing}
              onPress={handleRefreshAll}
            />
          ) : null}
        </View>

        <Title>{t('teamwork.punchHandover.title')}</Title>
        <Body tone="muted">{projectName}</Body>

        {/* Role & environment banners */}
        {isArchived ? (
          <Banner tone="info">
            <Body>{t('teamwork.punchHandover.archivedBanner')}</Body>
          </Banner>
        ) : isViewer ? (
          <Banner tone="info">
            <Body>{t('teamwork.punchHandover.viewerBanner', { gm: gmName })}</Body>
          </Banner>
        ) : !effectiveCanManage ? (
          <Banner tone="info">
            <Body>{t('teamwork.punchHandover.memberBanner', { gm: gmName })}</Body>
          </Banner>
        ) : null}

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {canMutatePunch
                ? t('teamwork.punchHandover.offlineBanner')
                : t('teamwork.punchHandover.offlineBannerReadOnly')}
            </Body>
            {onRetryConnection ? (
              <SecondaryButton
                label={t('teamwork.punchHandover.retryConnection')}
                onPress={onRetryConnection}
              />
            ) : null}
          </Banner>
        ) : null}

        {needsMfa ? (
          <Banner tone="danger">
            <Body tone="danger">{t('stepUp.kernelMfaPrompt')}</Body>
            {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
            {onVerifyMfa ? (
              <PrimaryButton
                label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                busy={verifyingMfa}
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

        {/* Summary KPI Card */}
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <View style={styles.row}>
              <SectionHeading>{t('teamwork.punchHandover.kpi.heading')}</SectionHeading>
              <Badge
                label={
                  summary.readyForHandover
                    ? t('teamwork.punchHandover.kpi.readinessReady')
                    : summary.openCriticalCount > 0
                      ? t('teamwork.punchHandover.kpi.readinessBlocked')
                      : t('teamwork.punchHandover.kpi.readinessCaution')
                }
                tone={
                  summary.readyForHandover
                    ? 'success'
                    : summary.openCriticalCount > 0
                      ? 'danger'
                      : 'warn'
                }
              />
            </View>
            <Text style={[styles.meta, { color: palette.text }]}>
              {t('teamwork.punchHandover.kpi.statusCounts', {
                total: String(summary.total),
                open: String(summary.openCount),
                inProgress: String(summary.inProgressCount),
                ready: String(summary.readyForVerifyCount),
                verified: String(summary.verifiedCount),
                waived: String(summary.waivedCount),
              })}
            </Text>
            <View style={styles.actionsRow}>
              <Badge
                label={t('teamwork.punchHandover.kpi.openCritical', {
                  count: String(summary.openCriticalCount),
                })}
                tone={summary.openCriticalCount > 0 ? 'danger' : 'success'}
              />
              <Badge
                label={t('teamwork.punchHandover.kpi.overdue', {
                  count: String(summary.overdueCount),
                })}
                tone={summary.overdueCount > 0 ? 'warn' : 'info'}
              />
              <Badge
                label={t('teamwork.punchHandover.kpi.photos', {
                  count: String(totalPhotosCount),
                })}
                tone="info"
              />
            </View>
          </View>
        ) : null}

        {/* Offline Field Snag & Photo Queue Card */}
        {totalQueueCount > 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <View style={styles.row}>
              <SectionHeading>
                {t('teamwork.punchHandover.queue.heading', { count: String(totalQueueCount) })}
              </SectionHeading>
              <Badge
                label={t('teamwork.punchHandover.queue.badge', { count: String(totalQueueCount) })}
                tone="warn"
              />
            </View>
            <Body tone="muted">{t('teamwork.punchHandover.queue.subtitle')}</Body>

            <PrimaryButton
              label={
                syncingQueue
                  ? t('teamwork.punchHandover.queue.syncing')
                  : t('teamwork.punchHandover.queue.syncNow', { count: String(totalQueueCount) })
              }
              busy={syncingQueue}
              disabled={syncingQueue || isOfflineOrReadOnly}
              onPress={() => void runFlushQueue({ forceRetry: true, showFeedback: true })}
            />

            {queuedDrafts.map((draft) => {
              const expired = isPunchQueueIdempotencyExpired(draft);
              const statusKey =
                draft.syncStatus === 'syncing'
                  ? 'teamwork.punchHandover.queue.status.syncing'
                  : draft.syncStatus === 'failed'
                    ? 'teamwork.punchHandover.queue.status.failed'
                    : 'teamwork.punchHandover.queue.status.pending';
              const statusTone =
                draft.syncStatus === 'failed'
                  ? 'danger'
                  : draft.syncStatus === 'syncing'
                    ? 'info'
                    : 'warn';

              return (
                <View
                  key={draft.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.actionsRow}>
                    <Badge label={t(statusKey)} tone={statusTone} />
                    <Badge
                      label={t(punchSeverityLabelKey(draft.severity))}
                      tone={punchSeverityTone(draft.severity)}
                    />
                    {draft.queuedPhotos.length > 0 ? (
                      <Badge
                        label={t('teamwork.punchHandover.punch.photosMeta', {
                          count: String(draft.queuedPhotos.length),
                        })}
                        tone="info"
                      />
                    ) : null}
                  </View>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {draft.code ? `[${draft.code}] ${draft.title}` : draft.title}
                  </Text>
                  {draft.location ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.punchHandover.punch.locationMeta', {
                        location: draft.location,
                      })}
                    </Text>
                  ) : null}
                  {draft.attempts > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.punchHandover.queue.attemptsMeta', {
                        attempts: String(draft.attempts),
                      })}
                    </Text>
                  ) : null}
                  {draft.outcomeUnknown ? (
                    <Body tone="warning">
                      {expired
                        ? t('teamwork.punchHandover.queue.idempotencyExpiredHint')
                        : t('teamwork.punchHandover.queue.outcomeUnknownHint')}
                    </Body>
                  ) : null}
                  {draft.lastErrorMessage ? (
                    <Body tone="danger">{draft.lastErrorMessage}</Body>
                  ) : null}
                  <View style={styles.actionsRow}>
                    {!draft.outcomeUnknown && draft.syncStatus !== 'syncing' ? (
                      <SecondaryButton
                        label={t('teamwork.punchHandover.queue.editBtn')}
                        disabled={syncingQueue}
                        onPress={() => openEditQueuedDraftForm(draft)}
                      />
                    ) : null}
                    <DangerButton
                      label={t('teamwork.punchHandover.queue.discardBtn')}
                      disabled={draft.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueuedDraft(draft)}
                    />
                  </View>
                </View>
              );
            })}

            {queuedPhotos.map((photo) => {
              const statusKey =
                photo.syncStatus === 'syncing'
                  ? 'teamwork.punchHandover.queue.status.syncing'
                  : photo.syncStatus === 'failed'
                    ? 'teamwork.punchHandover.queue.status.failed'
                    : 'teamwork.punchHandover.queue.status.pending';
              const statusTone =
                photo.syncStatus === 'failed'
                  ? 'danger'
                  : photo.syncStatus === 'syncing'
                    ? 'info'
                    : 'warn';

              return (
                <View
                  key={photo.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.actionsRow}>
                    <Badge label={t(statusKey)} tone={statusTone} />
                    <Badge
                      label={t(punchPhotoKindLabelKey(photo.kind))}
                      tone={punchPhotoKindTone(photo.kind)}
                    />
                  </View>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.punchHandover.queue.photoItemTitle', {
                      kind: t(punchPhotoKindLabelKey(photo.kind)),
                      name: photo.filename,
                    })}
                  </Text>
                  {photo.caption ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>{photo.caption}</Text>
                  ) : null}
                  {photo.lastErrorMessage ? (
                    <Body tone="danger">{photo.lastErrorMessage}</Body>
                  ) : null}
                  <View style={styles.actionsRow}>
                    <DangerButton
                      label={t('teamwork.punchHandover.queue.discardBtn')}
                      disabled={photo.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueuedPhoto(photo)}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Primary Tab Switcher: Punch List vs Client Handovers */}
        <View style={styles.actionsRow} accessibilityRole="tablist">
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.punchHandover.tab.punch', {
              count: String(summary?.total ?? punchItems.length),
            })}
            selected={activeTab === 'punch'}
            onPress={() => setActiveTab('punch')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.punchHandover.tab.handovers', {
              count: String(handovers.length),
            })}
            selected={activeTab === 'handovers'}
            onPress={() => setActiveTab('handovers')}
          />
        </View>

        {/* ===================== PUNCH LIST TAB ===================== */}
        {activeTab === 'punch' ? (
          selectedPunchId ? (
            /* Punch Item Detail View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SecondaryButton
                  label={t('teamwork.punchHandover.punch.backToList')}
                  onPress={() => {
                    detailFenceRef.current.invalidate();
                    setSelectedPunchId(null);
                    setSelectedPunchDetail(null);
                    setDetailError(null);
                  }}
                />
                {!isOfflineOrReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.punchHandover.refresh')}
                    disabled={loadingDetail}
                    onPress={() => void loadPunchDetail(selectedPunchId)}
                  />
                ) : null}
              </View>

              {loadingDetail && !selectedPunchDetail ? (
                <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.punchHandover.loadingDetail')}
                  </Text>
                </View>
              ) : detailError && !selectedPunchDetail ? (
                <Banner tone="danger">
                  <Body tone="danger">{detailError}</Body>
                </Banner>
              ) : selectedPunchDetail ? (
                (() => {
                  const item = selectedPunchDetail.item;
                  const locked = isPunchItemLocked(item);
                  const canEdit =
                    canEditPunchItem(item, {
                      canWrite: effectiveCanWrite,
                      projectStatus,
                    }) && !isOfflineOrReadOnly;
                  const canDelete =
                    canDeletePunchItem(item, {
                      canManage: effectiveCanManage,
                      projectStatus,
                    }) && !isOfflineOrReadOnly;
                  const transitions = isOfflineOrReadOnly
                    ? []
                    : allowedPunchTransitionsForRole(item.status, {
                        canWrite: effectiveCanWrite,
                        canManage: effectiveCanManage,
                        projectStatus,
                      });
                  const canUploadPhotoNow = canUploadPunchPhoto(
                    item,
                    Math.max(selectedPhotos.length, item.photoCount) + activeItemQueuedPhotos.length,
                    { canWrite: effectiveCanWrite, projectStatus },
                  );

                  return (
                    <View style={{ gap: 12 }}>
                      <View
                        style={[
                          styles.card,
                          { backgroundColor: palette.surface, borderColor: palette.border },
                        ]}
                      >
                        <SectionHeading>
                          {`[${item.code}] ${item.title}`}
                        </SectionHeading>
                        <View style={styles.actionsRow}>
                          <Badge
                            label={t(punchStatusLabelKey(item.status))}
                            tone={punchStatusTone(item.status)}
                          />
                          <Badge
                            label={t(punchSeverityLabelKey(item.severity))}
                            tone={punchSeverityTone(item.severity)}
                          />
                          {locked ? (
                            <Badge
                              label={t('teamwork.punchHandover.punch.lockedBadge')}
                              tone="info"
                            />
                          ) : null}
                          {item.tainted ? (
                            <Badge
                              label={t('teamwork.punchHandover.punch.taintedBadge')}
                              tone="warn"
                            />
                          ) : null}
                        </View>

                        {locked ? (
                          <Banner tone="info">
                            <Body tone="muted">
                              {t('teamwork.punchHandover.punch.lockedHint')}
                            </Body>
                          </Banner>
                        ) : null}

                        {item.location ? (
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('teamwork.punchHandover.punch.locationMeta', {
                              location: item.location,
                            })}
                          </Text>
                        ) : null}
                        {item.dueDate ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.dueMeta', {
                              date: formatDateShort(item.dueDate, locale),
                            })}
                          </Text>
                        ) : null}
                        {item.assigneeMemberName ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.assigneeMeta', {
                              name: item.assigneeMemberName,
                            })}
                          </Text>
                        ) : null}
                        {item.subcontractCode && item.subcontractTitle ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.subcontractMeta', {
                              code: item.subcontractCode,
                              title: item.subcontractTitle,
                            })}
                          </Text>
                        ) : null}
                        {item.verifiedAt ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.verifiedBy', {
                              name: item.verifiedByName ?? '-',
                              time: formatDateTimeShort(item.verifiedAt, locale),
                            })}
                          </Text>
                        ) : null}

                        {item.description ? (
                          <View style={{ gap: 2 }}>
                            <Text style={fieldLabelStyle}>
                              {t('teamwork.punchHandover.punch.descriptionLabel')}
                            </Text>
                            <Body>{item.description}</Body>
                          </View>
                        ) : null}

                        {item.resolutionNote ? (
                          <View style={{ gap: 2 }}>
                            <Text style={fieldLabelStyle}>
                              {t('teamwork.punchHandover.punch.resolutionNoteLabel')}
                            </Text>
                            <Body>{item.resolutionNote}</Body>
                          </View>
                        ) : null}

                        {transitions.length > 0 ? (
                          <View style={{ gap: 6 }}>
                            <Text style={fieldLabelStyle}>
                              {t('teamwork.punchHandover.punch.transitionsHeading')}
                            </Text>
                            <View style={styles.actionsRow}>
                              {transitions.map((nextStatus) => (
                                <SecondaryButton
                                  key={nextStatus}
                                  label={t(punchStatusLabelKey(nextStatus))}
                                  onPress={() => openTransitionModal(item, nextStatus)}
                                />
                              ))}
                            </View>
                          </View>
                        ) : null}

                        {canEdit || canDelete ? (
                          <View style={styles.actionsRow}>
                            {canEdit ? (
                              <SecondaryButton
                                label={t('teamwork.punchHandover.action.editPunch')}
                                onPress={() => openEditPunchForm(item)}
                              />
                            ) : null}
                            {canDelete ? (
                              <DangerButton
                                label={t('teamwork.punchHandover.action.deletePunch')}
                                busy={busyKeys.has(`punch:delete:${item.id}`)}
                                disabled={busyKeys.has(`punch:delete:${item.id}`)}
                                onPress={() => confirmDeletePunchItem(item)}
                              />
                            ) : null}
                          </View>
                        ) : null}
                      </View>

                      {/* Site Verification Photos Card */}
                      <View
                        style={[
                          styles.card,
                          { backgroundColor: palette.surface, borderColor: palette.border },
                        ]}
                      >
                        <SectionHeading>
                          {t('teamwork.punchHandover.photos.heading', {
                            count: String(selectedPhotos.length),
                            max: String(PUNCH_PHOTOS_MAX_PER_ITEM),
                          })}
                        </SectionHeading>

                        {/* Kind filter chips */}
                        <View style={styles.actionsRow}>
                          <ChoiceChip
                            label={t('teamwork.punchHandover.filter.all')}
                            selected={photoKindFilter === 'all'}
                            onPress={() => setPhotoKindFilter('all')}
                          />
                          {PUNCH_PHOTO_KINDS.map((kind) => (
                            <ChoiceChip
                              key={kind}
                              label={t(punchPhotoKindLabelKey(kind))}
                              selected={photoKindFilter === kind}
                              onPress={() => setPhotoKindFilter(kind)}
                            />
                          ))}
                        </View>

                        {/* Upload controls (work online + offline via queue) */}
                        {canUploadPhotoNow ? (
                          <View
                            style={[
                              styles.card,
                              {
                                backgroundColor: palette.background,
                                borderColor: palette.border,
                                padding: 12,
                              },
                            ]}
                          >
                            <Text style={fieldLabelStyle}>
                              {t('teamwork.punchHandover.photos.kindLabel')}
                            </Text>
                            <View style={styles.actionsRow}>
                              {PUNCH_PHOTO_KINDS.map((kind) => (
                                <ChoiceChip
                                  key={kind}
                                  label={t(punchPhotoKindLabelKey(kind))}
                                  selected={uploadPhotoKind === kind}
                                  onPress={() => setUploadPhotoKind(kind)}
                                />
                              ))}
                            </View>
                            <Text style={fieldLabelStyle}>
                              {t('teamwork.punchHandover.photos.captionLabel')}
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
                              value={uploadPhotoCaption}
                              onChangeText={setUploadPhotoCaption}
                              placeholder={t('teamwork.punchHandover.photos.captionPlaceholder')}
                              placeholderTextColor={palette.muted}
                              maxLength={PUNCH_PHOTO_CAPTION_MAX}
                              editable={!processingPhoto}
                            />
                            <View style={styles.actionsRow}>
                              <PrimaryButton
                                label={
                                  processingPhoto
                                    ? t('teamwork.punchHandover.photos.uploading')
                                    : t('teamwork.punchHandover.photos.cameraBtn')
                                }
                                busy={processingPhoto}
                                disabled={processingPhoto || !queueScope}
                                onPress={() => void handleAddSitePhoto('camera')}
                              />
                              <SecondaryButton
                                label={t('teamwork.punchHandover.photos.libraryBtn')}
                                disabled={processingPhoto || !queueScope}
                                onPress={() => void handleAddSitePhoto('library')}
                              />
                            </View>
                          </View>
                        ) : null}

                        {/* Queued photos for this punch item */}
                        {activeItemQueuedPhotos.length > 0 ? (
                          <View style={{ gap: 6 }}>
                            {activeItemQueuedPhotos.map((qp) => (
                              <View
                                key={qp.id}
                                style={[
                                  styles.card,
                                  {
                                    backgroundColor: palette.background,
                                    borderColor: palette.border,
                                    padding: 10,
                                  },
                                ]}
                              >
                                <View style={styles.actionsRow}>
                                  <Badge
                                    label={t('teamwork.punchHandover.queue.status.pending')}
                                    tone="warn"
                                  />
                                  <Badge
                                    label={t(punchPhotoKindLabelKey(qp.kind))}
                                    tone={punchPhotoKindTone(qp.kind)}
                                  />
                                </View>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {qp.filename}
                                </Text>
                                {qp.caption ? (
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {qp.caption}
                                  </Text>
                                ) : null}
                              </View>
                            ))}
                          </View>
                        ) : null}

                        {/* Server-stored verification photos */}
                        {filteredDetailPhotos.length === 0 ? (
                          <Body tone="muted">{t('teamwork.punchHandover.photos.empty')}</Body>
                        ) : (
                          <View style={{ gap: 10 }}>
                            {filteredDetailPhotos.map((photo) => {
                              const preview = photoPreviews[photo.id];
                              const canDelPhoto =
                                canDeletePunchPhoto(item, photo, {
                                  canWrite: effectiveCanWrite,
                                  canManage: effectiveCanManage,
                                  currentUserId: userId,
                                  projectStatus,
                                }) && !isOfflineOrReadOnly;

                              return (
                                <View
                                  key={photo.id}
                                  style={[
                                    styles.card,
                                    {
                                      backgroundColor: palette.background,
                                      borderColor: palette.border,
                                      padding: 12,
                                    },
                                  ]}
                                >
                                  <View style={styles.actionsRow}>
                                    <Badge
                                      label={t(punchPhotoKindLabelKey(photo.kind))}
                                      tone={punchPhotoKindTone(photo.kind)}
                                    />
                                    {photo.sizeBytes ? (
                                      <Text style={[styles.meta, { color: palette.muted }]}>
                                        {formatBytesShort(photo.sizeBytes)}
                                      </Text>
                                    ) : null}
                                  </View>

                                  {preview?.status === 'loaded' && preview.dataUri ? (
                                    <Pressable
                                      accessibilityRole="button"
                                      accessibilityLabel={t(
                                        'teamwork.punchHandover.photos.openFullscreenA11y',
                                        { name: photo.filename || photo.id },
                                      )}
                                      style={{ minHeight: 160 }}
                                      onPress={() => setFullscreenPhoto(photo)}
                                    >
                                      <Image
                                        source={{ uri: preview.dataUri }}
                                        style={{
                                          width: '100%',
                                          height: 180,
                                          borderRadius: 8,
                                          backgroundColor: palette.surface,
                                        }}
                                        resizeMode="cover"
                                      />
                                    </Pressable>
                                  ) : preview?.status === 'error' ? (
                                    <View style={{ gap: 6 }}>
                                      <Text style={[styles.meta, { color: palette.danger }]}>
                                        {t('teamwork.punchHandover.photos.previewFailed')}
                                      </Text>
                                      {!isOfflineOrReadOnly ? (
                                        <SecondaryButton
                                          label={t('teamwork.punchHandover.photos.retryPreview')}
                                          onPress={() => {
                                            setPhotoPreviews((prev) => {
                                              const next = { ...prev };
                                              delete next[photo.id];
                                              return next;
                                            });
                                            setRequestedPreviewPhotoId(photo.id);
                                            setPreviewRetryNonce((n) => n + 1);
                                          }}
                                        />
                                      ) : null}
                                    </View>
                                  ) : preview?.status === 'loading' ? (
                                    <View style={[styles.row, { minHeight: 48 }]}>
                                      <ActivityIndicator color={palette.primary} />
                                      <Text style={[styles.meta, { color: palette.muted }]}>
                                        {t('teamwork.punchHandover.photos.loadingPreview')}
                                      </Text>
                                    </View>
                                  ) : !isOfflineOrReadOnly ? (
                                    <SecondaryButton
                                      label={t('teamwork.punchHandover.photos.retryPreview')}
                                      onPress={() => {
                                        setRequestedPreviewPhotoId(photo.id);
                                        setPreviewRetryNonce((n) => n + 1);
                                      }}
                                    />
                                  ) : null}

                                  {photo.caption ? (
                                    <Text style={[styles.body, { color: palette.text }]}>
                                      {photo.caption}
                                    </Text>
                                  ) : null}
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {`${photo.filename || photo.id} · ${formatDateTimeShort(photo.createdAt, locale)}`}
                                  </Text>

                                  {canDelPhoto ? (
                                    <View style={styles.actionsRow}>
                                      <DangerButton
                                        label={t('teamwork.punchHandover.photos.deleteBtn')}
                                        busy={busyKeys.has(`punch:photo-delete:${photo.id}`)}
                                        disabled={busyKeys.has(`punch:photo-delete:${photo.id}`)}
                                        onPress={() => confirmDeletePhoto(photo)}
                                      />
                                    </View>
                                  ) : null}
                                </View>
                              );
                            })}
                          </View>
                        )}
                      </View>
                    </View>
                  );
                })()
              ) : null}
            </View>
          ) : (
            /* Punch List View */
            <View style={{ gap: 12 }}>
              {canMutatePunch ? (
                <PrimaryButton
                  label={t('teamwork.punchHandover.action.newPunch')}
                  onPress={openCreatePunchForm}
                />
              ) : null}

              {/* Status & severity filters + search */}
              <View style={{ gap: 8 }}>
                <View style={styles.actionsRow}>
                  {PUNCH_ITEM_STATUS_FILTERS.map((st) => (
                    <ChoiceChip
                      key={st}
                      label={
                        st === 'all'
                          ? t('teamwork.punchHandover.filter.all')
                          : t(punchStatusLabelKey(st))
                      }
                      selected={statusFilter === st}
                      onPress={() => {
                        setPunchLimit(PUNCH_ITEM_LIST_STEP);
                        setStatusFilter(st);
                      }}
                    />
                  ))}
                </View>

                <View style={styles.actionsRow}>
                  {PUNCH_ITEM_SEVERITY_FILTERS.map((sev) => (
                    <ChoiceChip
                      key={sev}
                      label={
                        sev === 'all'
                          ? t('teamwork.punchHandover.filter.all')
                          : t(punchSeverityLabelKey(sev))
                      }
                      selected={severityFilter === sev}
                      onPress={() => {
                        setPunchLimit(PUNCH_ITEM_LIST_STEP);
                        setSeverityFilter(sev);
                      }}
                    />
                  ))}
                </View>

                <View style={styles.row}>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        flex: 1,
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                      },
                    ]}
                    value={searchInput}
                    onChangeText={setSearchInput}
                    placeholder={t('teamwork.punchHandover.searchPlaceholder')}
                    placeholderTextColor={palette.muted}
                    accessibilityLabel={t('teamwork.punchHandover.searchA11y')}
                    maxLength={PUNCH_ITEM_SEARCH_MAX}
                  />
                  {searchInput.trim() ? (
                    <SecondaryButton
                      label={t('teamwork.punchHandover.searchClear')}
                      onPress={() => {
                        setSearchInput('');
                        setDebouncedSearch('');
                      }}
                    />
                  ) : null}
                </View>
              </View>

              {listError ? (
                <Banner tone="danger">
                  <Body tone="danger">{listError}</Body>
                </Banner>
              ) : null}

              {loadingList && punchItems.length === 0 ? (
                <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.punchHandover.loading')}
                  </Text>
                </View>
              ) : punchItems.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('teamwork.punchHandover.punch.emptyTitle')}
                  </Text>
                  <Body tone="muted">
                    {statusFilter !== 'all' || severityFilter !== 'all' || debouncedSearch
                      ? t('teamwork.punchHandover.punch.emptyFilter')
                      : t('teamwork.punchHandover.punch.emptyBody')}
                  </Body>
                </View>
              ) : (
                <View style={{ gap: 10 }}>
                  <SectionHeading>
                    {t('teamwork.punchHandover.punch.listHeading', {
                      count: String(punchItems.length),
                    })}
                  </SectionHeading>
                  {punchItems.map((item) => (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('teamwork.punchHandover.punch.selectA11y', {
                        code: item.code,
                        title: item.title,
                      })}
                      onPress={() => {
                        setPhotoKindFilter('all');
                        setSelectedPunchId(item.id);
                      }}
                      style={[
                        styles.card,
                        {
                          minHeight: 48,
                          backgroundColor: palette.surface,
                          borderColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(punchSeverityLabelKey(item.severity))}
                          tone={punchSeverityTone(item.severity)}
                        />
                        <Badge
                          label={t(punchStatusLabelKey(item.status))}
                          tone={punchStatusTone(item.status)}
                        />
                        {item.photoCount > 0 ? (
                          <Badge
                            label={t('teamwork.punchHandover.punch.photosMeta', {
                              count: String(item.photoCount),
                            })}
                            tone="info"
                          />
                        ) : null}
                        {item.tainted ? (
                          <Badge
                            label={t('teamwork.punchHandover.punch.taintedBadge')}
                            tone="warn"
                          />
                        ) : null}
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${item.code}] ${item.title}`}
                      </Text>
                      {item.location ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.punchHandover.punch.locationMeta', {
                            location: item.location,
                          })}
                        </Text>
                      ) : null}
                      <View style={styles.row}>
                        {item.assigneeMemberName ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.assigneeMeta', {
                              name: item.assigneeMemberName,
                            })}
                          </Text>
                        ) : null}
                        {item.dueDate ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.punchHandover.punch.dueMeta', {
                              date: formatDateShort(item.dueDate, locale),
                            })}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  ))}

                  {canLoadMore ? (
                    <SecondaryButton
                      label={
                        loadingMore
                          ? t('teamwork.punchHandover.loadingMore')
                          : t('teamwork.punchHandover.loadMore')
                      }
                      busy={loadingMore}
                      disabled={loadingMore}
                      onPress={handleLoadMore}
                    />
                  ) : null}
                </View>
              )}
            </View>
          )
        ) : (
          /* ===================== CLIENT HANDOVERS TAB ===================== */
          selectedHandoverId ? (
            /* Handover Detail View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SecondaryButton
                  label={t('teamwork.punchHandover.handover.backToList')}
                  onPress={() => {
                    handoverDetailFenceRef.current.invalidate();
                    setSelectedHandoverId(null);
                    setSelectedHandoverDetail(null);
                    setHandoverDetailError(null);
                  }}
                />
                {!isOfflineOrReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.punchHandover.refresh')}
                    disabled={loadingHandoverDetail}
                    onPress={() => void loadHandoverDetail(selectedHandoverId)}
                  />
                ) : null}
              </View>

              {loadingHandoverDetail && !selectedHandoverDetail ? (
                <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.punchHandover.loadingDetail')}
                  </Text>
                </View>
              ) : handoverDetailError && !selectedHandoverDetail ? (
                <Banner tone="danger">
                  <Body tone="danger">{handoverDetailError}</Body>
                </Banner>
              ) : selectedHandoverDetail ? (
                (() => {
                  const h = selectedHandoverDetail.handover;
                  const signedImmutable = isHandoverSignedImmutable(h);
                  const canEdit = canEditHandover(h, canManageActive) && !isOfflineOrReadOnly;
                  const canReady = canMarkHandoverReady(h, canManageActive) && !isOfflineOrReadOnly;
                  const canSign = canSignHandover(h, canManageActive) && !isOfflineOrReadOnly;
                  const canVoid = canVoidHandover(h, canManageActive) && !isOfflineOrReadOnly;
                  const canDel = canDeleteHandover(h, canManageActive) && !isOfflineOrReadOnly;

                  return (
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <SectionHeading>{`[${h.handoverNumber}] ${h.title}`}</SectionHeading>
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(handoverStatusLabelKey(h.status))}
                          tone={handoverStatusTone(h.status)}
                        />
                        <Badge
                          label={
                            h.portalVisible
                              ? t('teamwork.punchHandover.handover.portalVisibleBadge')
                              : t('teamwork.punchHandover.handover.portalHiddenBadge')
                          }
                          tone={h.portalVisible ? 'info' : 'warn'}
                        />
                        {h.openCriticalAcknowledged ? (
                          <Badge
                            label={t('teamwork.punchHandover.handover.openCriticalAckBadge')}
                            tone="warn"
                          />
                        ) : null}
                      </View>

                      {signedImmutable ? (
                        <Banner tone="info">
                          <Body>{t('teamwork.punchHandover.handover.signedImmutableHint')}</Body>
                        </Banner>
                      ) : null}

                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('teamwork.punchHandover.handover.dateMeta', {
                          date: formatDateShort(h.handoverDate, locale),
                        })}
                      </Text>
                      {h.clientName ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.punchHandover.handover.clientMeta', {
                            name: h.clientName,
                          })}
                        </Text>
                      ) : null}
                      {h.clientContact ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.punchHandover.handover.contactMeta', {
                            contact: h.clientContact,
                          })}
                        </Text>
                      ) : null}
                      {h.signedByClientName ? (
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.punchHandover.handover.signedByMeta', {
                            name: h.signedByClientName,
                          })}
                        </Text>
                      ) : null}
                      {h.signedAt ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.punchHandover.handover.signedAtMeta', {
                            time: formatDateTimeShort(h.signedAt, locale),
                          })}
                        </Text>
                      ) : null}
                      {h.scopeSummary ? (
                        <View style={{ gap: 2 }}>
                          <Text style={fieldLabelStyle}>
                            {t('teamwork.punchHandover.handover.scopeLabel')}
                          </Text>
                          <Body>{h.scopeSummary}</Body>
                        </View>
                      ) : null}

                      {canEdit || canReady || canSign || canVoid || canDel ? (
                        <View style={styles.actionsRow}>
                          {canReady ? (
                            <PrimaryButton
                              label={t('teamwork.punchHandover.handover.action.markReady')}
                              onPress={openMarkReadyModal}
                            />
                          ) : null}
                          {canSign ? (
                            <PrimaryButton
                              label={t('teamwork.punchHandover.handover.action.sign')}
                              onPress={() => openSignModal(h)}
                            />
                          ) : null}
                          {canEdit ? (
                            <SecondaryButton
                              label={t('teamwork.punchHandover.handover.action.edit')}
                              onPress={() => openEditHandoverForm(h)}
                            />
                          ) : null}
                          {canEdit ? (
                            <SecondaryButton
                              label={
                                h.portalVisible
                                  ? t('teamwork.punchHandover.handover.action.togglePortalOff')
                                  : t('teamwork.punchHandover.handover.action.togglePortalOn')
                              }
                              busy={busyKeys.has(`handover:portal:${h.id}`)}
                              disabled={busyKeys.has(`handover:portal:${h.id}`)}
                              onPress={() => void handleToggleHandoverPortal(h)}
                            />
                          ) : null}
                          {canVoid ? (
                            <DangerButton
                              label={t('teamwork.punchHandover.handover.action.void')}
                              busy={busyKeys.has(`handover:void:${h.id}`)}
                              disabled={busyKeys.has(`handover:void:${h.id}`)}
                              onPress={() => confirmVoidHandover(h)}
                            />
                          ) : null}
                          {canDel ? (
                            <DangerButton
                              label={t('teamwork.punchHandover.handover.action.delete')}
                              busy={busyKeys.has(`handover:delete:${h.id}`)}
                              disabled={busyKeys.has(`handover:delete:${h.id}`)}
                              onPress={() => confirmDeleteHandover(h)}
                            />
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })()
              ) : null}
            </View>
          ) : (
            /* Handover List View */
            <View style={{ gap: 12 }}>
              {canManageActive && !isOfflineOrReadOnly ? (
                <PrimaryButton
                  label={t('teamwork.punchHandover.handover.action.new')}
                  onPress={openCreateHandoverForm}
                />
              ) : null}

              <View style={styles.actionsRow}>
                {HANDOVER_STATUS_FILTERS.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={
                      st === 'all'
                        ? t('teamwork.punchHandover.filter.all')
                        : t(handoverStatusLabelKey(st))
                    }
                    selected={handoverStatusFilter === st}
                    onPress={() => setHandoverStatusFilter(st)}
                  />
                ))}
              </View>

              {handoversError ? (
                <Banner tone="danger">
                  <Body tone="danger">{handoversError}</Body>
                </Banner>
              ) : null}

              {loadingHandovers && handovers.length === 0 ? (
                <View style={{ alignItems: 'center', paddingVertical: 20, gap: 8 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.punchHandover.loading')}
                  </Text>
                </View>
              ) : handovers.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('teamwork.punchHandover.handover.emptyTitle')}
                  </Text>
                  <Body tone="muted">
                    {handoverStatusFilter !== 'all'
                      ? t('teamwork.punchHandover.handover.emptyFilter')
                      : t('teamwork.punchHandover.handover.emptyBody')}
                  </Body>
                </View>
              ) : (
                <View style={{ gap: 10 }}>
                  <SectionHeading>
                    {t('teamwork.punchHandover.handover.listHeading', {
                      count: String(handovers.length),
                    })}
                  </SectionHeading>
                  {handovers.map((h) => (
                    <Pressable
                      key={h.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('teamwork.punchHandover.handover.selectA11y', {
                        number: h.handoverNumber,
                        title: h.title,
                      })}
                      onPress={() => setSelectedHandoverId(h.id)}
                      style={[
                        styles.card,
                        {
                          minHeight: 48,
                          backgroundColor: palette.surface,
                          borderColor: palette.border,
                        },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(handoverStatusLabelKey(h.status))}
                          tone={handoverStatusTone(h.status)}
                        />
                        {h.portalVisible ? (
                          <Badge
                            label={t('teamwork.punchHandover.handover.portalVisibleBadge')}
                            tone="info"
                          />
                        ) : null}
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${h.handoverNumber}] ${h.title}`}
                      </Text>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('teamwork.punchHandover.handover.dateMeta', {
                          date: formatDateShort(h.handoverDate, locale),
                        })}
                      </Text>
                      {h.clientName ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.punchHandover.handover.clientMeta', {
                            name: h.clientName,
                          })}
                        </Text>
                      ) : null}
                      {h.signedByClientName ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.punchHandover.handover.signedByMeta', {
                            name: h.signedByClientName,
                          })}
                        </Text>
                      ) : null}
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
          )
        )}

        {/* Click-Only Metered @Vy Handover Readiness Advisor (hidden for viewers) */}
        <PunchHandoverAdvisorCard
          client={client}
          projectId={projectId}
          scopeKey={scopeKey}
          selectedPunchItemId={selectedPunchId}
          selectedHandoverId={selectedHandoverId}
          canUse={canUseAdvisor}
          canManage={effectiveCanManage}
          isArchived={isArchived}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          locale={locale}
          gmName={gmName}
          crypto={crypto}
          idempotencyStore={idempotencyStore}
          sharePort={sharePort}
          isScopeStillActive={() => canStillApply()}
          onNeedsMfa={() => setNeedsMfa(true)}
          onKernelError={(err) => onKernelErrorRef.current?.(err)}
          onReload={() => {
            void loadPunchList({ isRefresh: true });
            void loadHandovers({ isRefresh: true });
          }}
        />
      </ScrollView>

      {/* ===================== PUNCH CREATE / EDIT MODAL ===================== */}
      <Modal
        visible={punchFormOpen}
        animationType="slide"
        onRequestClose={closePunchForm}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <View style={styles.row}>
                <Title>
                  {punchFormMode === 'edit'
                    ? t('teamwork.punchHandover.punch.form.editTitle')
                    : punchFormMode === 'edit-queued'
                      ? t('teamwork.punchHandover.punch.form.editQueuedTitle')
                      : t('teamwork.punchHandover.punch.form.createTitle')}
                </Title>
                <SecondaryButton
                  label={t('teamwork.punchHandover.action.cancel')}
                  onPress={closePunchForm}
                />
              </View>

              {punchFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{punchFormError}</Body>
                  {punchFormStale ? (
                    <SecondaryButton
                      label={t('teamwork.punchHandover.action.reloadLatest')}
                      onPress={() => void handleReloadLatestForPunchEdit()}
                    />
                  ) : null}
                </Banner>
              ) : null}

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.titleLabel')}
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
                value={punchTitle}
                onChangeText={setPunchTitle}
                placeholder={t('teamwork.punchHandover.punch.form.titlePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={PUNCH_ITEM_TITLE_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.codeLabel')}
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
                value={punchCode}
                onChangeText={setPunchCode}
                placeholder={t('teamwork.punchHandover.punch.form.codePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={PUNCH_ITEM_CODE_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.severityLabel')}
              </Text>
              {punchFormMode === 'edit' &&
              !canDowngradeCriticalSeverity(
                { severity: editPunchOriginalSeverity },
                { canManage: effectiveCanManage, projectStatus },
              ) ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.punchHandover.punch.form.criticalDowngradeHint')}
                </Text>
              ) : null}
              <View style={styles.actionsRow}>
                {PUNCH_ITEM_SEVERITIES.map((sev) => {
                  const lockedDowngrade =
                    punchFormMode === 'edit' &&
                    editPunchOriginalSeverity === 'critical' &&
                    sev !== 'critical' &&
                    !canDowngradeCriticalSeverity(
                      { severity: editPunchOriginalSeverity },
                      { canManage: effectiveCanManage, projectStatus },
                    );
                  return (
                    <ChoiceChip
                      key={sev}
                      label={t(punchSeverityLabelKey(sev))}
                      selected={punchSeverity === sev}
                      disabled={lockedDowngrade}
                      onPress={() => setPunchSeverity(sev)}
                    />
                  );
                })}
              </View>

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.locationLabel')}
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
                value={punchLocation}
                onChangeText={setPunchLocation}
                placeholder={t('teamwork.punchHandover.punch.form.locationPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={PUNCH_ITEM_LOCATION_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.dueDateLabel')}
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
                value={punchDueDate}
                onChangeText={setPunchDueDate}
                placeholder={todayIso}
                placeholderTextColor={palette.muted}
                maxLength={10}
              />

              {members.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.punchHandover.punch.form.assigneeLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.punchHandover.punch.form.noAssignee')}
                      selected={punchAssigneeId === null}
                      onPress={() => setPunchAssigneeId(null)}
                    />
                    {members.map((m) => (
                      <ChoiceChip
                        key={m.userId}
                        label={m.displayName}
                        selected={punchAssigneeId === m.userId}
                        onPress={() => setPunchAssigneeId(m.userId)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              {subcontracts.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.punchHandover.punch.form.subcontractLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.punchHandover.punch.form.noSubcontract')}
                      selected={punchSubcontractId === null}
                      onPress={() => setPunchSubcontractId(null)}
                    />
                    {subcontracts.map((s) => (
                      <ChoiceChip
                        key={s.id}
                        label={`[${s.code}] ${s.title}`}
                        selected={punchSubcontractId === s.id}
                        onPress={() => setPunchSubcontractId(s.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              {tasks.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.punchHandover.punch.form.taskLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.punchHandover.punch.form.noTask')}
                      selected={punchTaskId === null}
                      onPress={() => setPunchTaskId(null)}
                    />
                    {tasks.slice(0, 12).map((tk) => (
                      <ChoiceChip
                        key={tk.id}
                        label={tk.title}
                        selected={punchTaskId === tk.id}
                        onPress={() => setPunchTaskId(tk.id)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.punch.form.descriptionLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  {
                    minHeight: 80,
                    color: palette.text,
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                  },
                ]}
                value={punchDescription}
                onChangeText={setPunchDescription}
                placeholder={t('teamwork.punchHandover.punch.form.descriptionPlaceholder')}
                placeholderTextColor={palette.muted}
                multiline
                maxLength={PUNCH_ITEM_DESCRIPTION_MAX}
              />

              {punchFormMode === 'edit' ? (
                <>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.punchHandover.punch.form.resolutionNoteLabel')}
                  </Text>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        minHeight: 72,
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                      },
                    ]}
                    value={punchResolutionNote}
                    onChangeText={setPunchResolutionNote}
                    placeholder={t('teamwork.punchHandover.punch.form.resolutionNotePlaceholder')}
                    placeholderTextColor={palette.muted}
                    multiline
                    maxLength={PUNCH_ITEM_RESOLUTION_NOTE_MAX}
                  />
                </>
              ) : null}

              {/* Attach site photos when logging a new snag (online or offline queue) */}
              {punchFormMode === 'create' ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.punchHandover.punch.form.draftPhotosHeading', {
                      count: String(draftPhotos.length),
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.punchHandover.punch.form.draftPhotosHint')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {PUNCH_PHOTO_KINDS.map((kind) => (
                      <ChoiceChip
                        key={kind}
                        label={t(punchPhotoKindLabelKey(kind))}
                        selected={draftPhotoKind === kind}
                        onPress={() => setDraftPhotoKind(kind)}
                      />
                    ))}
                  </View>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                    value={draftPhotoCaption}
                    onChangeText={setDraftPhotoCaption}
                    placeholder={t('teamwork.punchHandover.photos.captionPlaceholder')}
                    placeholderTextColor={palette.muted}
                    maxLength={PUNCH_PHOTO_CAPTION_MAX}
                  />
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.punchHandover.photos.cameraBtn')}
                      onPress={() => void handlePickDraftPhoto('camera')}
                    />
                    <SecondaryButton
                      label={t('teamwork.punchHandover.photos.libraryBtn')}
                      onPress={() => void handlePickDraftPhoto('library')}
                    />
                  </View>
                  {draftPhotos.map((dp) => (
                    <View key={dp.localId} style={styles.row}>
                      <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
                        {`[${t(punchPhotoKindLabelKey(dp.kind))}] ${dp.asset.filename}`}
                      </Text>
                      <SecondaryButton
                        label={t('teamwork.punchHandover.punch.form.removeDraftPhoto')}
                        onPress={() =>
                          setDraftPhotos((prev) => prev.filter((x) => x.localId !== dp.localId))
                        }
                      />
                    </View>
                  ))}
                </View>
              ) : null}

              <PrimaryButton
                label={
                  punchFormMode === 'create'
                    ? isOfflineOrReadOnly
                      ? t('teamwork.punchHandover.action.saveOffline')
                      : t('teamwork.punchHandover.action.createOnline')
                    : t('teamwork.punchHandover.action.save')
                }
                busy={isAnyFormBusy}
                disabled={isAnyFormBusy}
                onPress={() => void handleSubmitPunchForm()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* ===================== PUNCH TRANSITION MODAL ===================== */}
      <Modal
        visible={transitionOpen}
        animationType="slide"
        onRequestClose={() => setTransitionOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.row}>
              <Title>
                {t('teamwork.punchHandover.punch.transition.title', {
                  code: selectedPunchDetail?.item.code ?? '',
                  status: t(punchStatusLabelKey(transitionTargetStatus)),
                })}
              </Title>
              <SecondaryButton
                label={t('teamwork.punchHandover.action.cancel')}
                onPress={() => setTransitionOpen(false)}
              />
            </View>

            {transitionError ? (
              <Banner tone="danger">
                <Body tone="danger">{transitionError}</Body>
                {transitionStale ? (
                  <SecondaryButton
                    label={t('teamwork.punchHandover.action.reloadLatest')}
                    onPress={() => void handleReloadLatestForTransition()}
                  />
                ) : null}
              </Banner>
            ) : null}

            <Text style={fieldLabelStyle}>
              {t('teamwork.punchHandover.punch.transition.noteLabel')}
            </Text>
            <TextInput
              style={[
                styles.input,
                {
                  minHeight: 88,
                  color: palette.text,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                },
              ]}
              value={transitionNote}
              onChangeText={setTransitionNote}
              placeholder={t('teamwork.punchHandover.punch.transition.notePlaceholder')}
              placeholderTextColor={palette.muted}
              multiline
              maxLength={PUNCH_ITEM_RESOLUTION_NOTE_MAX}
            />

            <PrimaryButton
              label={t('teamwork.punchHandover.punch.transition.confirmBtn')}
              busy={
                selectedPunchDetail !== null &&
                busyKeys.has(
                  `punch:transition:${selectedPunchDetail.item.id}:${transitionTargetStatus}`,
                )
              }
              disabled={
                selectedPunchDetail !== null &&
                busyKeys.has(
                  `punch:transition:${selectedPunchDetail.item.id}:${transitionTargetStatus}`,
                )
              }
              onPress={() => void handleConfirmTransition()}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>

      {/* ===================== HANDOVER CREATE / EDIT MODAL ===================== */}
      <Modal
        visible={handoverFormOpen}
        animationType="slide"
        onRequestClose={() => setHandoverFormOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <View style={styles.row}>
                <Title>
                  {handoverFormMode === 'edit'
                    ? t('teamwork.punchHandover.handover.form.editTitle')
                    : t('teamwork.punchHandover.handover.form.createTitle')}
                </Title>
                <SecondaryButton
                  label={t('teamwork.punchHandover.action.cancel')}
                  onPress={() => setHandoverFormOpen(false)}
                />
              </View>

              {handoverFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{handoverFormError}</Body>
                  {handoverFormStale ? (
                    <SecondaryButton
                      label={t('teamwork.punchHandover.action.reloadLatest')}
                      onPress={() => void handleReloadLatestForHandoverEdit()}
                    />
                  ) : null}
                </Banner>
              ) : null}

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.titleLabel')}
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
                value={handoverTitle}
                onChangeText={setHandoverTitle}
                placeholder={t('teamwork.punchHandover.handover.form.titlePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={HANDOVER_TITLE_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.numberLabel')}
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
                value={handoverNumber}
                onChangeText={setHandoverNumber}
                placeholder={t('teamwork.punchHandover.handover.form.numberPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={HANDOVER_NUMBER_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.dateLabel')}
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
                value={handoverDate}
                onChangeText={setHandoverDate}
                placeholder={todayIso}
                placeholderTextColor={palette.muted}
                maxLength={10}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.clientNameLabel')}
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
                value={handoverClientName}
                onChangeText={setHandoverClientName}
                placeholder={t('teamwork.punchHandover.handover.form.clientNamePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={HANDOVER_CLIENT_NAME_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.clientContactLabel')}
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
                value={handoverClientContact}
                onChangeText={setHandoverClientContact}
                placeholder={t('teamwork.punchHandover.handover.form.clientContactPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={HANDOVER_CLIENT_CONTACT_MAX}
              />

              <Text style={fieldLabelStyle}>
                {t('teamwork.punchHandover.handover.form.scopeLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  {
                    minHeight: 88,
                    color: palette.text,
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                  },
                ]}
                value={handoverScopeSummary}
                onChangeText={setHandoverScopeSummary}
                placeholder={t('teamwork.punchHandover.handover.form.scopePlaceholder')}
                placeholderTextColor={palette.muted}
                multiline
                maxLength={HANDOVER_SCOPE_SUMMARY_MAX}
              />

              <CheckboxRow
                label={t('teamwork.punchHandover.handover.form.portalVisibleLabel')}
                checked={handoverPortalVisible}
                onToggle={() => setHandoverPortalVisible((v) => !v)}
              />

              <PrimaryButton
                label={t('teamwork.punchHandover.action.save')}
                busy={isHandoverFormBusy}
                disabled={isHandoverFormBusy}
                onPress={() => void handleSubmitHandoverForm()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* ===================== MARK HANDOVER READY MODAL ===================== */}
      <Modal
        visible={markReadyOpen}
        animationType="slide"
        onRequestClose={() => setMarkReadyOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.row}>
              <Title>{t('teamwork.punchHandover.handover.readyDialog.title')}</Title>
              <SecondaryButton
                label={t('teamwork.punchHandover.action.cancel')}
                onPress={() => setMarkReadyOpen(false)}
              />
            </View>

            <Body>
              {t('teamwork.punchHandover.handover.readyDialog.description', {
                title: selectedHandoverDetail?.handover.title ?? '',
              })}
            </Body>

            {openCriticalCount > 0 ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('teamwork.punchHandover.handover.openCriticalWarning', {
                    count: String(openCriticalCount),
                  })}
                </Body>
                <CheckboxRow
                  label={t('teamwork.punchHandover.handover.openCriticalAckCheckbox', {
                    count: String(openCriticalCount),
                  })}
                  checked={markReadyAckCritical}
                  onToggle={() => setMarkReadyAckCritical((v) => !v)}
                />
              </Banner>
            ) : null}

            {markReadyError ? (
              <Banner tone="danger">
                <Body tone="danger">{markReadyError}</Body>
                {markReadyStale && selectedHandoverDetail ? (
                  <SecondaryButton
                    label={t('teamwork.punchHandover.action.reloadLatest')}
                    onPress={() => {
                      setMarkReadyStale(false);
                      setMarkReadyError(null);
                      void loadHandoverDetail(selectedHandoverDetail.handover.id);
                    }}
                  />
                ) : null}
              </Banner>
            ) : null}

            <PrimaryButton
              label={t('teamwork.punchHandover.handover.readyDialog.confirmBtn')}
              busy={
                selectedHandoverDetail !== null &&
                busyKeys.has(`handover:ready:${selectedHandoverDetail.handover.id}`)
              }
              disabled={
                (openCriticalCount > 0 && !markReadyAckCritical) ||
                (selectedHandoverDetail !== null &&
                  busyKeys.has(`handover:ready:${selectedHandoverDetail.handover.id}`))
              }
              onPress={() => void handleConfirmMarkReady()}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>

      {/* ===================== SIGN HANDOVER MODAL ===================== */}
      <Modal
        visible={signOpen}
        animationType="slide"
        onRequestClose={() => setSignOpen(false)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.row}>
              <Title>{t('teamwork.punchHandover.handover.signDialog.title')}</Title>
              <SecondaryButton
                label={t('teamwork.punchHandover.action.cancel')}
                onPress={() => setSignOpen(false)}
              />
            </View>

            <Banner tone="info">
              <Body>{t('teamwork.punchHandover.handover.signDialog.humanNotice')}</Body>
            </Banner>

            <Text style={fieldLabelStyle}>
              {t('teamwork.punchHandover.handover.signDialog.signedByLabel')}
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
              value={signClientName}
              onChangeText={setSignClientName}
              placeholder={t('teamwork.punchHandover.handover.signDialog.signedByPlaceholder')}
              placeholderTextColor={palette.muted}
              maxLength={HANDOVER_SIGNED_BY_MAX}
            />

            {openCriticalCount > 0 ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('teamwork.punchHandover.handover.openCriticalWarning', {
                    count: String(openCriticalCount),
                  })}
                </Body>
                <CheckboxRow
                  label={t('teamwork.punchHandover.handover.openCriticalAckCheckbox', {
                    count: String(openCriticalCount),
                  })}
                  checked={signAckCritical}
                  onToggle={() => setSignAckCritical((v) => !v)}
                />
              </Banner>
            ) : null}

            {signError ? (
              <Banner tone="danger">
                <Body tone="danger">{signError}</Body>
                {signStale && selectedHandoverDetail ? (
                  <SecondaryButton
                    label={t('teamwork.punchHandover.action.reloadLatest')}
                    onPress={() => {
                      setSignStale(false);
                      setSignError(null);
                      void loadHandoverDetail(selectedHandoverDetail.handover.id);
                    }}
                  />
                ) : null}
              </Banner>
            ) : null}

            <PrimaryButton
              label={t('teamwork.punchHandover.handover.signDialog.confirmBtn')}
              busy={
                selectedHandoverDetail !== null &&
                busyKeys.has(`handover:sign:${selectedHandoverDetail.handover.id}`)
              }
              disabled={
                !signClientName.trim() ||
                (openCriticalCount > 0 && !signAckCritical) ||
                (selectedHandoverDetail !== null &&
                  busyKeys.has(`handover:sign:${selectedHandoverDetail.handover.id}`))
              }
              onPress={() => void handleConfirmSign()}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>

      {/* ===================== FULLSCREEN PHOTO PREVIEW MODAL ===================== */}
      <Modal
        visible={fullscreenPhoto !== null}
        animationType="fade"
        onRequestClose={() => setFullscreenPhoto(null)}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <View style={[styles.scrollContent, { flex: 1, gap: 12 }]}>
            <View style={styles.row}>
              {fullscreenPhoto ? (
                <Badge
                  label={t(punchPhotoKindLabelKey(fullscreenPhoto.kind))}
                  tone={punchPhotoKindTone(fullscreenPhoto.kind)}
                />
              ) : null}
              <SecondaryButton
                label={t('teamwork.punchHandover.photos.closeFullscreen')}
                onPress={() => setFullscreenPhoto(null)}
              />
            </View>
            {fullscreenPhoto && photoPreviews[fullscreenPhoto.id]?.dataUri ? (
              <Image
                source={{ uri: photoPreviews[fullscreenPhoto.id]!.dataUri! }}
                style={{ flex: 1, width: '100%', borderRadius: 8 }}
                resizeMode="contain"
              />
            ) : null}
            {fullscreenPhoto?.caption ? <Body>{fullscreenPhoto.caption}</Body> : null}
            {fullscreenPhoto ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {fullscreenPhoto.filename || fullscreenPhoto.id}
              </Text>
            ) : null}
          </View>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}
