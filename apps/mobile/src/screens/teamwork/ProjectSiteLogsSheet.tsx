// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Daily Site Logs, Offline Field Photo Queue & Click-Only @{gm} Weekly Progress Advisor Sheet
// (Wave 40A Slice 1, issue #12379):
// Offline-cached site logs list & detail with internal-only badges on blockers/safetyNotes,
// create/edit/publish(expectedUpdatedAt)/unpublish/delete, PNG/JPEG/WebP <= 10 MiB offline photo queue
// with reconnect/foreground auto-flush & 4xx stop, Before/After comparison + authenticated full-screen
// preview (zero URL tokens), and click-only metered @{gm} weekly progress advisor with copyable
// Client-Safe Update Draft and per-proposal one-tap human approval (hidden for viewer, read-only on archived).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Clipboard,
  Image,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import {
  deviceReceiptMedia,
  type CapturedReceiptAsset,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import {
  t,
  teamworkSiteLogPhotoController,
  teamworkSiteLogsCache,
} from '../../runtime.ts';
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
import {
  formatDateShort,
  formatDateTimeShort,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import { resolveDeviceTimeZone, todayIsoInTimeZone } from './model.ts';
import type { TeamworkQueueScope } from './offline-queue.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { formatBytesShort } from './proofs-model.ts';
import {
  MAX_SITE_LOG_PHOTO_CAPTION_LEN,
  MAX_SITE_LOG_PHOTOS_PER_LOG,
  SITE_LOG_PHOTO_KINDS,
  type QueuedSiteLogPhotoItem,
  type SiteLogPhotoUploadController,
} from './site-log-photo-queue.ts';
import {
  computeSiteLogSummaryFromItems,
  type CachedProjectSiteLogsSnapshot,
  type CachedSiteLogDetailSnapshot,
  type CachedSiteLogItem,
  type CachedSiteLogPhotoItem,
  type CachedSiteLogPhotoKind,
  type CachedSiteLogWeather,
  type TeamworkSiteLogsCache,
} from './site-logs-cache.ts';
import {
  MAX_SITE_LOG_BLOCKERS_LEN,
  MAX_SITE_LOG_SAFETY_NOTES_LEN,
  MAX_SITE_LOG_SUMMARY_LEN,
  MAX_SITE_LOG_TITLE_LEN,
  MAX_SITE_LOG_WORK_COMPLETED_LEN,
  SITE_LOG_ADVISOR_WINDOWS,
  SITE_LOG_WEATHERS,
  adviseProjectSiteLogsOnServer,
  buildSiteLogPhotoUpdatePatch,
  buildSiteLogProposalSignature,
  buildSiteLogUpdatePatch,
  canApplySiteLogProposal,
  canEditSiteLogItem,
  canManageSiteLogs,
  canShowSiteLogAdvisor,
  canWriteSiteLogs,
  createProjectSiteLogOnServer,
  createSiteLogAdvisorRequestFence,
  createSiteLogsActionLock,
  createSiteLogsSheetSessionController,
  deleteProjectSiteLogOnServer,
  deleteProjectSiteLogPhotoOnServer,
  evictSiteLogPreviewsOverBudget,
  fetchProjectSiteLogPhotoPreviewOnServer,
  filterProjectSiteLogs,
  hashSiteLogActionPayload,
  isProjectArchivedStatus,
  pairBeforeAfterPhotos,
  publishProjectSiteLogOnServer,
  selectPendingSiteLogPreviewIds,
  sharedSiteLogsIdempotencyStore,
  shouldRetainSiteLogIdempotencyKeyAfterError,
  siteLogAdvisorFallbackLabelKey,
  siteLogAdvisorFlagLabelKey,
  siteLogAdvisorPriorityLabelKey,
  siteLogAdvisorPriorityTone,
  siteLogAdvisorProposalKindLabelKey,
  siteLogPhotoKindLabelKey,
  siteLogPhotoKindTone,
  siteLogQueueErrorLabelKey,
  siteLogStatusLabelKey,
  siteLogStatusTone,
  siteLogWeatherLabelKey,
  siteLogWeatherTone,
  updateProjectSiteLogOnServer,
  updateProjectSiteLogPhotoOnServer,
  validateSiteLogCrewCount,
  validateSiteLogDate,
  validateSiteLogText,
  type ScopedSiteLogsIdempotencyStore,
  type SiteLogAdvisorApiResult,
  type SiteLogAdvisorTaskProposal,
  type SiteLogAdvisorWindowDays,
  type SiteLogFatalErrorSource,
  type SiteLogPreviewCacheEntry,
  type SiteLogProjectGenerationToken,
  type SiteLogStatusFilter,
  type SiteLogsActionOutcome,
  type SiteLogsClient,
} from './site-logs-model.ts';

export interface ProjectSiteLogsTarget {
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  canWrite: boolean;
  canAdvise?: boolean | undefined;
}

export interface ProjectSiteLogsSheetProps {
  client: SiteLogsClient;
  getAccessToken: () => Promise<string | null>;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManageFallback: boolean;
  canWriteFallback: boolean;
  canAdviseFallback?: boolean | undefined;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: RandomBytesPort;
  cache?: TeamworkSiteLogsCache;
  photoController?: SiteLogPhotoUploadController;
  idempotencyStore?: ScopedSiteLogsIdempotencyStore;
  mediaPort?: ReceiptMediaPort;
  sharePort?: SharePort;
  fetchFn?: typeof fetch;
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function mapEnqueueReasonToMessage(reason: string): string {
  switch (reason) {
    case 'unsupported_type':
      return t('teamwork.siteLogs.queue.errorUnsupported');
    case 'too_large':
      return t('teamwork.siteLogs.queue.errorTooLarge');
    case 'empty':
      return t('teamwork.siteLogs.queue.errorEmpty');
    case 'invalid_source':
      return t('teamwork.siteLogs.queue.errorInvalidSource');
    case 'photo_limit':
      return t('teamwork.siteLogs.queue.errorPhotoLimit');
    case 'queue_full':
      return t('teamwork.siteLogs.queue.errorQueueFull');
    default:
      return t('teamwork.siteLogs.error.generic');
  }
}

export function ProjectSiteLogsSheet(props: ProjectSiteLogsSheetProps) {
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
    canManageFallback,
    canWriteFallback,
    canAdviseFallback,
    locale,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    cache = teamworkSiteLogsCache,
    photoController = teamworkSiteLogPhotoController,
    idempotencyStore = sharedSiteLogsIdempotencyStore,
    mediaPort = deviceReceiptMedia,
    sharePort: providedSharePort,
    fetchFn,
    isScopeStillActive,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const fieldLabelStyle = useMemo(
    () => [styles.meta, { color: palette.text, fontWeight: '600' as const }],
    [palette.text],
  );
  const sharePort = useMemo(
    () =>
      providedSharePort ??
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [providedSharePort],
  );

  // Hold parent callbacks in refs so re-renders never abort or re-trigger fetches.
  const getAccessTokenRef = useRef(getAccessToken);
  getAccessTokenRef.current = getAccessToken;
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const fetchFnRef = useRef(fetchFn);
  fetchFnRef.current = fetchFn;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;

  const scopeKey = `${serverUrl}|${orgId ?? ''}|${orgSlug}|${userId ?? ''}|${projectId}`;
  // Lazy-init controllers once per mount (NEVER call fence.bind() during render, or every
  // re-render invalidates in-flight async loads).
  const [sheetController] = useState(() =>
    createSiteLogsSheetSessionController({
      isScopeStillActive: () => isScopeStillActiveRef.current?.() ?? true,
    }),
  );
  const [actionLock] = useState(() => createSiteLogsActionLock());
  const [advisorFence] = useState(() => createSiteLogAdvisorRequestFence());

  const cacheScope = useMemo(
    () => (orgId && userId ? { serverUrl, orgId, orgSlug, userId } : null),
    [serverUrl, orgId, orgSlug, userId],
  );
  const queueScope = useMemo<TeamworkQueueScope | null>(
    () => (orgId && userId ? { serverUrl, orgId, orgSlug, userId } : null),
    [serverUrl, orgId, orgSlug, userId],
  );

  const isArchived = isProjectArchivedStatus(projectStatus);
  const todayIso = useMemo(() => todayIsoInTimeZone(resolveDeviceTimeZone()), []);

  // List state
  const [snapshot, setSnapshot] = useState<CachedProjectSiteLogsSnapshot | null>(null);
  const snapshotRef = useRef<CachedProjectSiteLogsSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [statusFilter, setStatusFilter] = useState<SiteLogStatusFilter>('all');
  const [weatherFilter, setWeatherFilter] = useState<CachedSiteLogWeather | 'all'>('all');

  // Create form state
  const [createOpen, setCreateOpen] = useState(false);
  const [createDate, setCreateDate] = useState(todayIso);
  const [createTitle, setCreateTitle] = useState('');
  const [createWeather, setCreateWeather] = useState<CachedSiteLogWeather>('sunny');
  const [createCrew, setCreateCrew] = useState('0');
  const [createSummary, setCreateSummary] = useState('');
  const [createWorkCompleted, setCreateWorkCompleted] = useState('');
  const [createBlockers, setCreateBlockers] = useState('');
  const [createSafetyNotes, setCreateSafetyNotes] = useState('');
  const [creating, setCreating] = useState(false);

  // Detail state
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
  const selectedLogIdRef = useRef<string | null>(null);
  selectedLogIdRef.current = selectedLogId;
  const [detail, setDetail] = useState<CachedSiteLogDetailSnapshot | null>(null);
  const [detailIsLive, setDetailIsLive] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Edit form state
  const [editOpen, setEditOpen] = useState(false);
  const [editBaseline, setEditBaseline] = useState<CachedSiteLogItem | null>(null);
  const [editDate, setEditDate] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editWeather, setEditWeather] = useState<CachedSiteLogWeather>('sunny');
  const [editCrew, setEditCrew] = useState('0');
  const [editSummary, setEditSummary] = useState('');
  const [editWorkCompleted, setEditWorkCompleted] = useState('');
  const [editBlockers, setEditBlockers] = useState('');
  const [editSafetyNotes, setEditSafetyNotes] = useState('');
  const [editPortalVisible, setEditPortalVisible] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  // Publish / delete state
  const [publishPortalChecked, setPublishPortalChecked] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [deletingLog, setDeletingLog] = useState(false);

  // Photo upload, gallery & offline queue state
  const [queuedPhotos, setQueuedPhotos] = useState<QueuedSiteLogPhotoItem[]>([]);
  const [drainingQueue, setDrainingQueue] = useState(false);
  const [galleryMode, setGalleryMode] = useState<'all' | 'compare'>('all');
  const [uploadPhotoKind, setUploadPhotoKind] = useState<CachedSiteLogPhotoKind>('progress');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadPortalVisible, setUploadPortalVisible] = useState(false);
  const [enqueuingPhoto, setEnqueuingPhoto] = useState(false);
  const [editingPhotoId, setEditingPhotoId] = useState<string | null>(null);
  const [editPhotoBaseline, setEditPhotoBaseline] = useState<CachedSiteLogPhotoItem | null>(null);
  const [editPhotoCaption, setEditPhotoCaption] = useState('');
  const [editPhotoKind, setEditPhotoKind] = useState<CachedSiteLogPhotoKind>('progress');
  const [editPhotoPortal, setEditPhotoPortal] = useState(false);
  const [savingPhotoEdit, setSavingPhotoEdit] = useState(false);
  const [photoPreviews, setPhotoPreviews] = useState<Record<string, SiteLogPreviewCacheEntry>>({});
  const photoPreviewStateRef = useRef<Record<string, SiteLogPreviewCacheEntry>>({});
  photoPreviewStateRef.current = photoPreviews;
  const evictedPreviewIdsRef = useRef<Set<string>>(new Set());
  const lastTappedPreviewIdRef = useRef<string | null>(null);

  const wasOfflineRef = useRef(isOfflineOrReadOnly);
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);
  const [requestedPreviewIds, setRequestedPreviewIds] = useState<string[]>([]);
  const [fullscreenPhoto, setFullscreenPhoto] = useState<CachedSiteLogPhotoItem | null>(null);
  const fullscreenPhotoIdRef = useRef<string | null>(null);
  fullscreenPhotoIdRef.current = fullscreenPhoto?.id ?? null;

  // Click-only @{gm} Weekly Field Progress Advisor state
  const [advisorWindow, setAdvisorWindow] = useState<SiteLogAdvisorWindowDays>(7);
  const [advisorLoading, setAdvisorLoading] = useState(false);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [advisorResult, setAdvisorResult] = useState<SiteLogAdvisorApiResult | null>(null);
  const [appliedProposalSignatures, setAppliedProposalSignatures] = useState<string[]>([]);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);

  const isContextValid = useCallback(
    (token: SiteLogProjectGenerationToken | null): boolean =>
      sheetController.isContextValid(token),
    [sheetController],
  );

  const clearAllState = useCallback(() => {
    setSnapshot(null);
    setSelectedLogId(null);
    setDetail(null);
    setDetailIsLive(false);
    setDetailError(null);
    setCreateOpen(false);
    setCreating(false);
    setEditOpen(false);
    setEditBaseline(null);
    setSavingEdit(false);
    setPublishing(false);
    setDeletingLog(false);
    setEnqueuingPhoto(false);
    setEditingPhotoId(null);
    setEditPhotoBaseline(null);
    setSavingPhotoEdit(false);
    setDrainingQueue(false);
    setFullscreenPhoto(null);
    fullscreenPhotoIdRef.current = null;
    setPhotoPreviews({});
    photoPreviewStateRef.current = {};
    evictedPreviewIdsRef.current.clear();
    lastTappedPreviewIdRef.current = null;
    setRequestedPreviewIds([]);
    setAdvisorResult(null);
    setAdvisorLoading(false);
    setAdvisorError(null);
    setAppliedProposalSignatures([]);
    setApplyingProposalId(null);
    advisorFence.invalidate();
  }, [advisorFence]);

  // Re-bind generation fence & reset state whenever project/org/user scope changes.
  // Declared BEFORE load effects so active token is bound before loadList runs on mount.
  useEffect(() => {
    sheetController.bindScope(scopeKey, projectId);
    clearAllState();
    setErrorText(null);
    setAccessDenied(false);
    setNeedsMfa(false);
    setModuleDisabled(false);
    setFeedback(null);
    setStatusFilter('all');
    setWeatherFilter('all');
    setGalleryMode('all');
    setAdvisorWindow(7);
    return () => {
      sheetController.invalidate();
      advisorFence.invalidate();
    };
  }, [scopeKey, projectId, clearAllState, sheetController, advisorFence]);

  const canManageEffective = useMemo(
    () => (snapshot ? snapshot.canManage : canManageFallback),
    [snapshot, canManageFallback],
  );
  const canWriteEffective = useMemo(
    () => canWriteFallback || canManageEffective,
    [canWriteFallback, canManageEffective],
  );
  const canAdviseEffective = useMemo(
    () => (canAdviseFallback ?? canWriteEffective) || canManageEffective,
    [canAdviseFallback, canWriteEffective, canManageEffective],
  );
  const canCreateLog = canWriteSiteLogs(canWriteEffective, projectStatus) && !isOfflineOrReadOnly;
  const showAdvisor = canShowSiteLogAdvisor(canAdviseEffective, canManageEffective);
  const canApplyProposalEffective = canApplySiteLogProposal(
    canWriteEffective,
    canManageEffective,
    projectStatus,
  );

  const projectQueuedPhotos = useMemo(
    () => queuedPhotos.filter((item) => item.projectId === projectId),
    [queuedPhotos, projectId],
  );
  const activeLogQueuedPhotos = useMemo(
    () =>
      selectedLogId
        ? projectQueuedPhotos.filter((item) => item.siteLogId === selectedLogId)
        : [],
    [projectQueuedPhotos, selectedLogId],
  );

  const loadListRef = useRef<((options?: { silent?: boolean }) => Promise<void>) | null>(null);
  const loadDetailRef = useRef<
    ((siteLogId: string, options?: { silent?: boolean }) => Promise<void>) | null
  >(null);

  const applyFatalError = useCallback(
    async (
      outcome: Extract<SiteLogsActionOutcome<never>, { ok: false }>,
      source: SiteLogFatalErrorSource,
      token: SiteLogProjectGenerationToken | null,
      siteLogId?: string | null,
      photoId?: string | null,
    ): Promise<boolean> => {
      const resolution = await sheetController.resolveFatalError({
        outcome,
        source,
        token,
        cache,
        scope: { serverUrl, orgId, orgSlug, userId },
        projectId,
        siteLogId,
        photoId,
      });
      if (!resolution.handled) return false;
      if (resolution.action === 'stale') return true;
      if (resolution.action === 'mfa') {
        clearAllState();
        setNeedsMfa(true);
        return true;
      }
      if (resolution.action === 'refresh-permissions') {
        setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.forbidden') });
        void loadListRef.current?.({ silent: true });
        if (selectedLogIdRef.current) {
          void loadDetailRef.current?.(selectedLogIdRef.current, { silent: true });
        }
        return true;
      }
      if (resolution.action === 'drop-log') {
        if (resolution.siteLogId) {
          const droppedId = resolution.siteLogId;
          if (selectedLogIdRef.current === droppedId) {
            setSelectedLogId(null);
            setDetail(null);
            setDetailIsLive(false);
            setEditOpen(false);
          }
          setSnapshot((prev) => {
            if (!prev) return prev;
            const nextItems = prev.items.filter((it) => it.id !== droppedId);
            return {
              ...prev,
              items: nextItems,
              summary: prev.truncated ? prev.summary : computeSiteLogSummaryFromItems(nextItems),
            };
          });
        }
        setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.queue.errorNotFound') });
        return true;
      }
      if (resolution.action === 'drop-photo') {
        if (resolution.photoId) {
          const droppedPhotoId = resolution.photoId;
          setEditingPhotoId((cur) => (cur === droppedPhotoId ? null : cur));
          setEditPhotoBaseline((cur) => (cur?.id === droppedPhotoId ? null : cur));
          setFullscreenPhoto((cur) => (cur?.id === droppedPhotoId ? null : cur));
          setDetail((prev) => {
            if (!prev || (resolution.siteLogId && prev.siteLog.id !== resolution.siteLogId)) {
              return prev;
            }
            const nextPhotos = prev.siteLog.photos.filter((p) => p.id !== droppedPhotoId);
            if (nextPhotos.length === prev.siteLog.photos.length) return prev;
            return {
              ...prev,
              siteLog: {
                ...prev.siteLog,
                photos: nextPhotos,
              },
            };
          });
          setSnapshot((prev) => {
            if (!prev || !resolution.siteLogId) return prev;
            const nextItems = prev.items.map((it) => {
              if (it.id !== resolution.siteLogId) return it;
              const nextPhotos = it.photos.filter((p) => p.id !== droppedPhotoId);
              return { ...it, photos: nextPhotos };
            });
            return {
              ...prev,
              items: nextItems,
              summary: prev.truncated ? prev.summary : computeSiteLogSummaryFromItems(nextItems),
            };
          });
        }
        setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.error.conflict') });
        if (resolution.siteLogId) {
          void loadDetailRef.current?.(resolution.siteLogId, { silent: true });
        }
        return true;
      }

      // action === 'clear-all'
      clearAllState();
      if (resolution.kind === 'module-disabled') {
        setModuleDisabled(true);
      } else if (resolution.kind === 'auth') {
        // Session/org auth revocation is handled by onKernelError; clear state cleanly without
        // showing a misleading forbidden/access-denied card.
      } else if (resolution.kind === 'forbidden' || resolution.kind === 'not-found') {
        setAccessDenied(true);
        setErrorText(t('teamwork.siteLogs.error.forbidden'));
      }
      return true;
    },
    [cache, clearAllState, orgId, orgSlug, projectId, serverUrl, sheetController, userId],
  );

  const loadList = useCallback(
    async (options?: { silent?: boolean }) => {
      const token = sheetController.getActiveToken();
      await sheetController.loadList({
        token,
        silent: options?.silent,
        isOfflineOrReadOnly,
        client,
        cache,
        cacheScope,
        projectId,
        projectName,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
        onStart: (silent) => {
          if (!silent) setLoading(true);
          setErrorText(null);
          setAccessDenied(false);
          setNeedsMfa(false);
          setModuleDisabled(false);
        },
        onCachedSnapshot: (cached) => {
          setSnapshot((prev) => prev ?? cached);
        },
        onLiveSnapshot: (live) => {
          setSnapshot(live);
          setErrorText(null);
        },
        onFatal: (res) => applyFatalError(res, 'list', token),
        onError: () => {
          setErrorText(t('teamwork.siteLogs.loadError'));
        },
        onFinish: () => {
          setLoading(false);
          setRefreshing(false);
        },
      });
    },
    [
      applyFatalError,
      cache,
      cacheScope,
      client,
      isOfflineOrReadOnly,
      projectId,
      projectName,
      sheetController,
    ],
  );

  const loadDetail = useCallback(
    async (siteLogId: string, options?: { silent?: boolean }) => {
      const token = sheetController.getActiveToken();
      await sheetController.loadDetail({
        token,
        siteLogId,
        silent: options?.silent,
        isOfflineOrReadOnly,
        client,
        cache,
        cacheScope,
        projectId,
        getSelectedLogId: () => selectedLogIdRef.current,
        getCachedItem: (id) => {
          const item = snapshotRef.current?.items.find((it) => it.id === id) ?? null;
          if (!item) return null;
          return {
            item,
            savedAt: snapshotRef.current?.savedAt ?? Date.now(),
            canEdit: canWriteEffective,
            canManage: canManageEffective,
          };
        },
        onKernelError: (err) => onKernelErrorRef.current?.(err),
        onStart: (silent) => {
          if (!silent) setDetailLoading(true);
          setDetailError(null);
        },
        onCachedDetail: (cached) => {
          setDetail((prev) => (prev && prev.siteLog.id === siteLogId ? prev : cached));
        },
        onLiveDetail: (live) => {
          setDetail(live);
          setDetailIsLive(true);
          setDetailError(null);
          setSnapshot((prev) => {
            if (!prev) return prev;
            const exists = prev.items.some((it) => it.id === live.siteLog.id);
            const nextItems = exists
              ? prev.items.map((it) => (it.id === live.siteLog.id ? live.siteLog : it))
              : [live.siteLog, ...prev.items];
            return {
              ...prev,
              canManage: live.canManage,
              items: nextItems,
              summary: prev.truncated ? prev.summary : computeSiteLogSummaryFromItems(nextItems),
            };
          });
        },
        onFatal: (res, id) => applyFatalError(res, 'detail', token, id),
        onError: () => {
          setDetailError(t('teamwork.siteLogs.detailLoadError'));
        },
        onOfflineFinish: () => {
          setDetailIsLive(false);
          setDetailLoading(false);
        },
        onFinish: () => {
          setDetailLoading(false);
        },
      });
    },
    [
      applyFatalError,
      cache,
      cacheScope,
      canManageEffective,
      canWriteEffective,
      client,
      isOfflineOrReadOnly,
      projectId,
      sheetController,
    ],
  );

  // Keep refs in sync so applyFatalError can reconcile list/detail without circular deps
  loadListRef.current = loadList;
  loadDetailRef.current = loadDetail;

  // Initial load & parent refreshToken sync
  useEffect(() => {
    void loadList();
  }, [loadList, refreshToken]);

  // Reset per-log transient UI & memory-heavy photo previews ONLY when selectedLogId changes,
  // so connectivity transitions while editing never close the edit form or wipe field notes.
  useEffect(() => {
    setEditOpen(false);
    setEditBaseline(null);
    setEditingPhotoId(null);
    setEditPhotoBaseline(null);
    setFullscreenPhoto(null);
    setGalleryMode('all');
    setPublishPortalChecked(false);
    setUploadPortalVisible(false);
    setUploadCaption('');
    setUploadPhotoKind('progress');
    setPhotoPreviews({});
    photoPreviewStateRef.current = {};
    evictedPreviewIdsRef.current.clear();
    lastTappedPreviewIdRef.current = null;
    fullscreenPhotoIdRef.current = null;
    setRequestedPreviewIds([]);
    if (!selectedLogId) {
      setDetail(null);
      setDetailIsLive(false);
      setDetailError(null);
    }
  }, [selectedLogId]);

  // Reload active detail when selectedLogId or connectivity changes
  useEffect(() => {
    if (!selectedLogId) return;
    void loadDetail(selectedLogId);
  }, [selectedLogId, loadDetail]);

  // Subscribe to offline field photo queue updates & uploaded events
  useEffect(() => {
    if (!queueScope) {
      setQueuedPhotos([]);
      return;
    }
    const token = sheetController.getActiveToken();
    const refreshQueue = () => {
      void photoController.load(queueScope).then((items) => {
        if (isContextValid(token)) {
          setQueuedPhotos(items);
        }
      });
    };
    refreshQueue();
    const unsubQueue = photoController.subscribe(refreshQueue);
    const unsubUploaded = photoController.subscribeUploaded((event) => {
      if (!isContextValid(token) || event.projectId !== projectId) return;
      setFeedback({ tone: 'info', text: t('teamwork.siteLogs.photos.uploadedSuccess') });
      void loadList({ silent: true });
      if (selectedLogIdRef.current === event.siteLogId) {
        void loadDetail(event.siteLogId, { silent: true });
      }
    });
    return () => {
      unsubQueue();
      unsubUploaded();
    };
  }, [isContextValid, loadDetail, loadList, photoController, projectId, queueScope]);

  // Auto-flush offline photo queue when online/mounted or returning to foreground
  const flushPhotoQueue = useCallback(
    async (force: boolean, includeRetryableFailed = false) => {
      if (!queueScope || isOfflineOrReadOnly || isArchived) return;
      const token = sheetController.getActiveToken();
      if (force) setDrainingQueue(true);
      try {
        const res = await photoController.drain(queueScope, {
          force,
          includeRetryableFailed,
          isOffline: isOfflineOrReadOnly,
          isReadOnly: isOfflineOrReadOnly,
        });
        if (isContextValid(token)) {
          setQueuedPhotos(res.items);
        }
      } finally {
        if (force && isContextValid(token)) {
          setDrainingQueue(false);
        }
      }
    },
    [isArchived, isContextValid, isOfflineOrReadOnly, photoController, queueScope, sheetController],
  );

  useEffect(() => {
    if (isOfflineOrReadOnly) {
      wasOfflineRef.current = true;
      return;
    }
    const transitionedOnline = wasOfflineRef.current;
    wasOfflineRef.current = false;
    if (!isArchived && queueScope) {
      void flushPhotoQueue(transitionedOnline, true);
    }
  }, [flushPhotoQueue, isArchived, isOfflineOrReadOnly, queueScope]);

  // Schedule automatic backoff retry while online for transiently failed site log photos
  useEffect(() => {
    if (
      isOfflineOrReadOnly ||
      isArchived ||
      !queueScope ||
      drainingQueue ||
      photoController.getPausedReason(queueScope) !== null
    ) {
      return;
    }
    let earliestRetryAt: number | null = null;
    for (const item of projectQueuedPhotos) {
      if (!item.retryable || item.nextRetryAt === null) continue;
      if (item.status !== 'queued' && item.status !== 'failed') continue;
      if (earliestRetryAt === null || item.nextRetryAt < earliestRetryAt) {
        earliestRetryAt = item.nextRetryAt;
      }
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, earliestRetryAt - Date.now() + 50);
    const timer = setTimeout(() => {
      void flushPhotoQueue(false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [drainingQueue, flushPhotoQueue, isArchived, isOfflineOrReadOnly, projectQueuedPhotos, queueScope]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active' && !isOfflineOrReadOnly && !isArchived && queueScope) {
        void flushPhotoQueue(false, true);
      }
    });
    return () => sub.remove();
  }, [flushPhotoQueue, isArchived, isOfflineOrReadOnly, queueScope]);

  // Authenticated photo preview loader (Bearer + org header only, zero query tokens, abortable,
  // skips already-loaded and previously-evicted photos until tapped, pins tapped/fullscreen
  // photos first, caps concurrency to 3, enforces a 16 MiB decoded byte cache budget with LRU
  // eviction so 20 x 10 MiB photos never OOM low-end devices, and clears aborted loading flags)
  const activePhotos = useMemo(() => detail?.siteLog.photos ?? [], [detail?.siteLog.photos]);
  const previewCatalogKey = useMemo(
    () =>
      `${activePhotos.map((p) => `${p.id}:${p.sizeBytes}`).join(',')}|${requestedPreviewIds.join(',')}`,
    [activePhotos, requestedPreviewIds],
  );

  useEffect(() => {
    if (!selectedLogId || isOfflineOrReadOnly || activePhotos.length === 0) {
      return;
    }
    const pendingIds = selectPendingSiteLogPreviewIds({
      photos: activePhotos,
      currentMap: photoPreviewStateRef.current,
      requestedIds: requestedPreviewIds,
      evictedIds: evictedPreviewIdsRef.current,
      pinnedTappedId: lastTappedPreviewIdRef.current,
      pinnedFullscreenId: fullscreenPhotoIdRef.current,
    });
    if (pendingIds.length === 0) return;

    const token = sheetController.getActiveToken();
    const controller = new AbortController();
    const inFlightIds = new Set<string>();

    let cursor = 0;
    const maxConcurrency = Math.min(3, pendingIds.length);
    const runWorker = async () => {
      while (cursor < pendingIds.length && !controller.signal.aborted && isContextValid(token)) {
        const photoId = pendingIds[cursor]!;
        cursor += 1;
        const cur = photoPreviewStateRef.current[photoId];
        if (cur && (cur.data || cur.loading)) continue;

        inFlightIds.add(photoId);
        photoPreviewStateRef.current = {
          ...photoPreviewStateRef.current,
          [photoId]: { loading: true, error: false, data: null },
        };
        setPhotoPreviews((prev) => {
          const existing = prev[photoId];
          if (existing && (existing.data || existing.loading)) return prev;
          return {
            ...prev,
            [photoId]: { loading: true, error: false, data: null },
          };
        });

        const res = await fetchProjectSiteLogPhotoPreviewOnServer(
          {
            serverUrl,
            orgSlug,
            photoId,
            signal: controller.signal,
          },
          {
            fetchFn: fetchFnRef.current,
            getAccessToken: () => getAccessTokenRef.current(),
            onKernelError: (err) => onKernelErrorRef.current?.(err),
          },
        );
        inFlightIds.delete(photoId);
        if (controller.signal.aborted || !isContextValid(token)) return;
        if (!res.ok) {
          void applyFatalError(res, 'preview', token, selectedLogId);
          const errorEntry = { loading: false, error: true, data: null };
          photoPreviewStateRef.current = {
            ...photoPreviewStateRef.current,
            [photoId]: errorEntry,
          };
          setPhotoPreviews((prev) => ({
            ...prev,
            [photoId]: errorEntry,
          }));
          continue;
        }
        evictedPreviewIdsRef.current.delete(photoId);
        const refEvicted = evictSiteLogPreviewsOverBudget({
          currentMap: photoPreviewStateRef.current,
          justLoadedId: photoId,
          loadedData: res.value,
          pinnedTappedId: lastTappedPreviewIdRef.current,
          pinnedFullscreenId: fullscreenPhotoIdRef.current,
        });
        for (const evictedId of refEvicted.evictedIds) {
          evictedPreviewIdsRef.current.add(evictedId);
        }
        photoPreviewStateRef.current = refEvicted.next;
        setPhotoPreviews((prev) => {
          const stateEvicted = evictSiteLogPreviewsOverBudget({
            currentMap: prev,
            justLoadedId: photoId,
            loadedData: res.value,
            pinnedTappedId: lastTappedPreviewIdRef.current,
            pinnedFullscreenId: fullscreenPhotoIdRef.current,
          });
          for (const evictedId of stateEvicted.evictedIds) {
            evictedPreviewIdsRef.current.add(evictedId);
          }
          return stateEvicted.next;
        });
      }
    };

    for (let i = 0; i < maxConcurrency; i += 1) {
      void runWorker();
    }

    return () => {
      controller.abort();
      if (inFlightIds.size > 0) {
        const aborted = new Set(inFlightIds);
        const curRef = photoPreviewStateRef.current;
        let refChanged = false;
        const nextRef = { ...curRef };
        for (const id of aborted) {
          const entry = nextRef[id];
          if (entry && entry.loading && !entry.data) {
            delete nextRef[id];
            refChanged = true;
          }
        }
        if (refChanged) {
          photoPreviewStateRef.current = nextRef;
        }
        setPhotoPreviews((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const id of aborted) {
            const entry = next[id];
            if (entry && entry.loading && !entry.data) {
              delete next[id];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    };
  }, [
    activePhotos,
    applyFatalError,
    isContextValid,
    isOfflineOrReadOnly,
    orgSlug,
    previewCatalogKey,
    previewRetryNonce,
    requestedPreviewIds,
    selectedLogId,
    serverUrl,
    sheetController,
  ]);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    setPreviewRetryNonce((n) => n + 1);
    await loadList({ silent: true });
    if (selectedLogIdRef.current) {
      await loadDetail(selectedLogIdRef.current, { silent: true });
    }
    await flushPhotoQueue(false, true);
    setRefreshing(false);
  }, [flushPhotoQueue, loadDetail, loadList]);

  // ============================================================================
  // Site log CRUD & optimistic-concurrency publish/unpublish
  // ============================================================================

  const handleCreateSiteLog = useCallback(async () => {
    if (!canCreateLog) {
      setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.offlineWriteBlocked') });
      return;
    }
    const validDate = validateSiteLogDate(createDate);
    if (!validDate) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.dateInvalid') });
      return;
    }
    const titleCheck = validateSiteLogText(createTitle, MAX_SITE_LOG_TITLE_LEN, true);
    if (!titleCheck.ok) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.titleRequired') });
      return;
    }
    const crew = validateSiteLogCrewCount(createCrew);
    if (crew === null) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.crewInvalid') });
      return;
    }

    const token = sheetController.getActiveToken();
    await actionLock.run(async () => {
      setCreating(true);
      setFeedback(null);
      const createPayload = {
        projectId,
        logDate: validDate,
        title: titleCheck.value,
        weather: createWeather,
        crewCount: crew,
        summary: createSummary,
        workCompleted: createWorkCompleted,
        blockers: createBlockers,
        safetyNotes: createSafetyNotes,
        status: 'draft' as const,
        portalVisible: false,
      };
      const actionKey = `create:${projectId}:${hashSiteLogActionPayload(createPayload)}`;
      const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
      const startEpoch = cache.epoch();

      const res = await createProjectSiteLogOnServer(
        client,
        {
          ...createPayload,
          idempotencyKey,
        },
        (err) => onKernelErrorRef.current?.(err),
      );

      if (!isContextValid(token)) return;
      setCreating(false);

      if (!res.ok) {
        if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
          idempotencyStore.clearKey(scopeKey, actionKey);
        }
        const fatal = await applyFatalError(res, 'mutation', token);
        if (!fatal && isContextValid(token)) {
          const msg =
            res.code === 'PROJECT_SITE_LOG_DATE_EXISTS'
              ? t('teamwork.siteLogs.error.dateExists')
              : res.code === 'PROJECT_ARCHIVED'
                ? t('teamwork.siteLogs.error.archived')
                : t('teamwork.siteLogs.error.generic');
          setFeedback({ tone: 'danger', text: msg });
          if (res.kind === 'unknown') {
            void loadList({ silent: true });
          }
        }
        return;
      }

      idempotencyStore.clearKey(scopeKey, actionKey);
      sheetController.supersedeLoads();
      setLoading(false);
      setRefreshing(false);
      setDetailLoading(false);
      const created = res.value.siteLog;
      setCreateOpen(false);
      setCreateTitle('');
      setCreateSummary('');
      setCreateWorkCompleted('');
      setCreateBlockers('');
      setCreateSafetyNotes('');
      setCreateCrew('0');

      const hadSnapshot = snapshotRef.current !== null;
      const nextItems = [
        created,
        ...(snapshotRef.current?.items ?? []).filter((it) => it.id !== created.id),
      ];
      const nextSnapshot: CachedProjectSiteLogsSnapshot = {
        projectId,
        projectName,
        savedAt: Date.now(),
        canManage: canManageEffective,
        summary: res.value.summary,
        items: nextItems,
        truncated: hadSnapshot
          ? (snapshotRef.current?.truncated ?? false)
          : res.value.summary.totalLogs > nextItems.length,
      };
      setSnapshot(nextSnapshot);
      setSelectedLogId(created.id);
      setDetail({
        siteLog: created,
        canEdit: true,
        canManage: canManageEffective,
        savedAt: Date.now(),
      });
      setDetailIsLive(true);
      setFeedback({
        tone: 'info',
        text: t('teamwork.siteLogs.create.success', {
          date: formatDateShort(created.logDate, locale),
        }),
      });

      if (cacheScope && hadSnapshot) {
        await cache.saveProject(cacheScope, nextSnapshot, { expectedEpoch: startEpoch });
      }
      void loadList({ silent: true });
    });
  }, [
    applyFatalError,
    cache,
    cacheScope,
    canCreateLog,
    canManageEffective,
    client,
    createBlockers,
    createCrew,
    createDate,
    createSafetyNotes,
    createSummary,
    createTitle,
    createWeather,
    createWorkCompleted,
    crypto,
    idempotencyStore,
    isContextValid,
    loadList,
    locale,
    projectId,
    projectName,
    scopeKey,
  ]);

  const openEditForm = useCallback((log: CachedSiteLogItem) => {
    setEditBaseline(log);
    setEditDate(log.logDate);
    setEditTitle(log.title);
    setEditWeather(log.weather);
    setEditCrew(String(log.crewCount));
    setEditSummary(log.summary);
    setEditWorkCompleted(log.workCompleted);
    setEditBlockers(log.blockers);
    setEditSafetyNotes(log.safetyNotes);
    setEditPortalVisible(log.portalVisible);
    setEditOpen(true);
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editBaseline || !detail || isArchived) return;
    if (isOfflineOrReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.offlineWriteBlocked') });
      return;
    }
    const validDate = validateSiteLogDate(editDate);
    if (!validDate) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.dateInvalid') });
      return;
    }
    const titleCheck = validateSiteLogText(editTitle, MAX_SITE_LOG_TITLE_LEN, true);
    if (!titleCheck.ok) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.titleRequired') });
      return;
    }
    const crew = validateSiteLogCrewCount(editCrew);
    if (crew === null) {
      setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.form.crewInvalid') });
      return;
    }

    const { patch, hasChanges } = buildSiteLogUpdatePatch(
      editBaseline,
      {
        logDate: validDate,
        title: titleCheck.value,
        weather: editWeather,
        crewCount: crew,
        summary: editSummary,
        workCompleted: editWorkCompleted,
        blockers: editBlockers,
        safetyNotes: editSafetyNotes,
        portalVisible: editPortalVisible,
      },
      detail.canManage,
    );
    if (!hasChanges) {
      setFeedback({ tone: 'info', text: t('teamwork.siteLogs.edit.noChanges') });
      setEditOpen(false);
      return;
    }

    const token = sheetController.getActiveToken();
    const targetLogId = editBaseline.id;
    await actionLock.run(async () => {
      setSavingEdit(true);
      setFeedback(null);
      const actionKey = `update:${targetLogId}:${editBaseline.updatedAt}:${hashSiteLogActionPayload(patch)}`;
      const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
      const startEpoch = cache.epoch();

      const res = await updateProjectSiteLogOnServer(
        client,
        {
          projectId,
          siteLogId: targetLogId,
          ...patch,
          idempotencyKey,
        },
        (err) => onKernelErrorRef.current?.(err),
      );

      if (!isContextValid(token)) return;
      setSavingEdit(false);

      if (!res.ok) {
        if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
          idempotencyStore.clearKey(scopeKey, actionKey);
        }
        const fatal = await applyFatalError(res, 'mutation', token, targetLogId);
        if (!fatal && isContextValid(token)) {
          const msg =
            res.code === 'PROJECT_SITE_LOG_DATE_EXISTS'
              ? t('teamwork.siteLogs.error.dateExists')
              : res.code === 'PROJECT_ARCHIVED'
                ? t('teamwork.siteLogs.error.archived')
                : t('teamwork.siteLogs.error.generic');
          setFeedback({ tone: 'danger', text: msg });
        }
        return;
      }

      idempotencyStore.clearKey(scopeKey, actionKey);
      const updated = res.value.siteLog;
      const nextDetail: CachedSiteLogDetailSnapshot = {
        siteLog: updated,
        canEdit: detail.canEdit,
        canManage: detail.canManage,
        savedAt: Date.now(),
      };
      if (selectedLogIdRef.current === updated.id) {
        sheetController.supersedeLoads();
        setLoading(false);
        setRefreshing(false);
        setDetailLoading(false);
        setDetail(nextDetail);
        setDetailIsLive(true);
        setEditOpen(false);
        setEditBaseline(null);
      }
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              summary: res.value.summary,
              items: prev.items.map((it) => (it.id === updated.id ? updated : it)),
            }
          : prev,
      );
      setFeedback({ tone: 'info', text: t('teamwork.siteLogs.edit.success') });

      if (cacheScope) {
        await cache.saveSiteLogDetail(cacheScope, projectId, nextDetail, {
          expectedEpoch: startEpoch,
          summary: res.value.summary,
        });
      }
    });
  }, [
    applyFatalError,
    cache,
    cacheScope,
    client,
    crypto,
    detail,
    editBaseline,
    editBlockers,
    editCrew,
    editDate,
    editPortalVisible,
    editSafetyNotes,
    editSummary,
    editTitle,
    editWeather,
    editWorkCompleted,
    idempotencyStore,
    isArchived,
    isContextValid,
    isOfflineOrReadOnly,
    projectId,
    scopeKey,
  ]);

  const handlePublishToggle = useCallback(
    async (nextStatus: 'published' | 'draft') => {
      if (!detail || !detailIsLive || detailLoading || editOpen || isOfflineOrReadOnly || isArchived) {
        return;
      }
      const targetLog = detail.siteLog;
      const token = sheetController.getActiveToken();

      await actionLock.run(async () => {
        setPublishing(true);
        setFeedback(null);
        const nextPortalVisible = nextStatus === 'published' ? publishPortalChecked : false;
        const actionKey = `publish:${targetLog.id}:${nextStatus}:${nextPortalVisible}:${targetLog.updatedAt}`;
        const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
        const startEpoch = cache.epoch();

        const res = await publishProjectSiteLogOnServer(
          client,
          {
            projectId,
            siteLogId: targetLog.id,
            status: nextStatus,
            portalVisible: nextPortalVisible,
            expectedUpdatedAt: targetLog.updatedAt,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );

        if (!isContextValid(token)) return;
        setPublishing(false);

        if (!res.ok) {
          if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          const fatal = await applyFatalError(res, 'mutation', token, targetLog.id);
          if (!fatal && isContextValid(token)) {
            if (res.kind === 'conflict' && res.code === 'CONFLICT') {
              setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.publish.conflict') });
              if (selectedLogIdRef.current === targetLog.id) {
                void loadDetail(targetLog.id, { silent: true });
              }
            } else if (res.code === 'PROJECT_ARCHIVED') {
              setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.archived') });
            } else {
              setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.generic') });
            }
          }
          return;
        }

        idempotencyStore.clearKey(scopeKey, actionKey);
        const updated = res.value.siteLog;
        const nextDetail: CachedSiteLogDetailSnapshot = {
          siteLog: updated,
          canEdit: detail.canEdit,
          canManage: detail.canManage,
          savedAt: Date.now(),
        };
        if (selectedLogIdRef.current === updated.id) {
          sheetController.supersedeLoads();
          setLoading(false);
          setRefreshing(false);
          setDetailLoading(false);
          setDetail(nextDetail);
          setDetailIsLive(true);
          setEditBaseline((cur) =>
            cur && cur.id === updated.id
              ? {
                  ...cur,
                  status: updated.status,
                  portalVisible: updated.portalVisible,
                  updatedAt: updated.updatedAt,
                }
              : cur,
          );
          setEditPortalVisible(updated.portalVisible);
        }
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                summary: res.value.summary,
                items: prev.items.map((it) => (it.id === updated.id ? updated : it)),
              }
            : prev,
        );
        setFeedback({
          tone: 'info',
          text:
            nextStatus === 'published'
              ? t('teamwork.siteLogs.publish.success')
              : t('teamwork.siteLogs.unpublish.success'),
        });

        if (cacheScope) {
          await cache.saveSiteLogDetail(cacheScope, projectId, nextDetail, {
            expectedEpoch: startEpoch,
            summary: res.value.summary,
          });
        }
      });
    },
    [
      applyFatalError,
      cache,
      cacheScope,
      client,
      crypto,
      detail,
      detailIsLive,
      detailLoading,
      editOpen,
      idempotencyStore,
      isArchived,
      isContextValid,
      isOfflineOrReadOnly,
      loadDetail,
      projectId,
      publishPortalChecked,
      scopeKey,
    ],
  );

  const confirmDeleteSiteLog = useCallback(
    (log: CachedSiteLogItem) => {
      if (isOfflineOrReadOnly || isArchived) return;
      Alert.alert(
        t('teamwork.siteLogs.delete.confirmTitle', {
          date: formatDateShort(log.logDate, locale),
        }),
        t('teamwork.siteLogs.delete.confirmBody'),
        [
          { text: t('teamwork.siteLogs.create.cancel'), style: 'cancel' },
          {
            text: t('teamwork.siteLogs.delete.confirmAction'),
            style: 'destructive',
            onPress: () => {
              const token = sheetController.getActiveToken();
              void actionLock.run(async () => {
                setDeletingLog(true);
                const actionKey = `delete:${log.id}`;
                const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
                const res = await deleteProjectSiteLogOnServer(
                  client,
                  { projectId, siteLogId: log.id, idempotencyKey },
                  (err) => onKernelErrorRef.current?.(err),
                );
                if (!isContextValid(token)) return;
                setDeletingLog(false);

                if (!res.ok) {
                  if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
                    idempotencyStore.clearKey(scopeKey, actionKey);
                  }
                  const fatal = await applyFatalError(res, 'mutation', token, log.id);
                  if (!fatal && isContextValid(token)) {
                    setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.generic') });
                  }
                  return;
                }

                idempotencyStore.clearKey(scopeKey, actionKey);
                if (selectedLogIdRef.current === log.id) {
                  sheetController.supersedeLoads();
                  setLoading(false);
                  setRefreshing(false);
                  setDetailLoading(false);
                  setSelectedLogId(null);
                  setDetail(null);
                  setDetailIsLive(false);
                }
                setSnapshot((prev) =>
                  prev
                    ? {
                        ...prev,
                        summary: res.value.summary,
                        items: prev.items.filter((it) => it.id !== log.id),
                      }
                    : prev,
                );
                setFeedback({ tone: 'info', text: t('teamwork.siteLogs.delete.success') });
                if (cacheScope) {
                  await cache.removeSiteLog(cacheScope, projectId, log.id, {
                    summary: res.value.summary,
                  });
                }
              });
            },
          },
        ],
      );
    },
    [
      applyFatalError,
      cache,
      cacheScope,
      client,
      crypto,
      idempotencyStore,
      isArchived,
      isContextValid,
      isOfflineOrReadOnly,
      locale,
      projectId,
      scopeKey,
    ],
  );

  // ============================================================================
  // Field Photo Queueing, Editing & Deleting
  // ============================================================================

  const handleCaptureOrPickPhoto = useCallback(
    async (source: 'library' | 'camera') => {
      if (!detail || !queueScope || isArchived) return;
      const available =
        source === 'camera' ? mediaPort.isCameraAvailable() : mediaPort.isLibraryAvailable();
      if (!available) {
        setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.photos.mediaUnavailable') });
        return;
      }

      const existingCount = detail.siteLog.photos.length;
      const activeQueuedCount = activeLogQueuedPhotos.filter(
        (item) => !(item.status === 'failed' && !item.retryable),
      ).length;
      if (existingCount + activeQueuedCount >= MAX_SITE_LOG_PHOTOS_PER_LOG) {
        setFeedback({
          tone: 'warn',
          text: t('teamwork.siteLogs.photos.limitReached', {
            max: String(MAX_SITE_LOG_PHOTOS_PER_LOG),
          }),
        });
        return;
      }

      const token = sheetController.getActiveToken();
      setEnqueuingPhoto(true);
      setFeedback(null);
      try {
        const picked =
          source === 'camera'
            ? await mediaPort.capturePhoto()
            : await mediaPort.pickImage();
        if (!isContextValid(token)) return;
        if (picked.status === 'cancelled') return;
        if (picked.status === 'permission-denied') {
          setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.photos.permissionDenied') });
          return;
        }
        if (picked.status === 'unavailable' || picked.status === 'error') {
          setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.photos.mediaUnavailable') });
          return;
        }

        const asset: CapturedReceiptAsset = picked.asset;
        const queued = await photoController.enqueue(
          queueScope,
          {
            projectId,
            siteLogId: detail.siteLog.id,
            photoKind: uploadPhotoKind,
            caption: uploadCaption.trim(),
            portalVisible: detail.canManage && uploadPortalVisible,
            existingServerPhotoCount: existingCount,
            asset,
          },
          {
            isOffline: isOfflineOrReadOnly,
            isReadOnly: isOfflineOrReadOnly,
            autoDrain: !isOfflineOrReadOnly,
          },
        );
        if (!isContextValid(token)) return;

        if (!queued.ok) {
          setFeedback({ tone: 'danger', text: mapEnqueueReasonToMessage(queued.reason) });
          return;
        }
        setQueuedPhotos(queued.items);
        setUploadCaption('');
        setFeedback({ tone: 'info', text: t('teamwork.siteLogs.photos.queuedSuccess') });
      } finally {
        if (isContextValid(token)) {
          setEnqueuingPhoto(false);
        }
      }
    },
    [
      activeLogQueuedPhotos,
      detail,
      isArchived,
      isContextValid,
      isOfflineOrReadOnly,
      mediaPort,
      photoController,
      projectId,
      queueScope,
      sheetController,
      uploadCaption,
      uploadPhotoKind,
      uploadPortalVisible,
    ],
  );

  const handleSavePhotoEdit = useCallback(async () => {
    if (
      !detail ||
      !detailIsLive ||
      detailLoading ||
      !editingPhotoId ||
      !editPhotoBaseline ||
      isOfflineOrReadOnly ||
      isArchived
    ) {
      return;
    }
    const { patch: photoPatch, hasChanges } = buildSiteLogPhotoUpdatePatch(
      editPhotoBaseline,
      {
        photoKind: editPhotoKind,
        caption: editPhotoCaption,
        portalVisible: editPhotoPortal,
      },
      detail.canManage,
    );
    if (!hasChanges) {
      setEditingPhotoId(null);
      setEditPhotoBaseline(null);
      return;
    }

    const token = sheetController.getActiveToken();
    const logId = detail.siteLog.id;
    const targetPhotoId = editingPhotoId;

    await actionLock.run(async () => {
      setSavingPhotoEdit(true);
      const actionKey = `photo-update:${targetPhotoId}:${detail.siteLog.updatedAt}:${hashSiteLogActionPayload(photoPatch)}`;
      const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
      const res = await updateProjectSiteLogPhotoOnServer(
        client,
        {
          projectId,
          siteLogId: logId,
          photoId: targetPhotoId,
          ...photoPatch,
          idempotencyKey,
        },
        (err) => onKernelErrorRef.current?.(err),
      );
      if (!isContextValid(token)) return;
      setSavingPhotoEdit(false);

      if (!res.ok) {
        if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
          idempotencyStore.clearKey(scopeKey, actionKey);
        }
        const fatal = await applyFatalError(res, 'mutation', token, logId, targetPhotoId);
        if (!fatal && isContextValid(token)) {
          setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.generic') });
        }
        return;
      }

      idempotencyStore.clearKey(scopeKey, actionKey);
      setEditingPhotoId(null);
      setEditPhotoBaseline(null);
      setFeedback({ tone: 'info', text: t('teamwork.siteLogs.photos.updateSuccess') });
      if (selectedLogIdRef.current === logId) {
        void loadDetail(logId, { silent: true });
      }
    });
  }, [
    actionLock,
    applyFatalError,
    client,
    crypto,
    detail,
    detailIsLive,
    detailLoading,
    editPhotoBaseline,
    editPhotoCaption,
    editPhotoKind,
    editPhotoPortal,
    editingPhotoId,
    idempotencyStore,
    isArchived,
    isContextValid,
    isOfflineOrReadOnly,
    loadDetail,
    projectId,
    scopeKey,
    sheetController,
  ]);

  const confirmDeletePhoto = useCallback(
    (photo: CachedSiteLogPhotoItem) => {
      if (!detail || !detailIsLive || detailLoading || isOfflineOrReadOnly || isArchived) return;
      Alert.alert(
        t('teamwork.siteLogs.photos.deleteConfirmTitle'),
        t('teamwork.siteLogs.photos.deleteConfirmBody'),
        [
          { text: t('teamwork.siteLogs.create.cancel'), style: 'cancel' },
          {
            text: t('teamwork.siteLogs.photos.deletePhoto'),
            style: 'destructive',
            onPress: () => {
              const token = sheetController.getActiveToken();
              const logId = detail.siteLog.id;
              void actionLock.run(async () => {
                const actionKey = `photo-delete:${photo.id}`;
                const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
                const res = await deleteProjectSiteLogPhotoOnServer(
                  client,
                  { projectId, siteLogId: logId, photoId: photo.id, idempotencyKey },
                  (err) => onKernelErrorRef.current?.(err),
                );
                if (!isContextValid(token)) return;
                if (!res.ok) {
                  if (!shouldRetainSiteLogIdempotencyKeyAfterError(res.kind)) {
                    idempotencyStore.clearKey(scopeKey, actionKey);
                  }
                  const fatal = await applyFatalError(res, 'mutation', token, logId, photo.id);
                  if (!fatal && isContextValid(token)) {
                    setFeedback({ tone: 'danger', text: t('teamwork.siteLogs.error.generic') });
                  }
                  return;
                }
                idempotencyStore.clearKey(scopeKey, actionKey);
                if (fullscreenPhoto?.id === photo.id) setFullscreenPhoto(null);
                setFeedback({ tone: 'info', text: t('teamwork.siteLogs.photos.deleteSuccess') });
                if (selectedLogIdRef.current === logId) {
                  void loadDetail(logId, { silent: true });
                }
              });
            },
          },
        ],
      );
    },
    [
      applyFatalError,
      client,
      crypto,
      detail,
      detailIsLive,
      detailLoading,
      fullscreenPhoto?.id,
      idempotencyStore,
      isArchived,
      isContextValid,
      isOfflineOrReadOnly,
      loadDetail,
      projectId,
      scopeKey,
    ],
  );

  // ============================================================================
  // Click-Only @{gm} Weekly Field Progress Advisor (NEVER runs on mount)
  // ============================================================================

  const handleSelectAdvisorWindow = useCallback((nextWindow: SiteLogAdvisorWindowDays) => {
    setAdvisorWindow(nextWindow);
    setAdvisorLoading(false);
    setAdvisorError(null);
    advisorFence.invalidate();
  }, []);

  const handleRunVyAdvisor = useCallback(async () => {
    if (!showAdvisor || isOfflineOrReadOnly || advisorLoading) return;
    const token = sheetController.getActiveToken();
    const advScope = {
      orgId: orgId ?? orgSlug,
      projectId,
      windowDays: advisorWindow,
    };
    const seq = advisorFence.begin(advScope);
    setAdvisorLoading(true);
    setAdvisorError(null);

    const res = await adviseProjectSiteLogsOnServer(
      client,
      { projectId, windowDays: advisorWindow, locale },
      (err) => onKernelErrorRef.current?.(err),
    );
    if (!isContextValid(token) || !advisorFence.isCurrent(seq, advScope)) {
      return;
    }
    setAdvisorLoading(false);

    if (!res.ok) {
      const fatal = await applyFatalError(res, 'advisor', token);
      if (!fatal && isContextValid(token)) {
        setAdvisorError(t('teamwork.siteLogs.advisor.error', { gm: gmName }));
      }
      return;
    }

    setAdvisorResult(res.value);
    setAdvisorError(null);
  }, [
    advisorLoading,
    advisorWindow,
    applyFatalError,
    client,
    gmName,
    isContextValid,
    isOfflineOrReadOnly,
    locale,
    orgId,
    orgSlug,
    projectId,
    showAdvisor,
  ]);

  const handleCopyClientDraft = useCallback(async () => {
    if (!advisorResult?.clientUpdateDraft) return;
    const copied = await sharePort.copyText(advisorResult.clientUpdateDraft);
    setFeedback(
      copied
        ? { tone: 'info', text: t('teamwork.siteLogs.advisor.copiedDraft') }
        : { tone: 'warn', text: t('teamwork.siteLogs.advisor.copyUnavailable') },
    );
  }, [advisorResult?.clientUpdateDraft, sharePort]);

  const handleApplyProposal = useCallback(
    async (proposal: SiteLogAdvisorTaskProposal) => {
      if (!advisorResult || !canApplyProposalEffective || isOfflineOrReadOnly) return;
      const sig = buildSiteLogProposalSignature(proposal);
      if (appliedProposalSignatures.includes(sig)) return;

      const token = sheetController.getActiveToken();
      const expectedScope = {
        orgId: orgId ?? orgSlug,
        projectId: advisorResult.projectId,
        windowDays: advisorResult.windowDays,
      };
      if (expectedScope.projectId !== projectId) {
        setFeedback({ tone: 'warn', text: t('teamwork.siteLogs.advisor.staleError', { gm: gmName }) });
        return;
      }

      await actionLock.run(async () => {
        setApplyingProposalId(proposal.id);
        setFeedback(null);

        const outcome = await sheetController.applyAdvisorProposal({
          token,
          client,
          idempotencyStore,
          scopeKey,
          crypto,
          projectId,
          proposal,
          canApply: canApplyProposalEffective,
          isArchived,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
          onFatal: (res) => applyFatalError(res, 'mutation', token),
        });

        if (outcome.status === 'stale-context') return;
        setApplyingProposalId(null);

        if (outcome.status === 'stale-advisor') {
          if (outcome.clearAdvisorResult) {
            setAdvisorResult(null);
          }
          setFeedback({
            tone: 'warn',
            text: t('teamwork.siteLogs.advisor.staleError', { gm: gmName }),
          });
          if (outcome.reloadList) {
            void loadList({ silent: true });
          }
          return;
        }
        if (outcome.status === 'fatal') {
          return;
        }
        if (outcome.status === 'error') {
          setFeedback({
            tone: 'danger',
            text:
              outcome.code === 'PROJECT_ARCHIVED'
                ? t('teamwork.siteLogs.error.archived')
                : t('teamwork.siteLogs.error.generic'),
          });
          return;
        }

        setAppliedProposalSignatures((prev) => (prev.includes(sig) ? prev : [...prev, sig]));
        setFeedback({ tone: 'info', text: t('teamwork.siteLogs.advisor.applySuccess') });
        void loadList({ silent: true });
      });
    },
    [
      advisorResult,
      appliedProposalSignatures,
      applyFatalError,
      canApplyProposalEffective,
      client,
      crypto,
      gmName,
      idempotencyStore,
      isArchived,
      isContextValid,
      isOfflineOrReadOnly,
      loadList,
      orgId,
      orgSlug,
      projectId,
      scopeKey,
    ],
  );

  // ============================================================================
  // Derived list & comparison views
  // ============================================================================

  const allItems = useMemo(() => snapshot?.items ?? [], [snapshot]);
  const filteredItems = useMemo(
    () => filterProjectSiteLogs(allItems, statusFilter, weatherFilter),
    [allItems, statusFilter, weatherFilter],
  );
  const draftCount = useMemo(
    () => allItems.filter((it) => it.status === 'draft').length,
    [allItems],
  );
  const publishedCount = useMemo(
    () => allItems.filter((it) => it.status === 'published').length,
    [allItems],
  );
  const beforeAfterPairs = useMemo(() => pairBeforeAfterPhotos(activePhotos), [activePhotos]);

  // ============================================================================
  // Shared Queue Banner Renderer
  // ============================================================================

  function renderQueueBanner(items: readonly QueuedSiteLogPhotoItem[]) {
    if (items.length === 0) return null;
    const hasRetryable = items.some((i) => i.status === 'queued' || (i.status === 'failed' && i.retryable));
    return (
      <Banner tone="warn">
        <View style={{ gap: 8 }}>
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.siteLogs.queue.heading', { count: String(items.length) })}
            </Text>
          </View>
          <Body tone="muted">{t('teamwork.siteLogs.queue.autoFlushHint')}</Body>

          {items.map((item) => {
            const statusText =
              item.status === 'uploading'
                ? t('teamwork.siteLogs.queue.statusUploading')
                : item.status === 'failed'
                  ? item.retryable
                    ? t('teamwork.siteLogs.queue.statusFailedRetryable')
                    : t('teamwork.siteLogs.queue.statusFailedPermanent')
                  : t('teamwork.siteLogs.queue.statusQueued');
            const statusTone =
              item.status === 'failed'
                ? item.retryable
                  ? 'warn'
                  : 'danger'
                : 'info';
            return (
              <View
                key={item.id}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background },
                ]}
              >
                <View style={styles.actionsRow}>
                  <Badge
                    label={t(siteLogPhotoKindLabelKey(item.photoKind))}
                    tone={siteLogPhotoKindTone(item.photoKind)}
                  />
                  <Badge label={statusText} tone={statusTone} />
                </View>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {`${item.filename} · ${formatBytesShort(item.sizeBytes)}`}
                </Text>
                {item.lastErrorCode ? (
                  <Body tone={item.retryable ? 'warning' : 'danger'}>
                    {t(siteLogQueueErrorLabelKey(item.lastErrorCode))}
                  </Body>
                ) : null}
                <View style={styles.actionsRow}>
                  {item.status === 'failed' &&
                  item.retryable &&
                  queueScope &&
                  !isOfflineOrReadOnly &&
                  !isArchived ? (
                    <SecondaryButton
                      label={t('teamwork.siteLogs.queue.retryItem')}
                      onPress={() => {
                        const token = sheetController.getActiveToken();
                        void photoController
                          .retryItem(queueScope, item.id, {
                            isOffline: isOfflineOrReadOnly,
                            isReadOnly: isOfflineOrReadOnly,
                          })
                          .then((nextItems) => {
                            if (isContextValid(token)) setQueuedPhotos(nextItems);
                          });
                      }}
                    />
                  ) : null}
                  {queueScope && item.status !== 'uploading' ? (
                    <SecondaryButton
                      label={t('teamwork.siteLogs.queue.remove')}
                      onPress={() => {
                        const token = sheetController.getActiveToken();
                        void photoController
                          .removeItem(queueScope, item.id)
                          .then((nextItems) => {
                            if (isContextValid(token)) setQueuedPhotos(nextItems);
                          });
                      }}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}

          {hasRetryable && !isOfflineOrReadOnly && !isArchived ? (
            <SecondaryButton
              label={
                drainingQueue
                  ? t('teamwork.siteLogs.queue.retrying')
                  : t('teamwork.siteLogs.queue.retryNow')
              }
              busy={drainingQueue}
              onPress={() => void flushPhotoQueue(true)}
            />
          ) : null}
        </View>
      </Banner>
    );
  }

  function renderPhotoThumbnail(photo: CachedSiteLogPhotoItem, height: number) {
    const preview = photoPreviews[photo.id];
    if (isOfflineOrReadOnly) {
      return (
        <View
          style={{
            height,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: palette.border,
            backgroundColor: palette.background,
            alignItems: 'center',
            justifyContent: 'center',
            padding: 8,
          }}
        >
          <Body tone="muted">{t('teamwork.siteLogs.photos.previewOffline')}</Body>
        </View>
      );
    }
    if (preview?.data) {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={photo.caption || photo.filename}
          onPress={() => {
            fullscreenPhotoIdRef.current = photo.id;
            setFullscreenPhoto(photo);
          }}
          style={{ minHeight: 48 }}
        >
          <Image
            source={{ uri: preview.data.dataUri }}
            resizeMode="cover"
            style={{ width: '100%', height, borderRadius: 8 }}
          />
        </Pressable>
      );
    }
    if (preview?.error) {
      return (
        <View
          style={{
            height,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: palette.border,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            padding: 8,
          }}
        >
          <Body tone="danger">{t('teamwork.siteLogs.photos.previewError')}</Body>
          {!isOfflineOrReadOnly ? (
            <SecondaryButton
              label={t('teamwork.siteLogs.queue.retryItem')}
              onPress={() => {
                evictedPreviewIdsRef.current.delete(photo.id);
                lastTappedPreviewIdRef.current = photo.id;
                setRequestedPreviewIds((prev) =>
                  prev.includes(photo.id) ? prev : [...prev, photo.id],
                );
                setPreviewRetryNonce((n) => n + 1);
              }}
            />
          ) : null}
        </View>
      );
    }
    if (!preview) {
      return (
        <View
          style={{
            height,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: palette.border,
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            padding: 8,
          }}
        >
          <SecondaryButton
            label={t('teamwork.siteLogs.photos.loadPreview')}
            onPress={() => {
              evictedPreviewIdsRef.current.delete(photo.id);
              lastTappedPreviewIdRef.current = photo.id;
              setRequestedPreviewIds((prev) =>
                prev.includes(photo.id) ? prev : [...prev, photo.id],
              );
              setPreviewRetryNonce((n) => n + 1);
            }}
          />
        </View>
      );
    }
    return (
      <View
        style={{
          height,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: palette.border,
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
        }}
      >
        <ActivityIndicator />
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.siteLogs.photos.loadingPreview')}
        </Text>
      </View>
    );
  }

  // ============================================================================
  // Render: MFA / Module-off / Access-denied states
  // ============================================================================

  if (moduleDisabled) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        <SecondaryButton label={t('teamwork.siteLogs.back')} onPress={onBack} />
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.siteLogs.moduleOff')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  if (needsMfa) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        <SecondaryButton label={t('teamwork.siteLogs.back')} onPress={onBack} />
        <Banner tone="warn">
          <SectionHeading>{t('teamwork.siteLogs.mfaTitle')}</SectionHeading>
          <Body>{t('teamwork.siteLogs.mfaBody')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          {onVerifyMfa ? (
            <PrimaryButton
              label={t('teamwork.siteLogs.mfaButton')}
              busy={verifyingMfa}
              onPress={onVerifyMfa}
            />
          ) : null}
        </Banner>
      </ScrollView>
    );
  }

  // ============================================================================
  // Render: Detail View (when a site log is selected)
  // ============================================================================

  if (selectedLogId && detail) {
    const log = detail.siteLog;
    const canEditThisLog = canEditSiteLogItem(log, detail.canEdit, detail.canManage, projectStatus);
    const canManageThisLog = canManageSiteLogs(detail.canManage, projectStatus);
    const fullscreenPreview = fullscreenPhoto ? photoPreviews[fullscreenPhoto.id]?.data : null;

    return (
      <>
        <ScrollView
          style={[styles.scrollContainer, { backgroundColor: palette.background }]}
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
          }
        >
          <View style={styles.row}>
            <SecondaryButton
              label={t('teamwork.siteLogs.backToList')}
              onPress={() => setSelectedLogId(null)}
            />
          </View>

          {isArchived ? (
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.siteLogs.archivedBanner')}</Body>
            </Banner>
          ) : null}

          {!canWriteEffective ? (
            <Banner tone="info">
              <Body tone="muted">{t('teamwork.siteLogs.viewerBanner')}</Body>
            </Banner>
          ) : null}

          {isOfflineOrReadOnly ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('teamwork.siteLogs.offlineBanner', {
                  time: formatDateTimeShort(detail.savedAt, locale),
                })}
              </Body>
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

          {detailError ? (
            <Banner tone="danger">
              <Body tone="danger">{detailError}</Body>
              <SecondaryButton
                label={t('teamwork.siteLogs.retry')}
                onPress={() => void loadDetail(selectedLogId)}
              />
            </Banner>
          ) : null}

          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {formatDateShort(log.logDate, locale)}
            </Text>
            <Text style={[styles.title, { color: palette.text }]}>{log.title}</Text>
            <View style={styles.actionsRow}>
              <Badge label={t(siteLogStatusLabelKey(log.status))} tone={siteLogStatusTone(log.status)} />
              <Badge
                label={t(siteLogWeatherLabelKey(log.weather))}
                tone={siteLogWeatherTone(log.weather)}
              />
              <Badge
                label={t('teamwork.siteLogs.crewBadge', { count: String(log.crewCount) })}
                tone="info"
              />
              {log.portalVisible ? (
                <Badge label={t('teamwork.siteLogs.portalVisibleBadge')} tone="success" />
              ) : null}
            </View>

            {canEditThisLog && !isOfflineOrReadOnly ? (
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={t('teamwork.siteLogs.edit.open')}
                  disabled={!detailIsLive || detailLoading}
                  onPress={() => openEditForm(log)}
                />
                {canManageThisLog ? (
                  <DangerButton
                    label={t('teamwork.siteLogs.delete.button')}
                    busy={deletingLog}
                    disabled={!detailIsLive || detailLoading}
                    onPress={() => confirmDeleteSiteLog(log)}
                  />
                ) : null}
              </View>
            ) : null}
          </View>

          {/* Edit Form */}
          {editOpen && editBaseline ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.primary, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('teamwork.siteLogs.edit.title')}</SectionHeading>

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.dateLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.dateLabel')}
                value={editDate}
                onChangeText={setEditDate}
                placeholder={t('teamwork.siteLogs.form.datePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.titleLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.titleLabel')}
                value={editTitle}
                onChangeText={setEditTitle}
                maxLength={MAX_SITE_LOG_TITLE_LEN}
                placeholder={t('teamwork.siteLogs.form.titlePlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.weatherLabel')}</Text>
              <View style={styles.actionsRow}>
                {SITE_LOG_WEATHERS.map((w) => (
                  <ChoiceChip
                    key={w}
                    label={t(siteLogWeatherLabelKey(w))}
                    selected={editWeather === w}
                    onPress={() => setEditWeather(w)}
                  />
                ))}
              </View>

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.crewLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.crewLabel')}
                value={editCrew}
                onChangeText={setEditCrew}
                keyboardType="number-pad"
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.summaryLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.summaryLabel')}
                value={editSummary}
                onChangeText={setEditSummary}
                multiline
                maxLength={MAX_SITE_LOG_SUMMARY_LEN}
                placeholder={t('teamwork.siteLogs.form.summaryPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.workCompletedLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.workCompletedLabel')}
                value={editWorkCompleted}
                onChangeText={setEditWorkCompleted}
                multiline
                maxLength={MAX_SITE_LOG_WORK_COMPLETED_LEN}
                placeholder={t('teamwork.siteLogs.form.workCompletedPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.blockersLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.blockersLabel')}
                value={editBlockers}
                onChangeText={setEditBlockers}
                multiline
                maxLength={MAX_SITE_LOG_BLOCKERS_LEN}
                placeholder={t('teamwork.siteLogs.form.blockersPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
              />

              <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.safetyNotesLabel')}</Text>
              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.form.safetyNotesLabel')}
                value={editSafetyNotes}
                onChangeText={setEditSafetyNotes}
                multiline
                maxLength={MAX_SITE_LOG_SAFETY_NOTES_LEN}
                placeholder={t('teamwork.siteLogs.form.safetyNotesPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
              />

              {detail.canManage && log.status === 'published' ? (
                <CheckboxRow
                  label={t('teamwork.siteLogs.form.portalVisibleLabel')}
                  checked={editPortalVisible}
                  onToggle={() => setEditPortalVisible((v) => !v)}
                />
              ) : null}

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    savingEdit
                      ? t('teamwork.siteLogs.edit.submitting')
                      : t('teamwork.siteLogs.edit.submit')
                  }
                  busy={savingEdit}
                  disabled={savingEdit || isOfflineOrReadOnly || isArchived}
                  onPress={() => void handleSaveEdit()}
                />
                <SecondaryButton
                  label={t('teamwork.siteLogs.create.cancel')}
                  disabled={savingEdit}
                  onPress={() => setEditOpen(false)}
                />
              </View>
            </View>
          ) : null}

          {/* Optimistic-Concurrency Publish / Unpublish Bar */}
          {canManageThisLog && !isOfflineOrReadOnly ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              {log.status === 'draft' ? (
                <>
                  <CheckboxRow
                    label={t('teamwork.siteLogs.publish.portalCheckbox')}
                    checked={publishPortalChecked}
                    onToggle={() => setPublishPortalChecked((v) => !v)}
                  />
                  <PrimaryButton
                    label={
                      publishing
                        ? t('teamwork.siteLogs.publish.publishing')
                        : t('teamwork.siteLogs.publish.button')
                    }
                    busy={publishing}
                    disabled={!detailIsLive || detailLoading || editOpen}
                    onPress={() => void handlePublishToggle('published')}
                  />
                </>
              ) : (
                <SecondaryButton
                  label={
                    publishing
                      ? t('teamwork.siteLogs.unpublish.working')
                      : t('teamwork.siteLogs.unpublish.button')
                  }
                  busy={publishing}
                  disabled={!detailIsLive || detailLoading || editOpen}
                  onPress={() => void handlePublishToggle('draft')}
                />
              )}
            </View>
          ) : null}

          {/* Structured Site Log Content */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>{t('teamwork.siteLogs.section.summary')}</SectionHeading>
            <Body tone={log.summary ? 'normal' : 'muted'}>
              {log.summary || t('teamwork.siteLogs.section.emptyField')}
            </Body>

            <SectionHeading>{t('teamwork.siteLogs.section.workCompleted')}</SectionHeading>
            <Body tone={log.workCompleted ? 'normal' : 'muted'}>
              {log.workCompleted || t('teamwork.siteLogs.section.emptyField')}
            </Body>
          </View>

          {/* Strictly Internal-Only Blockers & Safety Notes */}
          <View
            style={[
              styles.card,
              { borderColor: palette.warning, backgroundColor: palette.surface },
            ]}
          >
            <View style={styles.actionsRow}>
              <Badge label={t('teamwork.siteLogs.internalOnlyBadge')} tone="warn" />
            </View>
            <Body tone="muted">{t('teamwork.siteLogs.section.internalNotice')}</Body>

            <SectionHeading>{t('teamwork.siteLogs.section.blockers')}</SectionHeading>
            <Body tone={log.blockers ? 'normal' : 'muted'}>
              {log.blockers || t('teamwork.siteLogs.section.emptyField')}
            </Body>

            <SectionHeading>{t('teamwork.siteLogs.section.safetyNotes')}</SectionHeading>
            <Body tone={log.safetyNotes ? 'normal' : 'muted'}>
              {log.safetyNotes || t('teamwork.siteLogs.section.emptyField')}
            </Body>
          </View>

          {/* Offline Field Photo Queue Banner for this log */}
          {renderQueueBanner(activeLogQueuedPhotos)}

          {/* Field Photo Uploader (supports offline queuing!) */}
          {canEditThisLog ? (
            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface },
              ]}
            >
              <SectionHeading>{t('teamwork.siteLogs.photos.uploadHeading')}</SectionHeading>
              <Body tone="muted">{t('teamwork.siteLogs.photos.exifNotice')}</Body>

              <View style={styles.actionsRow}>
                {SITE_LOG_PHOTO_KINDS.map((kind) => (
                  <ChoiceChip
                    key={kind}
                    label={t(siteLogPhotoKindLabelKey(kind))}
                    selected={uploadPhotoKind === kind}
                    onPress={() => setUploadPhotoKind(kind)}
                  />
                ))}
              </View>

              <TextInput
                accessibilityLabel={t('teamwork.siteLogs.photos.captionPlaceholder')}
                value={uploadCaption}
                onChangeText={setUploadCaption}
                maxLength={MAX_SITE_LOG_PHOTO_CAPTION_LEN}
                placeholder={t('teamwork.siteLogs.photos.captionPlaceholder')}
                placeholderTextColor={palette.muted}
                style={[styles.input, { color: palette.text, borderColor: palette.border }]}
              />

              {detail.canManage ? (
                <CheckboxRow
                  label={t('teamwork.siteLogs.photos.portalToggle')}
                  checked={uploadPortalVisible}
                  onToggle={() => setUploadPortalVisible((v) => !v)}
                />
              ) : null}

              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={t('teamwork.siteLogs.photos.pickPhoto')}
                  busy={enqueuingPhoto}
                  onPress={() => void handleCaptureOrPickPhoto('library')}
                />
                <SecondaryButton
                  label={t('teamwork.siteLogs.photos.capturePhoto')}
                  busy={enqueuingPhoto}
                  onPress={() => void handleCaptureOrPickPhoto('camera')}
                />
              </View>
            </View>
          ) : null}

          {/* Field Photos Gallery + Before/After Comparison Toggle */}
          <View
            style={[
              styles.card,
              { borderColor: palette.border, backgroundColor: palette.surface },
            ]}
          >
            <SectionHeading>
              {t('teamwork.siteLogs.photos.heading', {
                count: String(activePhotos.length),
                max: String(MAX_SITE_LOG_PHOTOS_PER_LOG),
              })}
            </SectionHeading>

            <View style={styles.actionsRow}>
              <ChoiceChip
                label={t('teamwork.siteLogs.photos.viewAll')}
                selected={galleryMode === 'all'}
                onPress={() => setGalleryMode('all')}
              />
              <ChoiceChip
                label={t('teamwork.siteLogs.photos.viewCompare')}
                selected={galleryMode === 'compare'}
                onPress={() => setGalleryMode('compare')}
              />
            </View>

            {activePhotos.length === 0 ? (
              <Body tone="muted">{t('teamwork.siteLogs.photos.empty')}</Body>
            ) : galleryMode === 'compare' ? (
              beforeAfterPairs.length === 0 ? (
                <Body tone="muted">{t('teamwork.siteLogs.photos.compareEmpty')}</Body>
              ) : (
                beforeAfterPairs.map((pair) => (
                  <View
                    key={pair.index}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                      {t('teamwork.siteLogs.photos.comparePairTitle', {
                        index: String(pair.index),
                      })}
                    </Text>
                    <View style={{ flexDirection: 'row', gap: 10 }}>
                      <View style={{ flex: 1, gap: 6 }}>
                        <Badge label={t('teamwork.siteLogs.photos.kind.before')} tone="info" />
                        {pair.before ? (
                          <>
                            {renderPhotoThumbnail(pair.before, 140)}
                            {pair.before.caption ? <Body>{pair.before.caption}</Body> : null}
                          </>
                        ) : (
                          <Body tone="muted">{t('teamwork.siteLogs.photos.compareMissingBefore')}</Body>
                        )}
                      </View>
                      <View style={{ flex: 1, gap: 6 }}>
                        <Badge label={t('teamwork.siteLogs.photos.kind.after')} tone="success" />
                        {pair.after ? (
                          <>
                            {renderPhotoThumbnail(pair.after, 140)}
                            {pair.after.caption ? <Body>{pair.after.caption}</Body> : null}
                          </>
                        ) : (
                          <Body tone="muted">{t('teamwork.siteLogs.photos.compareMissingAfter')}</Body>
                        )}
                      </View>
                    </View>
                  </View>
                ))
              )
            ) : (
              activePhotos.map((photo) => {
                const isEditingThis = editingPhotoId === photo.id;
                return (
                  <View
                    key={photo.id}
                    style={[
                      styles.card,
                      { borderColor: palette.border, backgroundColor: palette.background },
                    ]}
                  >
                    <View style={styles.actionsRow}>
                      <Badge
                        label={t(siteLogPhotoKindLabelKey(photo.photoKind))}
                        tone={siteLogPhotoKindTone(photo.photoKind)}
                      />
                      {photo.portalVisible ? (
                        <Badge label={t('teamwork.siteLogs.portalVisibleBadge')} tone="success" />
                      ) : null}
                    </View>

                    {renderPhotoThumbnail(photo, 180)}

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${photo.filename} · ${formatBytesShort(photo.sizeBytes)}`}
                    </Text>
                    {photo.caption ? <Body>{photo.caption}</Body> : null}

                    {isEditingThis ? (
                      <View style={{ gap: 8 }}>
                        <View style={styles.actionsRow}>
                          {SITE_LOG_PHOTO_KINDS.map((kind) => (
                            <ChoiceChip
                              key={kind}
                              label={t(siteLogPhotoKindLabelKey(kind))}
                              selected={editPhotoKind === kind}
                              onPress={() => setEditPhotoKind(kind)}
                            />
                          ))}
                        </View>
                        <TextInput
                          accessibilityLabel={t('teamwork.siteLogs.photos.captionPlaceholder')}
                          value={editPhotoCaption}
                          onChangeText={setEditPhotoCaption}
                          maxLength={MAX_SITE_LOG_PHOTO_CAPTION_LEN}
                          placeholder={t('teamwork.siteLogs.photos.captionPlaceholder')}
                          placeholderTextColor={palette.muted}
                          style={[styles.input, { color: palette.text, borderColor: palette.border }]}
                        />
                        {detail.canManage ? (
                          <CheckboxRow
                            label={t('teamwork.siteLogs.photos.portalToggle')}
                            checked={editPhotoPortal}
                            onToggle={() => setEditPhotoPortal((v) => !v)}
                          />
                        ) : null}
                        <View style={styles.actionsRow}>
                          <PrimaryButton
                            label={t('teamwork.siteLogs.photos.savePhoto')}
                            busy={savingPhotoEdit}
                            disabled={!detailIsLive || detailLoading}
                            onPress={() => void handleSavePhotoEdit()}
                          />
                          <SecondaryButton
                            label={t('teamwork.siteLogs.create.cancel')}
                            onPress={() => {
                              setEditingPhotoId(null);
                              setEditPhotoBaseline(null);
                            }}
                          />
                        </View>
                      </View>
                    ) : canEditThisLog && !isOfflineOrReadOnly ? (
                      <View style={styles.actionsRow}>
                        <SecondaryButton
                          label={t('teamwork.siteLogs.photos.editCaption')}
                          disabled={!detailIsLive || detailLoading}
                          onPress={() => {
                            if (!detailIsLive || detailLoading) return;
                            setEditingPhotoId(photo.id);
                            setEditPhotoBaseline(photo);
                            setEditPhotoCaption(photo.caption);
                            setEditPhotoKind(photo.photoKind);
                            setEditPhotoPortal(photo.portalVisible);
                          }}
                        />
                        <DangerButton
                          label={t('teamwork.siteLogs.photos.deletePhoto')}
                          disabled={!detailIsLive || detailLoading}
                          onPress={() => confirmDeletePhoto(photo)}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })
            )}
          </View>
        </ScrollView>

        {/* Full-screen Authenticated Photo Preview Modal */}
        <Modal
          visible={fullscreenPhoto !== null}
          animationType="fade"
          onRequestClose={() => setFullscreenPhoto(null)}
        >
          <View
            style={{
              flex: 1,
              backgroundColor: palette.background,
              padding: 16,
              justifyContent: 'space-between',
              gap: 12,
            }}
          >
            <View style={styles.row}>
              <SecondaryButton
                label={t('teamwork.siteLogs.photos.fullscreenClose')}
                onPress={() => setFullscreenPhoto(null)}
              />
              {fullscreenPhoto ? (
                <Badge
                  label={t(siteLogPhotoKindLabelKey(fullscreenPhoto.photoKind))}
                  tone={siteLogPhotoKindTone(fullscreenPhoto.photoKind)}
                />
              ) : null}
            </View>
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              {fullscreenPreview ? (
                <Image
                  source={{ uri: fullscreenPreview.dataUri }}
                  resizeMode="contain"
                  style={{ width: '100%', height: '100%' }}
                />
              ) : (
                <ActivityIndicator />
              )}
            </View>
            {fullscreenPhoto ? (
              <View style={{ gap: 4 }}>
                {fullscreenPhoto.caption ? <Body>{fullscreenPhoto.caption}</Body> : null}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.siteLogs.photos.exifNotice')}
                </Text>
              </View>
            ) : null}
          </View>
        </Modal>
      </>
    );
  }

  // ============================================================================
  // Render: List View + Click-Only @{gm} Weekly Progress Advisor
  // ============================================================================

  return (
    <ScrollView
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={() => void handleRefresh()} />
      }
    >
      <View style={styles.row}>
        <SecondaryButton label={t('teamwork.siteLogs.back')} onPress={onBack} />
        {canCreateLog ? (
          <PrimaryButton
            label={t('teamwork.siteLogs.create.open')}
            accessibilityLabel={t('teamwork.siteLogs.create.openA11y')}
            onPress={() => setCreateOpen((prev) => !prev)}
          />
        ) : null}
      </View>

      <View style={{ gap: 4 }}>
        <Text accessibilityRole="header" style={[styles.title, { color: palette.text }]}>
          {t('teamwork.siteLogs.title')}
        </Text>
        <Text style={[styles.meta, { color: palette.muted }]}>{projectName}</Text>
        <Body tone="muted">{t('teamwork.siteLogs.aiOffHint')}</Body>
      </View>

      {isArchived ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.siteLogs.archivedBanner')}</Body>
        </Banner>
      ) : null}

      {!canWriteEffective ? (
        <Banner tone="info">
          <Body tone="muted">{t('teamwork.siteLogs.viewerBanner')}</Body>
        </Banner>
      ) : null}

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.siteLogs.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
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

      {errorText ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
          {!accessDenied ? (
            <SecondaryButton label={t('teamwork.siteLogs.retry')} onPress={() => void loadList()} />
          ) : null}
        </Banner>
      ) : null}

      {/* Project-level Offline Photo Queue Banner */}
      {renderQueueBanner(projectQueuedPhotos)}

      {/* Create Daily Site Log Form */}
      {createOpen && canCreateLog ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.primary, backgroundColor: palette.surface },
          ]}
        >
          <SectionHeading>{t('teamwork.siteLogs.create.title')}</SectionHeading>

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.dateLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.dateLabel')}
            value={createDate}
            onChangeText={setCreateDate}
            placeholder={t('teamwork.siteLogs.form.datePlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.titleLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.titleLabel')}
            value={createTitle}
            onChangeText={setCreateTitle}
            maxLength={MAX_SITE_LOG_TITLE_LEN}
            placeholder={t('teamwork.siteLogs.form.titlePlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.weatherLabel')}</Text>
          <View style={styles.actionsRow}>
            {SITE_LOG_WEATHERS.map((w) => (
              <ChoiceChip
                key={w}
                label={t(siteLogWeatherLabelKey(w))}
                selected={createWeather === w}
                onPress={() => setCreateWeather(w)}
              />
            ))}
          </View>

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.crewLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.crewLabel')}
            value={createCrew}
            onChangeText={setCreateCrew}
            keyboardType="number-pad"
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.summaryLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.summaryLabel')}
            value={createSummary}
            onChangeText={setCreateSummary}
            multiline
            maxLength={MAX_SITE_LOG_SUMMARY_LEN}
            placeholder={t('teamwork.siteLogs.form.summaryPlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.workCompletedLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.workCompletedLabel')}
            value={createWorkCompleted}
            onChangeText={setCreateWorkCompleted}
            multiline
            maxLength={MAX_SITE_LOG_WORK_COMPLETED_LEN}
            placeholder={t('teamwork.siteLogs.form.workCompletedPlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.blockersLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.blockersLabel')}
            value={createBlockers}
            onChangeText={setCreateBlockers}
            multiline
            maxLength={MAX_SITE_LOG_BLOCKERS_LEN}
            placeholder={t('teamwork.siteLogs.form.blockersPlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
          />

          <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.form.safetyNotesLabel')}</Text>
          <TextInput
            accessibilityLabel={t('teamwork.siteLogs.form.safetyNotesLabel')}
            value={createSafetyNotes}
            onChangeText={setCreateSafetyNotes}
            multiline
            maxLength={MAX_SITE_LOG_SAFETY_NOTES_LEN}
            placeholder={t('teamwork.siteLogs.form.safetyNotesPlaceholder')}
            placeholderTextColor={palette.muted}
            style={[styles.input, { color: palette.text, borderColor: palette.border, minHeight: 72 }]}
          />

          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                creating
                  ? t('teamwork.siteLogs.create.submitting')
                  : t('teamwork.siteLogs.create.submit')
              }
              busy={creating}
              onPress={() => void handleCreateSiteLog()}
            />
            <SecondaryButton
              label={t('teamwork.siteLogs.create.cancel')}
              disabled={creating}
              onPress={() => setCreateOpen(false)}
            />
          </View>
        </View>
      ) : null}

      {/* Summary Strip */}
      {snapshot ? (
        <View style={styles.actionsRow}>
          <Badge
            label={t('teamwork.siteLogs.summary.total', {
              count: String(snapshot.summary.totalLogs),
            })}
            tone="info"
          />
          <Badge
            label={t('teamwork.siteLogs.summary.published', {
              count: String(snapshot.summary.publishedCount),
            })}
            tone="success"
          />
          <Badge
            label={t('teamwork.siteLogs.summary.portal', {
              count: String(snapshot.summary.portalVisibleCount),
            })}
            tone="info"
          />
          <Badge
            label={t('teamwork.siteLogs.summary.photos', {
              count: String(snapshot.summary.photoCount),
            })}
            tone="info"
          />
          {projectQueuedPhotos.length > 0 ? (
            <Badge
              label={t('teamwork.siteLogs.summary.queuedPhotos', {
                count: String(projectQueuedPhotos.length),
              })}
              tone="warn"
            />
          ) : null}
        </View>
      ) : null}

      {/* Filters */}
      <View style={{ gap: 8 }}>
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.siteLogs.filter.statusAll', { count: String(allItems.length) })}
            selected={statusFilter === 'all'}
            onPress={() => setStatusFilter('all')}
          />
          <ChoiceChip
            label={t('teamwork.siteLogs.filter.draft', { count: String(draftCount) })}
            selected={statusFilter === 'draft'}
            onPress={() => setStatusFilter('draft')}
          />
          <ChoiceChip
            label={t('teamwork.siteLogs.filter.published', { count: String(publishedCount) })}
            selected={statusFilter === 'published'}
            onPress={() => setStatusFilter('published')}
          />
        </View>
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={t('teamwork.siteLogs.filter.weatherAll')}
            selected={weatherFilter === 'all'}
            onPress={() => setWeatherFilter('all')}
          />
          {SITE_LOG_WEATHERS.map((w) => (
            <ChoiceChip
              key={w}
              label={t(siteLogWeatherLabelKey(w))}
              selected={weatherFilter === w}
              onPress={() => setWeatherFilter(w)}
            />
          ))}
        </View>
      </View>

      {/* Site Logs List */}
      {loading && !snapshot ? (
        <View style={{ paddingVertical: 24, alignItems: 'center' }}>
          <ActivityIndicator />
        </View>
      ) : filteredItems.length === 0 ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <SectionHeading>
            {allItems.length === 0
              ? t('teamwork.siteLogs.emptyTitle')
              : t('teamwork.siteLogs.emptyFilteredTitle')}
          </SectionHeading>
          <Body tone="muted">
            {allItems.length === 0
              ? t('teamwork.siteLogs.emptyBody')
              : t('teamwork.siteLogs.emptyFilteredBody')}
          </Body>
        </View>
      ) : (
        filteredItems.map((log) => {
          const queuedForThisLog = projectQueuedPhotos.filter((q) => q.siteLogId === log.id).length;
          return (
            <Pressable
              key={log.id}
              accessibilityRole="button"
              accessibilityLabel={t('teamwork.siteLogs.openLogA11y', {
                date: formatDateShort(log.logDate, locale),
                title: log.title,
              })}
              onPress={() => setSelectedLogId(log.id)}
              style={[
                styles.card,
                {
                  minHeight: 48,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {formatDateShort(log.logDate, locale)}
              </Text>
              <Text style={[styles.cardTitle, { color: palette.text }]}>{log.title}</Text>
              <View style={styles.actionsRow}>
                <Badge
                  label={t(siteLogStatusLabelKey(log.status))}
                  tone={siteLogStatusTone(log.status)}
                />
                <Badge
                  label={t(siteLogWeatherLabelKey(log.weather))}
                  tone={siteLogWeatherTone(log.weather)}
                />
                <Badge
                  label={t('teamwork.siteLogs.crewBadge', { count: String(log.crewCount) })}
                  tone="info"
                />
                <Badge
                  label={t('teamwork.siteLogs.photoCountBadge', {
                    count: String(log.photos.length),
                  })}
                  tone="info"
                />
                {log.portalVisible ? (
                  <Badge label={t('teamwork.siteLogs.portalVisibleBadge')} tone="success" />
                ) : null}
                {queuedForThisLog > 0 ? (
                  <Badge
                    label={t('teamwork.siteLogs.queuedCountBadge', {
                      count: String(queuedForThisLog),
                    })}
                    tone="warn"
                  />
                ) : null}
              </View>
              {log.summary ? (
                <Text numberOfLines={2} style={[styles.body, { color: palette.text }]}>
                  {log.summary}
                </Text>
              ) : null}
              {log.blockers || log.safetyNotes ? (
                <View style={styles.actionsRow}>
                  <Badge label={t('teamwork.siteLogs.internalOnlyBadge')} tone="warn" />
                </View>
              ) : null}
            </Pressable>
          );
        })
      )}

      {snapshot?.truncated ? (
        <Body tone="muted">
          {t('teamwork.siteLogs.listTruncatedHint', {
            shown: String(snapshot.items.length),
            total: String(snapshot.summary.totalLogs),
          })}
        </Body>
      ) : null}

      {/* Click-Only @{gm} Weekly Field Progress Report & Blocker Escalation Advisor (hidden for viewer) */}
      {showAdvisor ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.border, backgroundColor: palette.surface },
          ]}
        >
          <SectionHeading>{t('teamwork.siteLogs.advisor.heading', { gm: gmName })}</SectionHeading>
          <Body tone="muted">{t('teamwork.siteLogs.advisor.lead', { gm: gmName })}</Body>

          <View style={styles.actionsRow}>
            {SITE_LOG_ADVISOR_WINDOWS.map((days) => (
              <ChoiceChip
                key={days}
                label={t(
                  days === 7
                    ? 'teamwork.siteLogs.advisor.window7'
                    : days === 14
                      ? 'teamwork.siteLogs.advisor.window14'
                      : 'teamwork.siteLogs.advisor.window30',
                )}
                selected={advisorWindow === days}
                onPress={() => handleSelectAdvisorWindow(days)}
              />
            ))}
          </View>

          <PrimaryButton
            label={
              advisorLoading
                ? t('teamwork.siteLogs.advisor.running', { gm: gmName })
                : advisorResult
                  ? t('teamwork.siteLogs.advisor.refresh', { gm: gmName })
                  : t('teamwork.siteLogs.advisor.trigger', { gm: gmName })
            }
            accessibilityLabel={t('teamwork.siteLogs.advisor.triggerA11y', {
              gm: gmName,
              days: String(advisorWindow),
            })}
            busy={advisorLoading}
            disabled={isOfflineOrReadOnly}
            onPress={() => void handleRunVyAdvisor()}
          />

          {advisorError ? (
            <Banner tone="danger">
              <Body tone="danger">{advisorError}</Body>
            </Banner>
          ) : null}

          {advisorResult ? (
            <View style={{ gap: 10, paddingTop: 4 }}>
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    advisorResult.mode === 'ai'
                      ? t('teamwork.siteLogs.advisor.modeAi', { gm: gmName })
                      : t('teamwork.siteLogs.advisor.modeDeterministic')
                  }
                  tone={advisorResult.mode === 'ai' ? 'info' : 'warn'}
                />
                {advisorResult.verifiedFlagCodes.map((code) => (
                  <Badge
                    key={code}
                    label={t(siteLogAdvisorFlagLabelKey(code))}
                    tone={
                      code === 'BLOCKERS_REPORTED' || code === 'SAFETY_NOTES_REPORTED'
                        ? 'danger'
                        : 'warn'
                    }
                  />
                ))}
              </View>

              {advisorResult.fallbackReason ? (
                <Banner tone="warn">
                  <Body tone="warning">
                    {t(siteLogAdvisorFallbackLabelKey(advisorResult.fallbackReason))}
                  </Body>
                </Banner>
              ) : advisorResult.notice ? (
                <Banner tone="info">
                  <Body tone="muted">{advisorResult.notice}</Body>
                </Banner>
              ) : null}

              <Body tone="muted">{t('teamwork.siteLogs.advisor.taintedNotice', { gm: gmName })}</Body>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.siteLogs.advisor.stats', {
                  logs: String(advisorResult.stats.logCount),
                  published: String(advisorResult.stats.publishedCount),
                  crew: String(advisorResult.stats.avgCrewCount),
                  photos: String(advisorResult.stats.photoCount),
                })}
              </Text>

              <Body>{advisorResult.summary}</Body>

              {advisorResult.highlights.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.advisor.highlightsHeading')}</Text>
                  {advisorResult.highlights.map((line, idx) => (
                    <Body key={idx}>{`• ${line}`}</Body>
                  ))}
                </View>
              ) : null}

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.advisor.workHeading')}</Text>
                <Body>{advisorResult.workCompletedSummary}</Body>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.advisor.weatherCrewHeading')}</Text>
                <Body>{advisorResult.weatherCrewImpact}</Body>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.siteLogs.advisor.photoEvidenceHeading')}</Text>
                <Body>{advisorResult.photoEvidenceSummary}</Body>
              </View>

              {/* Copyable Client-Safe Update Draft */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background },
                ]}
              >
                <SectionHeading>{t('teamwork.siteLogs.advisor.clientDraftHeading')}</SectionHeading>
                <View style={styles.actionsRow}>
                  <Badge
                    label={t('teamwork.siteLogs.advisor.clientDraftSafeBadge')}
                    tone="success"
                  />
                </View>
                <Body>{advisorResult.clientUpdateDraft}</Body>
                <SecondaryButton
                  label={t('teamwork.siteLogs.advisor.copyDraft')}
                  onPress={() => void handleCopyClientDraft()}
                />
              </View>

              {/* Escalation Task Proposals (per-proposal 1-tap human approval) */}
              <SectionHeading>
                {t('teamwork.siteLogs.advisor.proposalsHeading', {
                  count: String(advisorResult.taskProposals.length),
                })}
              </SectionHeading>

              {isArchived ? (
                <Body tone="warning">{t('teamwork.siteLogs.advisor.archivedReadOnly')}</Body>
              ) : null}

              {advisorResult.taskProposals.length === 0 ? (
                <Body tone="muted">{t('teamwork.siteLogs.advisor.proposalsEmpty')}</Body>
              ) : (
                advisorResult.taskProposals.map((proposal) => {
                  const sig = buildSiteLogProposalSignature(proposal);
                  const isApplied = appliedProposalSignatures.includes(sig);
                  const isApplying = applyingProposalId === proposal.id;
                  return (
                    <View
                      key={proposal.id}
                      style={[
                        styles.card,
                        { borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(siteLogAdvisorProposalKindLabelKey(proposal.kind))}
                          tone={
                            proposal.kind === 'safety' || proposal.kind === 'blocker'
                              ? 'danger'
                              : 'warn'
                          }
                        />
                        <Badge
                          label={t(siteLogAdvisorPriorityLabelKey(proposal.priority))}
                          tone={siteLogAdvisorPriorityTone(proposal.priority)}
                        />
                        {isApplied ? (
                          <Badge
                            label={t('teamwork.siteLogs.advisor.appliedBadge')}
                            tone="success"
                          />
                        ) : null}
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {proposal.title}
                      </Text>
                      <Body>{proposal.description}</Body>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {`${proposal.logDates.join(', ')} · ${proposal.rationale}`}
                      </Text>
                      <PrimaryButton
                        label={
                          isApplied
                            ? t('teamwork.siteLogs.advisor.appliedBadge')
                            : isApplying
                              ? t('teamwork.siteLogs.advisor.applyingProposal')
                              : t('teamwork.siteLogs.advisor.applyProposal')
                        }
                        busy={isApplying}
                        disabled={
                          isApplied ||
                          !canApplyProposalEffective ||
                          isOfflineOrReadOnly ||
                          applyingProposalId !== null
                        }
                        onPress={() => void handleApplyProposal(proposal)}
                      />
                    </View>
                  );
                })
              )}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
