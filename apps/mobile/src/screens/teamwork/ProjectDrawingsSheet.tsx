// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Drawing Revision Viewer, Offline Field Upload Queue & Click-Only @Vy IFC Advisor Sheet
// (Wave 45A Slice 1, issue #13132).
// Provides discipline & IFC readiness filtering, unmistakable IFC vs Superseded vs Draft/In-Review safety UI,
// revision history timeline, authenticated header-only preview/open (zero URL tokens), latest-only Client Portal
// link sharing, role-gated drawing/revision actions with encrypted offline queue & retry/backoff, and click-only @Vy.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Clipboard,
  Image,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { externalBrowser } from '../../platform/browser.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import {
  deviceReceiptBlobPort,
  deviceReceiptMedia,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
  type ReceiptMediaPort,
} from '../../platform/media.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import {
  t,
  teamworkDrawingsCache as defaultDrawingsCache,
  teamworkDrawingsQueue as defaultDrawingsQueue,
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
import { createIdempotencyKey, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import { DrawingsAdvisorCard } from './DrawingsAdvisorCard.tsx';
import {
  approveDrawingIfcWithPrecheckOnServer,
  archiveDrawingOnServer,
  buildDrawingUpdatePayload,
  buildProjectDrawingWebUrl,
  canApproveIfcRevision,
  canDeleteDrawing,
  canDeleteDrawingRevision,
  canMutateDrawing,
  canShareDrawingPortalLink,
  canSupersedeDrawingRevision,
  canUploadDrawingRevision,
  computeBytesSha256Hex,
  computeDrawingsFlushCooldownMs,
  computeNextDrawingsQueueRetryAt,
  countDrawingsQueueItemsForProject,
  countPendingReviewRevisions,
  createDrawingOnServer,
  deleteDrawingOnServer,
  deleteDrawingRevisionOnServer,
  DRAWING_READINESS_FILTERS,
  DRAWING_STATUS_FILTERS,
  DRAWINGS_LIST_LIMIT,
  drawingDisciplineLabelKey,
  drawingRevisionStatusLabelKey,
  drawingRevisionStatusTone,
  effectiveCanManageDrawings,
  emptyDrawingsQueueState,
  fetchDrawingRevisionFileOnServer,
  filterDrawings,
  flushDrawingsQueue,
  formatDrawingByteSize,
  formatDrawingOutcomeError,
  getDrawingOnServer,
  hasDrawingPendingNewerRevision,
  hasExactPendingReviewCount,
  hasImmutableDrawingRevisions,
  isDrawingIfcReady,
  isDrawingsProjectAccessRevokedKind,
  isQueuedDrawingIdempotencyExpired,
  isValidProjectDrawingCode,
  listDrawingsOnServer,
  mergeNewerDrawingsIntoSnapshot,
  PROJECT_DRAWING_DISCIPLINES,
  purgeDrawingsCacheOnError,
  resolveOfflinePreviewState,
  shouldApplyCachedDrawingDetail,
  shouldApplyCachedProjectList,
  sortDrawingRevisionsNewestFirst,
  suggestNextDrawingRevisionCode,
  syncDrawingInSnapshot,
  supersedeDrawingRevisionOnServer,
  updateDrawingOnServer,
  uploadSingleDrawingRevisionOnServer,
  validateDrawingFormInput,
  validateDrawingRevisionAsset,
  validateDrawingRevisionFormInput,
  type CachedDrawingDetailSnapshot,
  type CachedProjectDrawingsSnapshot,
  type DrawingAdvisorApiResult,
  type DrawingDiscipline,
  type DrawingReadinessFilter,
  type DrawingRevisionCreateStatus,
  type DrawingRevisionItem,
  type DrawingRevisionPreviewState,
  type DrawingsActionOutcome,
  type DrawingsClient,
  type DrawingsQueueState,
  type DrawingStatus,
  type DrawingStatusFilter,
  type DrawingView,
  type TeamworkDrawingsCache,
  type TeamworkDrawingsQueue,
} from './drawings-model.ts';
import type { TeamworkQueueScope } from './offline-queue.ts';
import {
  buildPortalShareUrl,
  createPortalLinkOnServer,
  defaultPortalLinkLabel,
} from './share-links-model.ts';

export interface ProjectDrawingsTarget {
  projectId: string;
  projectName: string;
  projectStatus?: string | null;
  isTemplate?: boolean;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectDrawingsSheetProps {
  client: DrawingsClient;
  getAccessToken: () => Promise<string | null>;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus?: string | null;
  isTemplate?: boolean;
  canManage: boolean;
  canWrite: boolean;
  locale: Locale;
  gmName?: string;
  isOfflineOrReadOnly: boolean;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  isScopeStillActive?: () => boolean;
  onRetryConnection?: () => void;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onOpenSharePortal?: () => void;
  onBack: () => void;
  // Injectable ports for tests
  cache?: TeamworkDrawingsCache;
  queue?: TeamworkDrawingsQueue;
  mediaPort?: ReceiptMediaPort;
  blobPort?: ReceiptBlobPort;
  sharePort?: SharePort;
  browserPort?: typeof externalBrowser;
  crypto?: RandomBytesPort & { sha256?: (data: Uint8Array) => Promise<Uint8Array> };
  fetchFn?: typeof fetch;
}

const localStyles = StyleSheet.create({
  kpiGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  kpiTile: {
    minWidth: 100,
    flexGrow: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 2,
  },
  kpiValue: {
    fontSize: 20,
    fontWeight: '700',
  },
  kpiLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  drawingCode: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  safetyCard: {
    borderWidth: 2,
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  safetyTitle: {
    fontSize: 16,
    fontWeight: '700',
  },
  revisionRow: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  previewImage: {
    width: '100%',
    height: 260,
    borderRadius: 8,
  },
  fullscreenContainer: {
    flex: 1,
    padding: 16,
    justifyContent: 'space-between',
    gap: 12,
  },
  fullscreenImage: {
    flex: 1,
    width: '100%',
  },
  modalScreen: {
    flex: 1,
    padding: 16,
  },
  textArea: {
    minHeight: 84,
    textAlignVertical: 'top',
  },
  fieldLabel: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: 4,
  },
  queueRow: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 6,
  },
});

function formatIsoShort(iso: string | number | null | undefined, locale: Locale): string {
  if (iso === null || iso === undefined || iso === '') return '-';
  const d = typeof iso === 'number' ? new Date(iso) : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function ProjectDrawingsSheet(props: ProjectDrawingsSheetProps) {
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
    isTemplate = false,
    canManage: fallbackCanManage,
    locale,
    gmName = DEFAULT_COWORKERS.gm,
    isOfflineOrReadOnly,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    isScopeStillActive,
    onRetryConnection,
    onVerifyMfa,
    onKernelError,
    onOpenSharePortal,
    onBack,
    cache = defaultDrawingsCache,
    queue = defaultDrawingsQueue,
    mediaPort = deviceReceiptMedia,
    blobPort = deviceReceiptBlobPort,
    sharePort: providedSharePort,
    browserPort = externalBrowser,
    crypto = deviceCrypto,
    fetchFn,
  } = props;

  const palette = usePalette();
  const defaultSharePort = useMemo(
    () =>
      createSharePort({
        ...(typeof Clipboard?.setString === 'function'
          ? { setClipboardString: (text: string) => Clipboard.setString(text) }
          : {}),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = providedSharePort ?? defaultSharePort;

  const queueScope: TeamworkQueueScope | null = useMemo(() => {
    if (!orgId || !userId) return null;
    return { serverUrl, orgId, orgSlug, userId };
  }, [serverUrl, orgId, orgSlug, userId]);

  const [snapshot, setSnapshot] = useState<CachedProjectDrawingsSnapshot | null>(null);
  const [listSource, setListSource] = useState<'none' | 'cache' | 'live'>('none');
  const [listLoading, setListLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(
    null,
  );

  // Filters
  const [searchText, setSearchText] = useState('');
  const [statusFilter, setStatusFilter] = useState<DrawingStatusFilter>('active');
  const [disciplineFilter, setDisciplineFilter] = useState<DrawingDiscipline | 'all'>('all');
  const [readinessFilter, setReadinessFilter] = useState<DrawingReadinessFilter>('all');

  // Detail state
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CachedDrawingDetailSnapshot | null>(null);
  const [detailSource, setDetailSource] = useState<'none' | 'cache' | 'live'>('none');
  const [detailLoading, setDetailLoading] = useState(false);
  const [inspectedRevisionId, setInspectedRevisionId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<DrawingRevisionPreviewState>({
    revisionId: null,
    loading: false,
    data: null,
    error: null,
  });
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  // Lifted click-only @Vy advisor results (shared across list <-> detail transitions)
  const [advisorResultsByKey, setAdvisorResultsByKey] = useState<
    Record<string, DrawingAdvisorApiResult>
  >({});

  // Offline queue state
  const [queueState, setQueueState] = useState<DrawingsQueueState>(emptyDrawingsQueueState);
  const [syncingQueue, setSyncingQueue] = useState(false);

  // Create / Edit Drawing modal state
  const [drawingModalOpen, setDrawingModalOpen] = useState(false);
  const [editingDrawing, setEditingDrawing] = useState<DrawingView | null>(null);
  const [formNumber, setFormNumber] = useState('');
  const [formTitle, setFormTitle] = useState('');
  const [formDiscipline, setFormDiscipline] = useState<DrawingDiscipline>('architectural');
  const [formSheetSize, setFormSheetSize] = useState('');
  const [formScale, setFormScale] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formPortalVisible, setFormPortalVisible] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [savingDrawing, setSavingDrawing] = useState(false);

  // Upload Revision modal state
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadRevCode, setUploadRevCode] = useState('REV-A');
  const [uploadStatus, setUploadStatus] = useState<DrawingRevisionCreateStatus>('draft');
  const [uploadChangeSummary, setUploadChangeSummary] = useState('');
  const [uploadReviewNote, setUploadReviewNote] = useState('');
  const [uploadAsset, setUploadAsset] = useState<CapturedReceiptAsset | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadingRevision, setUploadingRevision] = useState(false);

  // Approve IFC human confirmation modal state
  const [approveTarget, setApproveTarget] = useState<{
    drawing: DrawingView;
    revision: DrawingRevisionItem;
  } | null>(null);
  const [approveNote, setApproveNote] = useState('');
  const [approveError, setApproveError] = useState<string | null>(null);
  const [approvingIfc, setApprovingIfc] = useState(false);

  // Busy mutation flag
  const [busyAction, setBusyAction] = useState(false);

  const loadSeqRef = useRef(0);
  const detailSeqRef = useRef(0);
  const freshestLiveDetailsRef = useRef<Map<string, DrawingView>>(new Map());
  const pendingReviewCountByDrawingRef = useRef<
    Map<string, { updatedAt: string; count: number }>
  >(new Map());
  const reconciledAmbiguousMergeKeysRef = useRef<Set<string>>(new Set());
  const snapshotRef = useRef<CachedProjectDrawingsSnapshot | null>(null);
  const reloadListRef = useRef<((opts?: { isRefresh?: boolean }) => Promise<void>) | null>(null);
  const listStateRef = useRef<{ projectId: string | null; source: 'none' | 'cache' | 'live' }>({
    projectId: null,
    source: 'none',
  });
  const detailStateRef = useRef<{ drawingId: string | null; source: 'none' | 'cache' | 'live' }>({
    drawingId: null,
    source: 'none',
  });
  const serverRegisterTruncatedRef = useRef(false);
  const lastServerQueryRef = useRef<{
    search: string;
    status?: DrawingStatus;
    discipline?: DrawingDiscipline;
    portalVisible?: boolean;
  } | null>(null);
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;
  const previewAbortRef = useRef<AbortController | null>(null);
  const queueAuthPausedRef = useRef(false);
  const queueCooldownUntilRef = useRef(0);
  const prevOfflineRef = useRef(isOfflineOrReadOnly);
  const prevNeedsMfaRef = useRef(false);

  const handleAdvisorResultCached = useCallback(
    (cacheKey: string, res: DrawingAdvisorApiResult) => {
      setAdvisorResultsByKey((prev) => ({ ...prev, [cacheKey]: res }));
    },
    [],
  );

  // Reset project-scoped advisor cache and queue retry pause flags on project switch.
  useEffect(() => {
    setAdvisorResultsByKey({});
    setListSource('none');
    listStateRef.current = { projectId: null, source: 'none' };
    setDetailSource('none');
    detailStateRef.current = { drawingId: null, source: 'none' };
    freshestLiveDetailsRef.current.clear();
    pendingReviewCountByDrawingRef.current.clear();
    reconciledAmbiguousMergeKeysRef.current.clear();
    serverRegisterTruncatedRef.current = false;
    lastServerQueryRef.current = null;
    queueAuthPausedRef.current = false;
    queueCooldownUntilRef.current = 0;
  }, [projectId]);

  const matchedDetail = useMemo(
    () => (detail && selectedDrawingId && detail.drawing.id === selectedDrawingId ? detail : null),
    [detail, selectedDrawingId],
  );

  const effectiveCanManage = useMemo(
    () =>
      effectiveCanManageDrawings({
        serverCanManage: matchedDetail?.canManage ?? snapshot?.canManage ?? null,
        fallbackCanManage,
        projectStatus,
        isTemplate,
      }),
    [matchedDetail?.canManage, snapshot?.canManage, fallbackCanManage, projectStatus, isTemplate],
  );

  const isArchivedProject = projectStatus === 'archived';

  const checkStillActive = useCallback(
    () => (isScopeStillActiveRef.current ? isScopeStillActiveRef.current() : true),
    [],
  );

  const reportKernelError = useCallback((err: unknown) => {
    onKernelErrorRef.current?.(err);
  }, []);

  const clearRevokedProjectState = useCallback(() => {
    previewAbortRef.current?.abort();
    listStateRef.current = { projectId: null, source: 'none' };
    detailStateRef.current = { drawingId: null, source: 'none' };
    freshestLiveDetailsRef.current.clear();
    pendingReviewCountByDrawingRef.current.clear();
    reconciledAmbiguousMergeKeysRef.current.clear();
    snapshotRef.current = null;
    serverRegisterTruncatedRef.current = false;
    lastServerQueryRef.current = null;
    setSnapshot(null);
    setListSource('none');
    setSelectedDrawingId(null);
    setDetail(null);
    setDetailSource('none');
    setInspectedRevisionId(null);
    setPreviewState({ revisionId: null, loading: false, data: null, error: null });
    setFullscreenOpen(false);
    setApproveTarget(null);
    setUploadModalOpen(false);
    setDrawingModalOpen(false);
    setEditingDrawing(null);
    setAdvisorResultsByKey({});
  }, []);

  const loadProjectList = useCallback(
    async (opts?: {
      isRefresh?: boolean;
      search?: string;
      status?: DrawingStatus;
      discipline?: DrawingDiscipline;
      portalVisible?: boolean;
    }) => {
      const seq = loadSeqRef.current + 1;
      loadSeqRef.current = seq;
      const trimmedSearch = opts?.search?.trim() ?? '';
      const isFilteredServerQuery = Boolean(
        trimmedSearch || opts?.status || opts?.discipline || typeof opts?.portalVisible === 'boolean',
      );
      if (opts?.isRefresh) {
        setRefreshing(true);
      } else {
        setListLoading(true);
      }

      const startEpoch = cache.epoch();
      if (
        queueScope &&
        !isFilteredServerQuery &&
        shouldApplyCachedProjectList(listStateRef.current, projectId)
      ) {
        const cached = await cache.loadProject(queueScope, projectId).catch(() => null);
        if (loadSeqRef.current !== seq || !checkStillActive()) return;
        if (cached && shouldApplyCachedProjectList(listStateRef.current, projectId)) {
          listStateRef.current = { projectId, source: 'cache' };
          snapshotRef.current = cached;
          setSnapshot(cached);
          setListSource('cache');
        }
      }

      if (isOfflineOrReadOnly) {
        if (loadSeqRef.current === seq) {
          setListLoading(false);
          setRefreshing(false);
        }
        return;
      }

      const outcome = await listDrawingsOnServer(
        client,
        {
          projectId,
          ...(trimmedSearch ? { search: trimmedSearch } : {}),
          ...(opts?.status ? { status: opts.status } : {}),
          ...(opts?.discipline ? { discipline: opts.discipline } : {}),
          ...(typeof opts?.portalVisible === 'boolean'
            ? { portalVisible: opts.portalVisible }
            : {}),
        },
        reportKernelError,
      );
      if (loadSeqRef.current !== seq || !checkStillActive()) return;

      if (outcome.ok) {
        if (!isFilteredServerQuery) {
          serverRegisterTruncatedRef.current =
            outcome.value.summary.totalDrawings > outcome.value.items.length;
        }
        const isTruncated = isFilteredServerQuery
          ? outcome.value.items.length >= DRAWINGS_LIST_LIMIT
          : outcome.value.summary.totalDrawings > outcome.value.items.length;
        const rawSnap: CachedProjectDrawingsSnapshot = {
          projectId,
          items: outcome.value.items,
          summary: outcome.value.summary,
          canManage: outcome.value.canManage,
          savedAt: Date.now(),
          ...(isTruncated ? { truncated: true } : {}),
        };
        const nextSnap = mergeNewerDrawingsIntoSnapshot(
          rawSnap,
          freshestLiveDetailsRef.current,
          pendingReviewCountByDrawingRef.current,
        );
        let ambiguousMergedKey: string | null = null;
        for (const candidate of rawSnap.items) {
          const fresher = freshestLiveDetailsRef.current.get(candidate.id);
          if (!fresher) continue;
          const fresherMs = Date.parse(fresher.updatedAt);
          const candidateMs = Date.parse(candidate.updatedAt);
          if (
            Number.isFinite(fresherMs) &&
            Number.isFinite(candidateMs) &&
            fresherMs > candidateMs &&
            !hasExactPendingReviewCount(candidate)
          ) {
            const key = `${fresher.id}:${fresher.updatedAt}`;
            if (!reconciledAmbiguousMergeKeysRef.current.has(key)) {
              ambiguousMergedKey = key;
              break;
            }
          }
        }
        listStateRef.current = { projectId, source: 'live' };
        snapshotRef.current = nextSnap;
        setSnapshot(nextSnap);
        setListSource('live');
        setNeedsMfa(false);
        if (queueScope && !isFilteredServerQuery && !ambiguousMergedKey) {
          void cache.saveProject(queueScope, nextSnap, { expectedEpoch: startEpoch }).catch(() => undefined);
        }
        if (ambiguousMergedKey && reloadListRef.current) {
          reconciledAmbiguousMergeKeysRef.current.add(ambiguousMergedKey);
          void reloadListRef.current({ isRefresh: true });
        }
      } else {
        if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
        } else if (isDrawingsProjectAccessRevokedKind(outcome.kind)) {
          clearRevokedProjectState();
          void purgeDrawingsCacheOnError({
            kind: outcome.kind,
            cache,
            scope: queueScope,
            projectId,
          });
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
        } else if (outcome.kind === 'offline') {
          if (listStateRef.current.projectId === projectId && listStateRef.current.source === 'live') {
            listStateRef.current = { projectId, source: 'cache' };
            setListSource('cache');
          }
        } else {
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
        }
      }

      if (loadSeqRef.current === seq) {
        setListLoading(false);
        setRefreshing(false);
      }
    },
    [
      cache,
      checkStillActive,
      clearRevokedProjectState,
      client,
      gmName,
      isOfflineOrReadOnly,
      projectId,
      queueScope,
      reportKernelError,
    ],
  );

  const loadDrawingDetail = useCallback(
    async (drawingId: string) => {
      const seq = detailSeqRef.current + 1;
      detailSeqRef.current = seq;
      setDetailLoading(true);

      const startEpoch = cache.epoch();
      if (queueScope && shouldApplyCachedDrawingDetail(detailStateRef.current, drawingId)) {
        const cached = await cache.loadDetail(queueScope, projectId, drawingId).catch(() => null);
        if (detailSeqRef.current !== seq || !checkStillActive()) return;
        if (cached && shouldApplyCachedDrawingDetail(detailStateRef.current, drawingId)) {
          detailStateRef.current = { drawingId, source: 'cache' };
          setDetail(cached);
          setDetailSource('cache');
          const defaultRevId =
            cached.drawing.currentRevision?.id ??
            sortDrawingRevisionsNewestFirst(cached.revisions)[0]?.id ??
            null;
          setInspectedRevisionId((prev) =>
            prev && cached.revisions.some((r) => r.id === prev) ? prev : defaultRevId,
          );
        }
      }

      if (isOfflineOrReadOnly) {
        if (detailSeqRef.current === seq) setDetailLoading(false);
        return;
      }

      const outcome = await getDrawingOnServer(client, { projectId, drawingId }, reportKernelError);
      if (detailSeqRef.current !== seq || !checkStillActive()) return;

      if (outcome.ok) {
        const nextDetail: CachedDrawingDetailSnapshot = {
          projectId,
          drawing: outcome.value.drawing,
          revisions: sortDrawingRevisionsNewestFirst(outcome.value.revisions),
          canManage: outcome.value.canManage,
          savedAt: Date.now(),
        };
        const prevLive = freshestLiveDetailsRef.current.get(nextDetail.drawing.id);
        const prevLiveMs = prevLive ? Date.parse(prevLive.updatedAt) : NaN;
        const incomingMs = Date.parse(nextDetail.drawing.updatedAt);
        if (
          !prevLive ||
          !Number.isFinite(prevLiveMs) ||
          !Number.isFinite(incomingMs) ||
          incomingMs >= prevLiveMs
        ) {
          freshestLiveDetailsRef.current.set(nextDetail.drawing.id, nextDetail.drawing);
        }
        const prevItem = snapshotRef.current?.items.find((it) => it.id === nextDetail.drawing.id);
        const nextPendingReviewCount = countPendingReviewRevisions(nextDetail.revisions);
        const prevPendingEntry = pendingReviewCountByDrawingRef.current.get(nextDetail.drawing.id);
        const prevPendingMs = prevPendingEntry ? Date.parse(prevPendingEntry.updatedAt) : NaN;
        if (
          !prevPendingEntry ||
          !Number.isFinite(prevPendingMs) ||
          (Number.isFinite(incomingMs) && incomingMs >= prevPendingMs)
        ) {
          pendingReviewCountByDrawingRef.current.set(nextDetail.drawing.id, {
            updatedAt: nextDetail.drawing.updatedAt,
            count: nextPendingReviewCount,
          });
        }
        const prevPendingCount =
          prevItem && prevPendingEntry && prevPendingEntry.updatedAt === prevItem.updatedAt
            ? prevPendingEntry.count
            : undefined;
        const hadUnknownPendingChange = Boolean(
          prevItem &&
            prevPendingCount === undefined &&
            prevItem.updatedAt !== nextDetail.drawing.updatedAt &&
            (prevItem.revisionCount >= 2 || nextDetail.drawing.revisionCount >= 2),
        );
        const itemChanged = Boolean(
          prevItem &&
            ((prevItem.currentRevision?.id ?? null) !==
              (nextDetail.drawing.currentRevision?.id ?? null) ||
              (prevItem.latestRevision?.id ?? null) !==
                (nextDetail.drawing.latestRevision?.id ?? null) ||
              (prevItem.latestRevision?.status ?? null) !==
                (nextDetail.drawing.latestRevision?.status ?? null) ||
              prevItem.revisionCount !== nextDetail.drawing.revisionCount ||
              prevItem.status !== nextDetail.drawing.status ||
              prevItem.portalVisible !== nextDetail.drawing.portalVisible ||
              (prevPendingCount !== undefined && prevPendingCount !== nextPendingReviewCount) ||
              hadUnknownPendingChange),
        );
        detailStateRef.current = { drawingId, source: 'live' };
        setDetail(nextDetail);
        setDetailSource('live');
        setSnapshot((prev) => {
          const prevSnapItem = prev?.items.find((it) => it.id === nextDetail.drawing.id);
          const existingPendingReviewCount =
            prevSnapItem &&
            prevPendingEntry &&
            prevPendingEntry.updatedAt === prevSnapItem.updatedAt
              ? prevPendingEntry.count
              : undefined;
          const synced = syncDrawingInSnapshot(prev, nextDetail.drawing, {
            existingPendingReviewCount,
            updatedPendingReviewCount: nextPendingReviewCount,
          });
          snapshotRef.current = synced;
          return synced;
        });
        setNeedsMfa(false);
        if (itemChanged && reloadListRef.current) {
          void reloadListRef.current({ isRefresh: true });
        }
        const preferredRevId =
          nextDetail.drawing.currentRevision?.id ?? nextDetail.revisions[0]?.id ?? null;
        setInspectedRevisionId((prev) =>
          prev && nextDetail.revisions.some((r) => r.id === prev) ? prev : preferredRevId,
        );
        if (queueScope) {
          void cache
            .saveDetail(queueScope, nextDetail, { expectedEpoch: startEpoch })
            .catch(() => undefined);
        }
      } else {
        if (outcome.kind === 'mfa') {
          setNeedsMfa(true);
        } else if (outcome.kind === 'forbidden' || outcome.kind === 'module-disabled') {
          clearRevokedProjectState();
          void purgeDrawingsCacheOnError({
            kind: outcome.kind,
            cache,
            scope: queueScope,
            projectId,
          });
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
        } else if (outcome.kind === 'not-found' && outcome.code === 'PROJECT_NOT_FOUND') {
          clearRevokedProjectState();
          void purgeDrawingsCacheOnError({
            kind: outcome.kind,
            cache,
            scope: queueScope,
            projectId,
          });
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
        } else if (outcome.kind === 'not-found') {
          previewAbortRef.current?.abort();
          void purgeDrawingsCacheOnError({
            kind: outcome.kind,
            cache,
            scope: queueScope,
            projectId,
            drawingId,
          });
          detailStateRef.current = { drawingId: null, source: 'none' };
          setSelectedDrawingId(null);
          setDetail(null);
          setDetailSource('none');
          setInspectedRevisionId(null);
          setPreviewState({ revisionId: null, loading: false, data: null, error: null });
          setFullscreenOpen(false);
          setFeedback({ tone: 'warn', text: t('teamwork.drawings.error.notFound') });
        } else if (outcome.kind === 'offline') {
          if (detailStateRef.current.drawingId === drawingId && detailStateRef.current.source === 'live') {
            detailStateRef.current = { drawingId, source: 'cache' };
            setDetailSource('cache');
          }
        } else {
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
        }
      }

      if (detailSeqRef.current === seq) {
        setDetailLoading(false);
      }
    },
    [
      cache,
      checkStillActive,
      clearRevokedProjectState,
      client,
      gmName,
      isOfflineOrReadOnly,
      projectId,
      queueScope,
      reportKernelError,
    ],
  );

  const reloadCurrentList = useCallback(
    (opts?: { isRefresh?: boolean }) => {
      if (isOfflineOrReadOnly && lastServerQueryRef.current) {
        lastServerQueryRef.current = null;
        listStateRef.current = { projectId: null, source: 'none' };
        return loadProjectList({ isRefresh: false });
      }
      return loadProjectList({
        isRefresh: opts?.isRefresh ?? true,
        ...lastServerQueryRef.current,
      });
    },
    [isOfflineOrReadOnly, loadProjectList],
  );
  reloadListRef.current = reloadCurrentList;

  // Initial load & refreshToken updates (preserves active server-side filter on truncated registers)
  useEffect(() => {
    void reloadCurrentList({ isRefresh: listStateRef.current.source === 'live' });
  }, [reloadCurrentList, refreshToken]);

  // When a live register exceeds the 200-sheet page limit, run server-side search, status,
  // discipline, and portalVisible filtering so archived or beyond-page-1 drawings remain reachable,
  // and restore the unfiltered base list when filters clear or when the device goes offline.
  useEffect(() => {
    if (isOfflineOrReadOnly) {
      if (lastServerQueryRef.current) {
        lastServerQueryRef.current = null;
        listStateRef.current = { projectId: null, source: 'none' };
        void loadProjectList({ isRefresh: false });
      }
      return;
    }
    if (listSource !== 'live') return;
    const trimmed = searchText.trim();
    const desiredDiscipline = disciplineFilter === 'all' ? undefined : disciplineFilter;
    const desiredPortalVisible = readinessFilter === 'portal_visible' ? true : undefined;
    const wantServerFilter =
      serverRegisterTruncatedRef.current &&
      (trimmed.length > 0 ||
        statusFilter !== 'active' ||
        desiredDiscipline !== undefined ||
        desiredPortalVisible !== undefined);
    const prev = lastServerQueryRef.current;

    if (!wantServerFilter) {
      if (!prev) return;
      const timer = setTimeout(() => {
        if (!checkStillActive()) return;
        lastServerQueryRef.current = null;
        void loadProjectList({ isRefresh: true });
      }, prev.search.length > 0 ? 300 : 0);
      return () => clearTimeout(timer);
    }

    const desiredQuery = {
      search: trimmed,
      status: statusFilter,
      discipline: desiredDiscipline,
      portalVisible: desiredPortalVisible,
    };
    if (
      prev &&
      prev.search === desiredQuery.search &&
      prev.status === desiredQuery.status &&
      prev.discipline === desiredQuery.discipline &&
      prev.portalVisible === desiredQuery.portalVisible
    ) {
      return;
    }
    const delayMs = prev?.search !== desiredQuery.search ? 300 : 0;
    const timer = setTimeout(() => {
      if (!checkStillActive()) return;
      lastServerQueryRef.current = desiredQuery;
      void loadProjectList({
        isRefresh: true,
        search: desiredQuery.search || undefined,
        status: desiredQuery.status,
        discipline: desiredQuery.discipline,
        portalVisible: desiredQuery.portalVisible,
      });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    checkStillActive,
    disciplineFilter,
    isOfflineOrReadOnly,
    listSource,
    loadProjectList,
    readinessFilter,
    searchText,
    statusFilter,
    snapshot?.truncated,
  ]);

  // Reload open drawing detail when selected, reconnected, or refreshed after MFA
  useEffect(() => {
    if (selectedDrawingId) {
      void loadDrawingDetail(selectedDrawingId);
    }
  }, [loadDrawingDetail, refreshToken, selectedDrawingId]);

  // Keep offline queue synced
  useEffect(() => {
    if (!queueScope) {
      setQueueState(emptyDrawingsQueueState());
      return;
    }
    let active = true;
    const refresh = () => {
      void queue.load(queueScope).then((st) => {
        if (active && checkStillActive()) setQueueState(st);
      });
    };
    refresh();
    const unsub = queue.subscribe(refresh);
    return () => {
      active = false;
      unsub();
    };
  }, [queue, queueScope, checkStillActive]);

  // Cleanup preview abort on unmount
  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
    };
  }, []);

  const projectQueuedDrawings = useMemo(
    () => queueState.drawings.filter((d) => d.projectId.toLowerCase() === projectId.toLowerCase()),
    [queueState.drawings, projectId],
  );
  const projectQueuedRevisions = useMemo(
    () => queueState.revisions.filter((r) => r.projectId.toLowerCase() === projectId.toLowerCase()),
    [queueState.revisions, projectId],
  );
  const projectQueuedActions = useMemo(
    () => queueState.actions.filter((a) => a.projectId.toLowerCase() === projectId.toLowerCase()),
    [queueState.actions, projectId],
  );
  const projectQueueCount = countDrawingsQueueItemsForProject(queueState, projectId);

  const filteredItems = useMemo(
    () =>
      filterDrawings(snapshot?.items ?? [], {
        statusFilter,
        disciplineFilter,
        readinessFilter,
        search: searchText,
      }),
    [snapshot?.items, statusFilter, disciplineFilter, readinessFilter, searchText],
  );

  const activeDrawing: DrawingView | null = useMemo(() => {
    if (!selectedDrawingId) return null;
    if (matchedDetail) return matchedDetail.drawing;
    return snapshot?.items.find((it) => it.id === selectedDrawingId) ?? null;
  }, [selectedDrawingId, matchedDetail, snapshot?.items]);

  const sortedRevisions = useMemo(
    () => sortDrawingRevisionsNewestFirst(matchedDetail?.revisions ?? []),
    [matchedDetail?.revisions],
  );

  const inspectedRevision: DrawingRevisionItem | null = useMemo(() => {
    if (sortedRevisions.length === 0) return null;
    if (inspectedRevisionId) {
      const found = sortedRevisions.find((r) => r.id === inspectedRevisionId);
      if (found) return found;
    }
    return sortedRevisions[0] ?? null;
  }, [sortedRevisions, inspectedRevisionId]);

  const handleOpenDrawing = useCallback(
    (drawingId: string) => {
      setFeedback(null);
      if (drawingId !== selectedDrawingId) {
        previewAbortRef.current?.abort();
        previewAbortRef.current = null;
        detailStateRef.current = { drawingId: null, source: 'none' };
        setDetail(null);
        setDetailSource('none');
        setInspectedRevisionId(null);
        setPreviewState({ revisionId: null, loading: false, data: null, error: null });
      }
      setSelectedDrawingId(drawingId);
      if (drawingId === selectedDrawingId) {
        void loadDrawingDetail(drawingId);
      }
    },
    [loadDrawingDetail, selectedDrawingId],
  );

  // Tap-to-focus handler from click-only @Vy advisor: resets blocking filters and opens target drawing.
  const handleFocusDrawingFromAdvisor = useCallback(
    (drawingId: string) => {
      setSearchText('');
      setDisciplineFilter('all');
      setReadinessFilter('all');
      const target = snapshot?.items.find((it) => it.id === drawingId);
      if (target) {
        setStatusFilter(target.status);
      }
      handleOpenDrawing(drawingId);
    },
    [snapshot?.items, handleOpenDrawing],
  );

  const handleLoadRevisionPreview = useCallback(
    async (revision: DrawingRevisionItem) => {
      if (isOfflineOrReadOnly) {
        setPreviewState((prev) =>
          resolveOfflinePreviewState(prev, revision.id, t('teamwork.drawings.preview.offlineUnavailable')),
        );
        return;
      }
      previewAbortRef.current?.abort();
      const ctrl = new AbortController();
      previewAbortRef.current = ctrl;
      setPreviewState({ revisionId: revision.id, loading: true, data: null, error: null });

      const outcome = await fetchDrawingRevisionFileOnServer(
        {
          serverUrl,
          orgSlug,
          revisionId: revision.id,
          signal: ctrl.signal,
        },
        {
          fetchFn,
          getAccessToken,
          onKernelError: reportKernelError,
        },
      );
      if (ctrl.signal.aborted || !checkStillActive()) return;

      if (outcome.ok) {
        setPreviewState({ revisionId: revision.id, loading: false, data: outcome.value, error: null });
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'forbidden' || outcome.kind === 'module-disabled') {
          clearRevokedProjectState();
          void purgeDrawingsCacheOnError({
            kind: outcome.kind,
            cache,
            scope: queueScope,
            projectId,
          });
          setFeedback({
            tone: 'danger',
            text: formatDrawingOutcomeError(outcome, t, gmName),
          });
          return;
        }
        setPreviewState({
          revisionId: revision.id,
          loading: false,
          data: null,
          error:
            outcome.kind === 'offline'
              ? t('teamwork.drawings.preview.offlineUnavailable')
              : outcome.kind === 'not-found'
                ? formatDrawingOutcomeError(outcome, t, gmName)
                : t('teamwork.drawings.preview.error'),
        });
      }
    },
    [
      cache,
      checkStillActive,
      clearRevokedProjectState,
      fetchFn,
      getAccessToken,
      gmName,
      isOfflineOrReadOnly,
      orgSlug,
      projectId,
      queueScope,
      reportKernelError,
      serverUrl,
    ],
  );

  // Auto-load authenticated image preview when inspecting a revision while online.
  // Skip downloading PDFs up to 25 MB just to discard the bytes: render the open-on-web card
  // immediately from inspectedRevision.byteSize to avoid wasting cellular data on site.
  useEffect(() => {
    if (!selectedDrawingId || !inspectedRevision) return;
    if (inspectedRevision.mimeType === 'application/pdf') {
      previewAbortRef.current?.abort();
      setPreviewState({
        revisionId: inspectedRevision.id,
        loading: false,
        data: {
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: inspectedRevision.byteSize,
        },
        error: null,
      });
      return;
    }
    if (isOfflineOrReadOnly) {
      setPreviewState((prev) =>
        resolveOfflinePreviewState(
          prev,
          inspectedRevision.id,
          t('teamwork.drawings.preview.offlineUnavailable'),
        ),
      );
      return;
    }
    void handleLoadRevisionPreview(inspectedRevision);
  }, [selectedDrawingId, inspectedRevision?.id, inspectedRevision?.mimeType, isOfflineOrReadOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  const runSheetQueueFlush = useCallback(
    async (opts: { forceRetry: boolean; showFeedback: boolean }) => {
      if (!queueScope || syncingQueue || isOfflineOrReadOnly) return;
      if (opts.forceRetry) {
        queueAuthPausedRef.current = false;
      }
      setSyncingQueue(true);
      try {
        const res = await flushDrawingsQueue({
          queue,
          scope: queueScope,
          client,
          getAccessToken,
          blobPort,
          fetchFn,
          forceRetry: opts.forceRetry,
          isScopeStillActive: checkStillActive,
          onKernelError: reportKernelError,
        });
        if (!checkStillActive()) return;
        const cooldownMs = computeDrawingsFlushCooldownMs(res.stoppedReason);
        if (cooldownMs > 0) {
          queueCooldownUntilRef.current = Date.now() + cooldownMs;
        }
        setQueueState(res.state);
        if (res.syncedCount > 0) {
          if (opts.showFeedback && res.stoppedReason !== 'mfa' && res.stoppedReason !== 'auth') {
            setFeedback({
              tone: 'info',
              text: t('teamwork.drawings.queue.syncedBanner', { count: String(res.syncedCount) }),
            });
          }
          await reloadCurrentList();
          if (selectedDrawingId) {
            await loadDrawingDetail(selectedDrawingId);
          }
        }
        if (res.stoppedReason === 'mfa' || res.stoppedReason === 'auth') {
          queueAuthPausedRef.current = true;
          if (res.stoppedReason === 'mfa') setNeedsMfa(true);
          return;
        }
        if (res.syncedCount === 0 && opts.showFeedback && res.remainingCount > 0) {
          setFeedback({
            tone: 'warn',
            text: t('teamwork.drawings.queue.stillPendingBanner', {
              count: String(res.remainingCount),
            }),
          });
        }
      } finally {
        if (checkStillActive()) setSyncingQueue(false);
      }
    },
    [
      blobPort,
      checkStillActive,
      client,
      fetchFn,
      getAccessToken,
      isOfflineOrReadOnly,
      loadDrawingDetail,
      queue,
      queueScope,
      reloadCurrentList,
      reportKernelError,
      selectedDrawingId,
      syncingQueue,
    ],
  );

  // Trigger reconnect flush when connectivity returns or MFA clears while sheet is open.
  useEffect(() => {
    const transitionedOnline = prevOfflineRef.current && !isOfflineOrReadOnly;
    prevOfflineRef.current = isOfflineOrReadOnly;
    const mfaCleared = prevNeedsMfaRef.current && !needsMfa;
    prevNeedsMfaRef.current = needsMfa;

    if (transitionedOnline || mfaCleared) {
      queueAuthPausedRef.current = false;
      queueCooldownUntilRef.current = 0;
      if (!isOfflineOrReadOnly && !needsMfa) {
        if (selectedDrawingId) {
          void loadDrawingDetail(selectedDrawingId);
        }
        if (queueScope && projectQueueCount > 0) {
          void runSheetQueueFlush({ forceRetry: true, showFeedback: false });
        }
      }
    }
  }, [
    isOfflineOrReadOnly,
    loadDrawingDetail,
    needsMfa,
    projectQueueCount,
    queueScope,
    runSheetQueueFlush,
    selectedDrawingId,
  ]);

  // Schedule automatic backoff retry while the Drawings sheet stays open.
  useEffect(() => {
    if (
      isOfflineOrReadOnly ||
      !queueScope ||
      syncingQueue ||
      needsMfa ||
      queueAuthPausedRef.current ||
      projectQueueCount === 0
    ) {
      return;
    }
    const nowMs = Date.now();
    const { eligibleNow, earliestRetryAt } = computeNextDrawingsQueueRetryAt(queueState, {
      projectId,
      nowMs,
    });
    if (eligibleNow) {
      const cooldownRemaining = queueCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0) {
        const timer = setTimeout(() => {
          if (checkStillActive()) {
            void runSheetQueueFlush({ forceRetry: false, showFeedback: false });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(timer);
      }
      void runSheetQueueFlush({ forceRetry: false, showFeedback: false });
      return;
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(1_000, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (checkStillActive()) {
        void runSheetQueueFlush({ forceRetry: false, showFeedback: false });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    checkStillActive,
    isOfflineOrReadOnly,
    needsMfa,
    projectId,
    projectQueueCount,
    queueScope,
    queueState,
    runSheetQueueFlush,
    syncingQueue,
  ]);

  function handleSyncQueueNow() {
    void runSheetQueueFlush({ forceRetry: true, showFeedback: true });
  }

  async function handleRetryQueueItem(
    bucket: 'drawings' | 'revisions' | 'actions',
    localId: string,
  ) {
    if (!queueScope) return;
    const next = await queue.resetItemForRetry(queueScope, bucket, localId);
    setQueueState(next);
    if (!isOfflineOrReadOnly) {
      void handleSyncQueueNow();
    }
  }

  async function handleDiscardQueueItem(
    bucket: 'drawings' | 'revisions' | 'actions',
    localId: string,
  ) {
    if (!queueScope) return;
    const next = await queue.removeItem(queueScope, bucket, localId);
    setQueueState(next);
  }

  function openCreateDrawingModal() {
    setEditingDrawing(null);
    setFormNumber('');
    setFormTitle('');
    setFormDiscipline('architectural');
    setFormSheetSize('');
    setFormScale('');
    setFormDesc('');
    setFormPortalVisible(false);
    setFormError(null);
    setDrawingModalOpen(true);
  }

  function openEditDrawingModal(drawing: DrawingView) {
    setEditingDrawing(drawing);
    setFormNumber(drawing.drawingNumber);
    setFormTitle(drawing.title);
    setFormDiscipline(drawing.discipline);
    setFormSheetSize(drawing.sheetSize);
    setFormScale(drawing.scaleLabel);
    setFormDesc(drawing.description);
    setFormPortalVisible(drawing.portalVisible);
    setFormError(null);
    setDrawingModalOpen(true);
  }

  async function handleSaveDrawingForm() {
    if (savingDrawing) return;
    const check = validateDrawingFormInput({
      drawingNumber: formNumber,
      title: formTitle,
      discipline: formDiscipline,
      sheetSize: formSheetSize,
      scaleLabel: formScale,
      description: formDesc,
      portalVisible: formPortalVisible,
    });
    if (!check.ok) {
      setFormError(
        check.field === 'drawingNumber'
          ? t('teamwork.drawings.form.invalidCode')
          : t('teamwork.drawings.form.invalidTitle'),
      );
      return;
    }

    setSavingDrawing(true);
    setFormError(null);
    try {
      if (editingDrawing) {
        if (isOfflineOrReadOnly) {
          setFormError(t('teamwork.drawings.error.offline'));
          return;
        }
        const diff = buildDrawingUpdatePayload(editingDrawing, check.value);
        if (!diff.changed) {
          setDrawingModalOpen(false);
          return;
        }
        const outcome = await updateDrawingOnServer(
          client,
          {
            projectId,
            drawingId: editingDrawing.id,
            ...diff.patch,
            expectedUpdatedAt: editingDrawing.updatedAt,
            idempotencyKey: createIdempotencyKey(crypto),
          },
          reportKernelError,
        );
        if (!checkStillActive()) return;
        if (outcome.ok) {
          setDrawingModalOpen(false);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.form.updatedOnline', {
              code: outcome.value.drawing.drawingNumber,
            }),
          });
          await reloadCurrentList();
          await loadDrawingDetail(editingDrawing.id);
        } else {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setFormError(formatDrawingOutcomeError(outcome, t, gmName));
        }
        return;
      }

      // Creating a new drawing sheet: supports offline queue fallback!
      if (isOfflineOrReadOnly) {
        if (!queueScope) {
          setFormError(t('teamwork.drawings.error.offline'));
          return;
        }
        const enqueued = await queue.enqueueDrawing(
          queueScope,
          {
            projectId,
            drawingNumber: check.value.drawingNumber,
            title: check.value.title,
            discipline: check.value.discipline,
            sheetSize: check.value.sheetSize,
            scaleLabel: check.value.scaleLabel,
            description: check.value.description,
            portalVisible: check.value.portalVisible,
          },
          crypto,
        );
        if (!enqueued.ok) {
          setFormError(
            enqueued.reason === 'full'
              ? t('teamwork.drawings.error.queueFull')
              : t('teamwork.drawings.error.numberTaken'),
          );
          return;
        }
        setQueueState(enqueued.state);
        setDrawingModalOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.form.createdQueued', { code: check.value.drawingNumber }),
        });
        return;
      }

      const submissionKey = createIdempotencyKey(crypto);
      const outcome = await createDrawingOnServer(
        client,
        {
          projectId,
          ...check.value,
          idempotencyKey: submissionKey,
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        setDrawingModalOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.form.createdOnline', {
            code: outcome.value.drawing.drawingNumber,
          }),
        });
        await reloadCurrentList();
        handleOpenDrawing(outcome.value.drawing.id);
      } else if (outcome.kind === 'offline' && queueScope) {
        const enqueued = await queue.enqueueDrawing(
          queueScope,
          {
            projectId,
            ...check.value,
            idempotencyKey: submissionKey,
            outcomeUnknown: true,
          },
          crypto,
        );
        if (enqueued.ok) {
          setQueueState(enqueued.state);
          setDrawingModalOpen(false);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.form.createdQueued', { code: check.value.drawingNumber }),
          });
        } else {
          setFormError(
            enqueued.reason === 'full'
              ? t('teamwork.drawings.error.queueFull')
              : t('teamwork.drawings.error.numberTaken'),
          );
        }
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFormError(formatDrawingOutcomeError(outcome, t, gmName));
      }
    } finally {
      if (checkStillActive()) setSavingDrawing(false);
    }
  }

  function openUploadRevisionModal() {
    if (!activeDrawing) return;
    const queuedCodes = projectQueuedRevisions
      .filter((r) => r.drawingId.toLowerCase() === activeDrawing.id.toLowerCase())
      .map((r) => r.revisionCode);
    setUploadRevCode(
      suggestNextDrawingRevisionCode(sortedRevisions, {
        fallbackRevisions: [activeDrawing.latestRevision, activeDrawing.currentRevision],
        queuedRevisionCodes: queuedCodes,
      }),
    );
    setUploadStatus('draft');
    setUploadChangeSummary('');
    setUploadReviewNote('');
    setUploadAsset(null);
    setUploadError(null);
    setUploadModalOpen(true);
  }

  async function handlePickRevisionFile(source: 'camera' | 'library') {
    setUploadError(null);
    const res =
      source === 'camera'
        ? await mediaPort.capturePhoto()
        : await mediaPort.pickImage();
    if (res.status !== 'picked') {
      if (res.status !== 'cancelled') {
        setUploadError(t('teamwork.drawings.upload.invalidFile'));
      }
      return;
    }
    const checked = validateDrawingRevisionAsset(res.asset);
    if (!checked.ok) {
      setUploadError(t('teamwork.drawings.upload.invalidFile'));
      return;
    }
    setUploadAsset(res.asset);
  }

  async function handleSubmitRevisionUpload() {
    if (uploadingRevision || !activeDrawing) return;
    const formCheck = validateDrawingRevisionFormInput({
      revisionCode: uploadRevCode,
      status: uploadStatus,
      changeSummary: uploadChangeSummary,
      reviewNote: uploadReviewNote,
    });
    if (!formCheck.ok) {
      setUploadError(t('teamwork.drawings.upload.invalidCode'));
      return;
    }
    if (!uploadAsset) {
      setUploadError(t('teamwork.drawings.upload.missingFile'));
      return;
    }
    const assetCheck = validateDrawingRevisionAsset(uploadAsset);
    if (!assetCheck.ok) {
      setUploadError(t('teamwork.drawings.upload.invalidFile'));
      return;
    }

    setUploadingRevision(true);
    setUploadError(null);
    const clientUploadToken = createIdempotencyKey(crypto);
    try {
      const enqueueOffline = async (outcomeUnknown: boolean) => {
        if (!queueScope || !assetCheck.value.uri) {
          setUploadError(t('teamwork.drawings.error.offline'));
          return;
        }
        const startEpoch = queue.epoch();
        let sha256: string | null = null;
        try {
          const rawBytes =
            assetCheck.value.bytes ?? (await blobPort.readBytes(assetCheck.value.uri));
          if (rawBytes && rawBytes.byteLength > 0) {
            sha256 = await computeBytesSha256Hex(rawBytes, crypto.sha256);
          }
        } catch {
          sha256 = null;
        }
        if (!checkStillActive()) return;
        const res = await queue.enqueueRevision(
          queueScope,
          {
            projectId,
            drawingId: activeDrawing.id,
            drawingNumber: activeDrawing.drawingNumber,
            revisionCode: formCheck.value.revisionCode,
            revisionStatus: formCheck.value.status,
            changeSummary: formCheck.value.changeSummary,
            reviewNote: formCheck.value.reviewNote,
            localUri: assetCheck.value.uri,
            filename: assetCheck.value.filename,
            mimeType: assetCheck.value.mimeType,
            sizeBytes: assetCheck.value.sizeBytes,
            sha256,
            clientUploadToken,
            outcomeUnknown,
          },
          crypto,
          Date.now(),
          { expectedEpoch: startEpoch },
        );
        if (!res.ok) {
          if (res.reason === 'stale_scope') return;
          setUploadError(
            res.reason === 'duplicate'
              ? t('teamwork.drawings.upload.duplicateQueued', {
                  code: formCheck.value.revisionCode,
                })
              : res.reason === 'full'
                ? t('teamwork.drawings.error.queueFull')
                : t('teamwork.drawings.error.generic'),
          );
          return;
        }
        setQueueState(res.state);
        setUploadModalOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.upload.successQueued', {
            code: formCheck.value.revisionCode,
          }),
        });
      };

      if (isOfflineOrReadOnly) {
        await enqueueOffline(false);
        return;
      }

      const outcome = await uploadSingleDrawingRevisionOnServer(
        {
          serverUrl,
          orgSlug,
          projectId,
          drawingId: activeDrawing.id,
          revisionCode: formCheck.value.revisionCode,
          status: formCheck.value.status,
          changeSummary: formCheck.value.changeSummary,
          reviewNote: formCheck.value.reviewNote,
          clientUploadToken,
          asset: uploadAsset,
        },
        {
          fetchFn,
          getAccessToken,
          blobPort,
          onKernelError: reportKernelError,
        },
      );
      if (!checkStillActive()) return;

      if (outcome.ok) {
        setUploadModalOpen(false);
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.upload.successOnline', {
            code: outcome.value.revision.revisionCode,
          }),
        });
        await reloadCurrentList();
        await loadDrawingDetail(activeDrawing.id);
        setInspectedRevisionId(outcome.value.revision.id);
      } else if (outcome.kind === 'offline') {
        await enqueueOffline(true);
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setUploadError(formatDrawingOutcomeError(outcome, t, gmName));
      }
    } finally {
      if (checkStillActive()) setUploadingRevision(false);
    }
  }

  async function handleConfirmApproveIfc() {
    if (!approveTarget || approvingIfc) return;
    const { drawing, revision } = approveTarget;
    setApprovingIfc(true);
    setApproveError(null);
    try {
      if (isOfflineOrReadOnly) {
        if (!queueScope) {
          setApproveError(t('teamwork.drawings.error.offline'));
          return;
        }
        const res = await queue.enqueueAction(
          queueScope,
          {
            projectId,
            drawingId: drawing.id,
            drawingNumber: drawing.drawingNumber,
            revisionId: revision.id,
            revisionCode: revision.revisionCode,
            kind: 'approve_ifc',
            reviewNote: approveNote.trim(),
            expectedUpdatedAt: revision.updatedAt,
            expectedCurrentRevisionId: drawing.currentRevision?.id ?? null,
          },
          crypto,
        );
        if (res.ok) {
          setQueueState(res.state);
          setApproveTarget(null);
          setApproveNote('');
          setApproveError(null);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.approveIfc.queued', { revCode: revision.revisionCode }),
          });
        } else {
          setApproveError(
            res.reason === 'full'
              ? t('teamwork.drawings.error.queueFull')
              : t('teamwork.drawings.error.actionDuplicateQueued'),
          );
        }
        return;
      }

      const submissionKey = createIdempotencyKey(crypto);
      const outcome = await approveDrawingIfcWithPrecheckOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          revisionId: revision.id,
          reviewNote: approveNote.trim() || undefined,
          expectedUpdatedAt: revision.updatedAt,
          expectedCurrentRevisionId: drawing.currentRevision?.id ?? null,
          confirmed: true,
          idempotencyKey: submissionKey,
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;

      if (outcome.ok) {
        setApproveTarget(null);
        setApproveNote('');
        setApproveError(null);
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.approveIfc.success', { revCode: revision.revisionCode }),
        });
        await reloadCurrentList();
        await loadDrawingDetail(drawing.id);
      } else if (outcome.code === 'PROJECT_DRAWING_IFC_CHANGED') {
        setApproveError(t('teamwork.drawings.error.ifcChanged'));
        await loadDrawingDetail(drawing.id);
        await reloadCurrentList();
      } else if (outcome.kind === 'offline' && queueScope) {
        const res = await queue.enqueueAction(
          queueScope,
          {
            projectId,
            drawingId: drawing.id,
            drawingNumber: drawing.drawingNumber,
            revisionId: revision.id,
            revisionCode: revision.revisionCode,
            kind: 'approve_ifc',
            reviewNote: approveNote.trim(),
            expectedUpdatedAt: revision.updatedAt,
            expectedCurrentRevisionId: drawing.currentRevision?.id ?? null,
            idempotencyKey: submissionKey,
            outcomeUnknown: outcome.sentAttempt,
          },
          crypto,
        );
        if (res.ok) {
          setQueueState(res.state);
          setApproveTarget(null);
          setApproveNote('');
          setApproveError(null);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.approveIfc.queued', { revCode: revision.revisionCode }),
          });
        } else {
          setApproveError(
            res.reason === 'full'
              ? t('teamwork.drawings.error.queueFull')
              : t('teamwork.drawings.error.actionDuplicateQueued'),
          );
        }
      } else if (outcome.kind === 'mfa') {
        setNeedsMfa(true);
        setApproveTarget(null);
        setApproveError(null);
        setFeedback({ tone: 'warn', text: t('teamwork.drawings.mfaBody') });
      } else {
        setApproveError(formatDrawingOutcomeError(outcome, t, gmName));
      }
    } finally {
      if (checkStillActive()) setApprovingIfc(false);
    }
  }

  function confirmSupersedeRevision(drawing: DrawingView, revision: DrawingRevisionItem) {
    Alert.alert(
      t('teamwork.drawings.supersede.title'),
      t('teamwork.drawings.supersede.body', { revCode: revision.revisionCode }),
      [
        { text: t('teamwork.drawings.form.cancel'), style: 'cancel' },
        {
          text: t('teamwork.drawings.supersede.confirm'),
          style: 'destructive',
          onPress: () => void runSupersedeRevision(drawing, revision),
        },
      ],
    );
  }

  async function runSupersedeRevision(drawing: DrawingView, revision: DrawingRevisionItem) {
    if (busyAction) return;
    setBusyAction(true);
    try {
      if (isOfflineOrReadOnly) {
        if (!queueScope) {
          setFeedback({ tone: 'danger', text: t('teamwork.drawings.error.offline') });
          return;
        }
        const res = await queue.enqueueAction(
          queueScope,
          {
            projectId,
            drawingId: drawing.id,
            drawingNumber: drawing.drawingNumber,
            revisionId: revision.id,
            revisionCode: revision.revisionCode,
            kind: 'supersede',
            reviewNote: '',
            expectedUpdatedAt: revision.updatedAt,
          },
          crypto,
        );
        if (res.ok) {
          setQueueState(res.state);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.supersede.queued', { revCode: revision.revisionCode }),
          });
        } else {
          setFeedback({
            tone: 'warn',
            text:
              res.reason === 'full'
                ? t('teamwork.drawings.error.queueFull')
                : t('teamwork.drawings.error.actionDuplicateQueued'),
          });
        }
        return;
      }

      const submissionKey = createIdempotencyKey(crypto);
      const outcome = await supersedeDrawingRevisionOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          revisionId: revision.id,
          expectedUpdatedAt: revision.updatedAt,
          idempotencyKey: submissionKey,
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.supersede.success', { revCode: revision.revisionCode }),
        });
        await reloadCurrentList();
        await loadDrawingDetail(drawing.id);
      } else if (outcome.kind === 'offline' && queueScope) {
        const res = await queue.enqueueAction(
          queueScope,
          {
            projectId,
            drawingId: drawing.id,
            drawingNumber: drawing.drawingNumber,
            revisionId: revision.id,
            revisionCode: revision.revisionCode,
            kind: 'supersede',
            reviewNote: '',
            expectedUpdatedAt: revision.updatedAt,
            idempotencyKey: submissionKey,
            outcomeUnknown: true,
          },
          crypto,
        );
        if (res.ok) {
          setQueueState(res.state);
          setFeedback({
            tone: 'info',
            text: t('teamwork.drawings.supersede.queued', { revCode: revision.revisionCode }),
          });
        } else {
          setFeedback({
            tone: 'warn',
            text:
              res.reason === 'full'
                ? t('teamwork.drawings.error.queueFull')
                : t('teamwork.drawings.error.actionDuplicateQueued'),
          });
        }
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({
          tone: 'danger',
          text: formatDrawingOutcomeError(outcome, t, gmName),
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  function confirmDeleteRevision(drawing: DrawingView, revision: DrawingRevisionItem) {
    Alert.alert(
      t('teamwork.drawings.deleteRev.confirmTitle', { revCode: revision.revisionCode }),
      t('teamwork.drawings.deleteRev.confirmBody'),
      [
        { text: t('teamwork.drawings.form.cancel'), style: 'cancel' },
        {
          text: t('teamwork.drawings.revisions.delete'),
          style: 'destructive',
          onPress: () => void runDeleteRevision(drawing, revision),
        },
      ],
    );
  }

  async function runDeleteRevision(drawing: DrawingView, revision: DrawingRevisionItem) {
    if (busyAction || isOfflineOrReadOnly) return;
    setBusyAction(true);
    try {
      const outcome = await deleteDrawingRevisionOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          revisionId: revision.id,
          idempotencyKey: createIdempotencyKey(crypto),
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.deleteRev.success', { revCode: revision.revisionCode }),
        });
        await reloadCurrentList();
        await loadDrawingDetail(drawing.id);
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({
          tone: 'danger',
          text: formatDrawingOutcomeError(outcome, t, gmName),
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  async function handleTogglePortalVisible(drawing: DrawingView) {
    if (busyAction || isOfflineOrReadOnly) return;
    setBusyAction(true);
    try {
      const outcome = await updateDrawingOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          portalVisible: !drawing.portalVisible,
          expectedUpdatedAt: drawing.updatedAt,
          idempotencyKey: createIdempotencyKey(crypto),
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        await reloadCurrentList();
        await loadDrawingDetail(drawing.id);
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({
          tone: 'danger',
          text: formatDrawingOutcomeError(outcome, t, gmName),
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  function confirmArchiveOrRestore(drawing: DrawingView) {
    const nextStatus = drawing.status === 'active' ? 'archived' : 'active';
    if (nextStatus === 'active') {
      void runArchiveOrRestore(drawing, 'active');
      return;
    }
    Alert.alert(
      t('teamwork.drawings.archive.confirmTitle', { code: drawing.drawingNumber }),
      t('teamwork.drawings.archive.confirmBody'),
      [
        { text: t('teamwork.drawings.form.cancel'), style: 'cancel' },
        {
          text: t('teamwork.drawings.detail.archiveDrawing'),
          style: 'destructive',
          onPress: () => void runArchiveOrRestore(drawing, 'archived'),
        },
      ],
    );
  }

  async function runArchiveOrRestore(drawing: DrawingView, nextStatus: 'active' | 'archived') {
    if (busyAction || isOfflineOrReadOnly) return;
    setBusyAction(true);
    try {
      const outcome = await archiveDrawingOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          status: nextStatus,
          expectedUpdatedAt: drawing.updatedAt,
          idempotencyKey: createIdempotencyKey(crypto),
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        setFeedback({
          tone: 'info',
          text:
            nextStatus === 'archived'
              ? t('teamwork.drawings.archive.success', { code: drawing.drawingNumber })
              : t('teamwork.drawings.restore.success', { code: drawing.drawingNumber }),
        });
        await reloadCurrentList();
        await loadDrawingDetail(drawing.id);
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({
          tone: 'danger',
          text: formatDrawingOutcomeError(outcome, t, gmName),
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  function confirmDeleteDrawing(drawing: DrawingView) {
    Alert.alert(
      t('teamwork.drawings.delete.confirmTitle', { code: drawing.drawingNumber }),
      t('teamwork.drawings.delete.confirmBody'),
      [
        { text: t('teamwork.drawings.form.cancel'), style: 'cancel' },
        {
          text: t('teamwork.drawings.detail.deleteDrawing'),
          style: 'destructive',
          onPress: () => void runDeleteDrawing(drawing),
        },
      ],
    );
  }

  async function runDeleteDrawing(drawing: DrawingView) {
    if (busyAction || isOfflineOrReadOnly) return;
    setBusyAction(true);
    try {
      const outcome: DrawingsActionOutcome<unknown> = await deleteDrawingOnServer(
        client,
        {
          projectId,
          drawingId: drawing.id,
          idempotencyKey: createIdempotencyKey(crypto),
        },
        reportKernelError,
      );
      if (!checkStillActive()) return;
      if (outcome.ok) {
        if (queueScope) {
          void cache.evictDrawing(queueScope, projectId, drawing.id).catch(() => undefined);
        }
        detailStateRef.current = { drawingId: null, source: 'none' };
        setSelectedDrawingId(null);
        setDetail(null);
        setDetailSource('none');
        setFeedback({
          tone: 'info',
          text: t('teamwork.drawings.delete.success', { code: drawing.drawingNumber }),
        });
        await reloadCurrentList();
      } else {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({
          tone: 'danger',
          text: formatDrawingOutcomeError(outcome, t, gmName),
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  async function handleOpenWebDrawing() {
    const target = buildProjectDrawingWebUrl(serverUrl, orgSlug, projectId);
    if (!target) {
      setFeedback({ tone: 'warn', text: t('teamwork.drawings.preview.openWebError') });
      return;
    }
    const opened = await browserPort.openWeb(target.url, target.allowedOrigin).catch(() => false);
    if (!opened) {
      setFeedback({ tone: 'warn', text: t('teamwork.drawings.preview.openWebError') });
    }
  }

  async function handleShareOrCopyPortalLink(mode: 'copy' | 'share') {
    if (isOfflineOrReadOnly) return;
    // Prefer the dedicated Client Portal ShareLinkSheet when mounted inside TeamworkWorkspaceScreen
    // so users reuse/rotate/revoke existing ADR-0062 links rather than minting an orphan token per tap.
    if (onOpenSharePortal) {
      onOpenSharePortal();
      return;
    }
    if (!client.projects.portal || !effectiveCanManage) {
      setFeedback({ tone: 'info', text: t('teamwork.drawings.detail.portalNoLink') });
      return;
    }
    setBusyAction(true);
    try {
      const label = defaultPortalLinkLabel(
        `${projectName} ${activeDrawing?.drawingNumber ?? ''}`.trim(),
        locale,
      );
      const res = await createPortalLinkOnServer({
        client: { projects: { portal: client.projects.portal } },
        projectId,
        label,
        onKernelError: reportKernelError,
      });
      if (!checkStillActive()) return;
      if (!res.ok) {
        setFeedback({ tone: 'warn', text: t('teamwork.drawings.detail.portalError') });
        return;
      }
      const url = buildPortalShareUrl(serverUrl, {
        token: res.value.token,
        portalPath: res.value.portalPath,
      });
      if (!url) {
        setFeedback({ tone: 'warn', text: t('teamwork.drawings.detail.portalError') });
        return;
      }
      if (mode === 'copy') {
        const copied = await sharePort.copyText(url);
        if (copied) {
          setFeedback({ tone: 'info', text: t('teamwork.drawings.detail.portalCopied') });
        }
      } else {
        await sharePort.shareText({
          title: `${projectName} · ${activeDrawing?.drawingNumber ?? ''}`.trim(),
          message: url,
        });
      }
    } finally {
      if (checkStillActive()) setBusyAction(false);
    }
  }

  const renderQueueCard = () => {
    if (projectQueueCount === 0) return null;
    return (
      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.warning, gap: 8 },
        ]}
      >
        <View style={styles.row}>
          <SectionHeading>
            {t('teamwork.drawings.queue.title', { count: String(projectQueueCount) })}
          </SectionHeading>
          <SecondaryButton
            label={
              syncingQueue
                ? t('teamwork.drawings.queue.syncing')
                : t('teamwork.drawings.queue.syncNow')
            }
            disabled={syncingQueue || isOfflineOrReadOnly}
            onPress={() => void handleSyncQueueNow()}
          />
        </View>

        {projectQueuedDrawings.map((item) => {
          const isIdempotencyExpired = isQueuedDrawingIdempotencyExpired(item, Date.now());
          return (
            <View
              key={item.localId}
              style={[localStyles.queueRow, { borderColor: palette.border }]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('teamwork.drawings.queue.kindDrawing', { code: item.drawingNumber })}
                </Text>
                <Badge
                  label={
                    item.status === 'failed' || isIdempotencyExpired
                      ? t('teamwork.drawings.queue.statusFailed')
                      : t('teamwork.drawings.queue.statusPending')
                  }
                  tone={item.status === 'failed' || isIdempotencyExpired ? 'danger' : 'warn'}
                />
              </View>
              {isIdempotencyExpired ? (
                <Body tone="danger">{t('teamwork.drawings.queue.idempotencyExpired')}</Body>
              ) : item.outcomeUnknown ? (
                <Body tone="warning">{t('teamwork.drawings.queue.statusOutcomeUnknown')}</Body>
              ) : item.lastError || item.lastErrorCode ? (
                <Body tone="danger">
                  {formatDrawingOutcomeError(
                    { kind: 'unknown', code: item.lastErrorCode, message: item.lastError },
                    t,
                    gmName,
                  )}
                </Body>
              ) : null}
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={t('teamwork.drawings.queue.retry')}
                  disabled={syncingQueue || isOfflineOrReadOnly || isIdempotencyExpired}
                  onPress={() => void handleRetryQueueItem('drawings', item.localId)}
                />
                <DangerButton
                  label={t('teamwork.drawings.queue.discard')}
                  disabled={syncingQueue}
                  onPress={() => void handleDiscardQueueItem('drawings', item.localId)}
                />
              </View>
            </View>
          );
        })}

        {projectQueuedRevisions.map((item) => (
          <View
            key={item.localId}
            style={[localStyles.queueRow, { borderColor: palette.border }]}
          >
            <View style={styles.row}>
              <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                {t('teamwork.drawings.queue.kindRevision', {
                  revCode: item.revisionCode,
                  drawingCode: item.drawingNumber,
                })}
              </Text>
              <Badge
                label={
                  item.status === 'failed'
                    ? t('teamwork.drawings.queue.statusFailed')
                    : t('teamwork.drawings.queue.statusPending')
                }
                tone={item.status === 'failed' ? 'danger' : 'warn'}
              />
            </View>
            <Body tone="muted">{`${item.filename} · ${formatDrawingByteSize(item.sizeBytes)}`}</Body>
            {item.lastError || item.lastErrorCode ? (
              <Body tone="danger">
                {formatDrawingOutcomeError(
                  { kind: 'unknown', code: item.lastErrorCode, message: item.lastError },
                  t,
                  gmName,
                )}
              </Body>
            ) : null}
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={t('teamwork.drawings.queue.retry')}
                disabled={syncingQueue || isOfflineOrReadOnly}
                onPress={() => void handleRetryQueueItem('revisions', item.localId)}
              />
              <DangerButton
                label={t('teamwork.drawings.queue.discard')}
                disabled={syncingQueue}
                onPress={() => void handleDiscardQueueItem('revisions', item.localId)}
              />
            </View>
          </View>
        ))}

        {projectQueuedActions.map((item) => {
          const isIfcChanged = item.lastErrorCode === 'PROJECT_DRAWING_IFC_CHANGED';
          const isAlreadySuperseded =
            item.lastErrorCode === 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED';
          const isIdempotencyExpired = isQueuedDrawingIdempotencyExpired(item, Date.now());
          const retryBlocked = isIfcChanged || isAlreadySuperseded || isIdempotencyExpired;
          return (
            <View
              key={item.localId}
              style={[localStyles.queueRow, { borderColor: palette.border }]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {item.kind === 'approve_ifc'
                    ? t('teamwork.drawings.queue.kindApproveIfc', {
                        revCode: item.revisionCode,
                        drawingCode: item.drawingNumber,
                      })
                    : t('teamwork.drawings.queue.kindSupersede', {
                        revCode: item.revisionCode,
                        drawingCode: item.drawingNumber,
                      })}
                </Text>
                <Badge
                  label={
                    item.status === 'failed' || isIdempotencyExpired
                      ? t('teamwork.drawings.queue.statusFailed')
                      : t('teamwork.drawings.queue.statusPending')
                  }
                  tone={item.status === 'failed' || isIdempotencyExpired ? 'danger' : 'warn'}
                />
              </View>
              {isIfcChanged ? (
                <Body tone="danger">{t('teamwork.drawings.error.ifcChanged')}</Body>
              ) : isAlreadySuperseded ? (
                <Body tone="danger">{t('teamwork.drawings.error.alreadySuperseded')}</Body>
              ) : isIdempotencyExpired ? (
                <Body tone="danger">{t('teamwork.drawings.queue.idempotencyExpired')}</Body>
              ) : item.outcomeUnknown ? (
                <Body tone="warning">{t('teamwork.drawings.queue.statusOutcomeUnknown')}</Body>
              ) : item.lastError || item.lastErrorCode ? (
                <Body tone="danger">
                  {formatDrawingOutcomeError(
                    { kind: 'unknown', code: item.lastErrorCode, message: item.lastError },
                    t,
                    gmName,
                  )}
                </Body>
              ) : null}
              <View style={styles.actionsRow}>
                <SecondaryButton
                  label={t('teamwork.drawings.queue.retry')}
                  disabled={syncingQueue || isOfflineOrReadOnly || retryBlocked}
                  onPress={() => void handleRetryQueueItem('actions', item.localId)}
                />
                <DangerButton
                  label={t('teamwork.drawings.queue.discard')}
                  disabled={syncingQueue}
                  onPress={() => void handleDiscardQueueItem('actions', item.localId)}
                />
              </View>
            </View>
          );
        })}
      </View>
    );
  };

  // ============================================================================
  // Render: Modals (shared across List & Detail)
  // ============================================================================
  const renderModals = () => (
    <>
      {/* Create / Edit Drawing Modal */}
      <Modal
        visible={drawingModalOpen}
        animationType="slide"
        onRequestClose={() => setDrawingModalOpen(false)}
      >
        <ScrollView
          style={[localStyles.modalScreen, { backgroundColor: palette.background }]}
          contentContainerStyle={{ gap: 10, paddingBottom: 40 }}
        >
          <View style={styles.row}>
            <Text style={[styles.title, { color: palette.text, flex: 1 }]}>
              {editingDrawing
                ? t('teamwork.drawings.form.editTitle')
                : t('teamwork.drawings.form.createTitle')}
            </Text>
            <SecondaryButton
              label={t('teamwork.drawings.form.cancel')}
              onPress={() => setDrawingModalOpen(false)}
            />
          </View>

          {formError ? (
            <Banner tone="danger">
              <Body tone="danger">{formError}</Body>
            </Banner>
          ) : null}

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.numberLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.form.numberLabel')}
            style={[
              styles.input,
              {
                color: palette.text,
                borderColor:
                  formNumber.trim().length > 0 && !isValidProjectDrawingCode(formNumber)
                    ? palette.danger
                    : palette.border,
              },
            ]}
            value={formNumber}
            onChangeText={setFormNumber}
            placeholder={t('teamwork.drawings.form.numberPlaceholder')}
            placeholderTextColor={palette.muted}
            autoCapitalize="characters"
            autoCorrect={false}
          />
          <Body tone="muted">{t('teamwork.drawings.form.numberHint')}</Body>

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.titleLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.form.titleLabel')}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={formTitle}
            onChangeText={setFormTitle}
            placeholder={t('teamwork.drawings.form.titlePlaceholder')}
            placeholderTextColor={palette.muted}
          />

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.disciplineLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {PROJECT_DRAWING_DISCIPLINES.map((disc) => (
              <ChoiceChip
                key={disc}
                label={t(drawingDisciplineLabelKey(disc))}
                selected={formDiscipline === disc}
                onPress={() => setFormDiscipline(disc)}
              />
            ))}
          </View>

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.sheetSizeLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.form.sheetSizeLabel')}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={formSheetSize}
            onChangeText={setFormSheetSize}
            placeholder={t('teamwork.drawings.form.sheetSizePlaceholder')}
            placeholderTextColor={palette.muted}
          />

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.scaleLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.form.scaleLabel')}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={formScale}
            onChangeText={setFormScale}
            placeholder={t('teamwork.drawings.form.scalePlaceholder')}
            placeholderTextColor={palette.muted}
          />

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.form.descriptionLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.form.descriptionLabel')}
            style={[
              styles.input,
              localStyles.textArea,
              { color: palette.text, borderColor: palette.border },
            ]}
            value={formDesc}
            onChangeText={setFormDesc}
            placeholder={t('teamwork.drawings.form.descriptionPlaceholder')}
            placeholderTextColor={palette.muted}
            multiline
          />

          <CheckboxRow
            checked={formPortalVisible}
            label={t('teamwork.drawings.form.portalVisibleLabel')}
            onToggle={() => setFormPortalVisible((v) => !v)}
          />

          <PrimaryButton
            label={
              editingDrawing
                ? t('teamwork.drawings.form.saveEdit')
                : isOfflineOrReadOnly
                  ? t('teamwork.drawings.form.saveCreateOffline')
                  : t('teamwork.drawings.form.saveCreate')
            }
            busy={savingDrawing}
            disabled={savingDrawing}
            onPress={() => void handleSaveDrawingForm()}
          />
        </ScrollView>
      </Modal>

      {/* Upload Draft / In-Review Revision Modal */}
      <Modal
        visible={uploadModalOpen}
        animationType="slide"
        onRequestClose={() => setUploadModalOpen(false)}
      >
        <ScrollView
          style={[localStyles.modalScreen, { backgroundColor: palette.background }]}
          contentContainerStyle={{ gap: 10, paddingBottom: 40 }}
        >
          <View style={styles.row}>
            <Text style={[styles.title, { color: palette.text, flex: 1 }]}>
              {t('teamwork.drawings.upload.title', { code: activeDrawing?.drawingNumber ?? '' })}
            </Text>
            <SecondaryButton
              label={t('teamwork.drawings.form.cancel')}
              onPress={() => setUploadModalOpen(false)}
            />
          </View>

          {uploadError ? (
            <Banner tone="danger">
              <Body tone="danger">{uploadError}</Body>
            </Banner>
          ) : null}

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.upload.revCodeLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.upload.revCodeLabel')}
            style={[
              styles.input,
              {
                color: palette.text,
                borderColor:
                  uploadRevCode.trim().length > 0 && !isValidProjectDrawingCode(uploadRevCode, 32)
                    ? palette.danger
                    : palette.border,
              },
            ]}
            value={uploadRevCode}
            onChangeText={setUploadRevCode}
            placeholder={t('teamwork.drawings.upload.revCodePlaceholder')}
            placeholderTextColor={palette.muted}
            autoCapitalize="characters"
            autoCorrect={false}
          />

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.upload.statusLabel')}
          </Text>
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.drawings.upload.statusDraft')}
              selected={uploadStatus === 'draft'}
              onPress={() => setUploadStatus('draft')}
            />
            <ChoiceChip
              label={t('teamwork.drawings.upload.statusInReview')}
              selected={uploadStatus === 'in_review'}
              onPress={() => setUploadStatus('in_review')}
            />
          </View>

          {mediaPort.isCameraAvailable() || mediaPort.isLibraryAvailable() ? (
            <View style={styles.actionsRow}>
              {mediaPort.isCameraAvailable() ? (
                <SecondaryButton
                  label={t('teamwork.drawings.upload.pickCamera')}
                  onPress={() => void handlePickRevisionFile('camera')}
                />
              ) : null}
              {mediaPort.isLibraryAvailable() ? (
                <SecondaryButton
                  label={t('teamwork.drawings.upload.pickLibrary')}
                  onPress={() => void handlePickRevisionFile('library')}
                />
              ) : null}
            </View>
          ) : (
            <Banner tone="info">
              <Body>{t('teamwork.drawings.upload.pickerUnavailable')}</Body>
              <SecondaryButton
                label={t('teamwork.drawings.preview.openWeb')}
                onPress={() => void handleOpenWebDrawing()}
              />
            </Banner>
          )}
          <Body tone="muted">{t('teamwork.drawings.upload.fileHint')}</Body>
          {uploadAsset ? (
            <Banner tone="info">
              <Body tone="normal">
                {t('teamwork.drawings.upload.selectedFile', {
                  name: uploadAsset.filename ?? 'ban-ve',
                  size: formatDrawingByteSize(uploadAsset.sizeBytes ?? uploadAsset.bytes?.byteLength ?? 0),
                })}
              </Body>
            </Banner>
          ) : null}

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.upload.changeSummaryLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.upload.changeSummaryLabel')}
            style={[
              styles.input,
              localStyles.textArea,
              { color: palette.text, borderColor: palette.border },
            ]}
            value={uploadChangeSummary}
            onChangeText={setUploadChangeSummary}
            placeholder={t('teamwork.drawings.upload.changeSummaryPlaceholder')}
            placeholderTextColor={palette.muted}
            multiline
          />

          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.upload.reviewNoteLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.upload.reviewNoteLabel')}
            style={[
              styles.input,
              localStyles.textArea,
              { color: palette.text, borderColor: palette.border },
            ]}
            value={uploadReviewNote}
            onChangeText={setUploadReviewNote}
            placeholder={t('teamwork.drawings.upload.reviewNotePlaceholder')}
            placeholderTextColor={palette.muted}
            multiline
          />

          <PrimaryButton
            label={
              isOfflineOrReadOnly
                ? t('teamwork.drawings.upload.submitOffline')
                : t('teamwork.drawings.upload.submitOnline')
            }
            busy={uploadingRevision}
            disabled={
              uploadingRevision ||
              (!uploadAsset && !mediaPort.isCameraAvailable() && !mediaPort.isLibraryAvailable())
            }
            onPress={() => void handleSubmitRevisionUpload()}
          />
        </ScrollView>
      </Modal>

      {/* Approve IFC Explicit Human Confirmation Modal */}
      <Modal
        visible={approveTarget !== null}
        animationType="slide"
        onRequestClose={() => {
          setApproveTarget(null);
          setApproveError(null);
        }}
      >
        <ScrollView
          style={[localStyles.modalScreen, { backgroundColor: palette.background }]}
          contentContainerStyle={{ gap: 12, paddingBottom: 40 }}
        >
          <Text style={[styles.title, { color: palette.text }]}>
            {t('teamwork.drawings.approveIfc.title')}
          </Text>
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.drawings.approveIfc.body', {
                revCode: approveTarget?.revision.revisionCode ?? '',
                drawingCode: approveTarget?.drawing.drawingNumber ?? '',
              })}
            </Body>
          </Banner>
          {approveError ? (
            <Banner tone="danger">
              <Body tone="danger">{approveError}</Body>
            </Banner>
          ) : null}
          <Text style={[localStyles.fieldLabel, { color: palette.text }]}>
            {t('teamwork.drawings.approveIfc.noteLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.drawings.approveIfc.noteLabel')}
            style={[
              styles.input,
              localStyles.textArea,
              { color: palette.text, borderColor: palette.border },
            ]}
            value={approveNote}
            onChangeText={setApproveNote}
            placeholder={t('teamwork.drawings.approveIfc.notePlaceholder')}
            placeholderTextColor={palette.muted}
            multiline
          />
          <View style={styles.actionsRow}>
            <PrimaryButton
              label={
                isOfflineOrReadOnly
                  ? t('teamwork.drawings.approveIfc.confirmOffline')
                  : t('teamwork.drawings.approveIfc.confirm')
              }
              busy={approvingIfc}
              disabled={approvingIfc}
              onPress={() => void handleConfirmApproveIfc()}
            />
            <SecondaryButton
              label={t('teamwork.drawings.form.cancel')}
              disabled={approvingIfc}
              onPress={() => {
                setApproveTarget(null);
                setApproveNote('');
                setApproveError(null);
              }}
            />
          </View>
        </ScrollView>
      </Modal>

      {/* Fullscreen Image Preview Modal */}
      <Modal
        visible={fullscreenOpen && previewState.data?.kind === 'image'}
        animationType="fade"
        onRequestClose={() => setFullscreenOpen(false)}
      >
        <View
          style={[localStyles.fullscreenContainer, { backgroundColor: palette.background }]}
        >
          <View style={styles.row}>
            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
              {activeDrawing?.drawingNumber ?? ''} · {inspectedRevision?.revisionCode ?? ''}
            </Text>
            <SecondaryButton
              label={t('teamwork.drawings.preview.closeFullscreen')}
              onPress={() => setFullscreenOpen(false)}
            />
          </View>
          {previewState.data?.kind === 'image' ? (
            <Image
              source={{ uri: previewState.data.dataUri }}
              style={localStyles.fullscreenImage}
              resizeMode="contain"
            />
          ) : null}
        </View>
      </Modal>
    </>
  );

  // ============================================================================
  // Render: Drawing Detail View
  // ============================================================================
  if (selectedDrawingId && activeDrawing) {
    const canUpload = canUploadDrawingRevision(
      activeDrawing,
      sortedRevisions.length,
      effectiveCanManage,
    );
    const canEdit = canMutateDrawing(activeDrawing, effectiveCanManage);
    const hasImmutable = hasImmutableDrawingRevisions(activeDrawing, sortedRevisions);
    const canDelete = canDeleteDrawing(activeDrawing, sortedRevisions, effectiveCanManage);
    const showPortalShare = canShareDrawingPortalLink(activeDrawing, { isOfflineOrReadOnly });
    const currentIfcRev = activeDrawing.currentRevision;

    return (
      <>
        <ScrollView
          style={styles.scrollContainer}
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl
              refreshing={detailLoading}
              onRefresh={() => void loadDrawingDetail(selectedDrawingId)}
              tintColor={palette.primary}
            />
          }
        >
          <View style={styles.row}>
            <SecondaryButton
              label={t('teamwork.drawings.backToList')}
              onPress={() => {
                detailStateRef.current = { drawingId: null, source: 'none' };
                setSelectedDrawingId(null);
                setDetail(null);
                setDetailSource('none');
                setInspectedRevisionId(null);
                setPreviewState({ revisionId: null, loading: false, data: null, error: null });
              }}
            />
            <SecondaryButton
              label={t('teamwork.drawings.refresh')}
              disabled={detailLoading || isOfflineOrReadOnly}
              onPress={() => void loadDrawingDetail(selectedDrawingId)}
            />
          </View>

          {(isOfflineOrReadOnly || listSource === 'cache' || detailSource === 'cache') &&
          (detail || snapshot) ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('teamwork.drawings.offlineBanner', {
                  time: formatIsoShort(detail?.savedAt ?? snapshot?.savedAt, locale),
                })}
              </Body>
            </Banner>
          ) : null}

          {needsMfa ? (
            <Banner tone="warn">
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('teamwork.drawings.mfaTitle')}
              </Text>
              <Body tone="warning">{t('teamwork.drawings.mfaBody')}</Body>
              {mfaFeedback ? <Body tone="muted">{mfaFeedback}</Body> : null}
              {onVerifyMfa ? (
                <PrimaryButton
                  label={t('teamwork.drawings.mfaButton')}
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

          {renderQueueCard()}

          {/* Drawing Header Card */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <View style={styles.row}>
              <Text style={[localStyles.drawingCode, { color: palette.primary }]}>
                {activeDrawing.drawingNumber}
              </Text>
              <Badge
                label={t(drawingDisciplineLabelKey(activeDrawing.discipline))}
                tone="info"
              />
              {activeDrawing.status === 'archived' ? (
                <Badge label={t('teamwork.drawings.status.archived')} tone="warn" />
              ) : null}
            </View>
            <Text style={[styles.cardTitle, { color: palette.text }]}>{activeDrawing.title}</Text>
            {(activeDrawing.sheetSize || activeDrawing.scaleLabel) ? (
              <Body tone="muted">
                {t('teamwork.drawings.detail.sheetMeta', {
                  sheet: activeDrawing.sheetSize || '-',
                  scale: activeDrawing.scaleLabel || '-',
                })}
              </Body>
            ) : null}
            {activeDrawing.description ? <Body>{activeDrawing.description}</Body> : null}

            {effectiveCanManage ? (
              <View style={styles.actionsRow}>
                {canEdit ? (
                  <SecondaryButton
                    label={t('teamwork.drawings.detail.editDrawing')}
                    disabled={busyAction || isOfflineOrReadOnly || detailSource !== 'live'}
                    onPress={() => openEditDrawingModal(activeDrawing)}
                  />
                ) : null}
                {canEdit ? (
                  <SecondaryButton
                    label={
                      activeDrawing.portalVisible
                        ? t('teamwork.drawings.detail.portalToggleOn')
                        : t('teamwork.drawings.detail.portalToggleOff')
                    }
                    disabled={busyAction || isOfflineOrReadOnly}
                    onPress={() => void handleTogglePortalVisible(activeDrawing)}
                  />
                ) : null}
                <SecondaryButton
                  label={
                    activeDrawing.status === 'active'
                      ? t('teamwork.drawings.detail.archiveDrawing')
                      : t('teamwork.drawings.detail.restoreDrawing')
                  }
                  disabled={busyAction || isOfflineOrReadOnly}
                  onPress={() => confirmArchiveOrRestore(activeDrawing)}
                />
                {canDelete ? (
                  <DangerButton
                    label={t('teamwork.drawings.detail.deleteDrawing')}
                    disabled={busyAction || isOfflineOrReadOnly}
                    onPress={() => confirmDeleteDrawing(activeDrawing)}
                  />
                ) : null}
              </View>
            ) : null}
            {effectiveCanManage && hasImmutable ? (
              <Body tone="muted">{t('teamwork.drawings.detail.deleteDrawingBlocked')}</Body>
            ) : null}
          </View>

          {/* Unmistakable IFC Construction Safety Hero Card */}
          {isDrawingIfcReady(activeDrawing) && currentIfcRev ? (
            <View
              style={[
                localStyles.safetyCard,
                { backgroundColor: palette.surface, borderColor: palette.success },
              ]}
            >
              <View style={styles.row}>
                <Text style={[localStyles.safetyTitle, { color: palette.success }]}>
                  {t('teamwork.drawings.detail.currentIfcTitle')}
                </Text>
                <Badge
                  label={t('teamwork.drawings.badge.ifcReady', {
                    code: currentIfcRev.revisionCode,
                  })}
                  tone="success"
                />
              </View>
              <Body>
                {t('teamwork.drawings.detail.currentIfcBody', {
                  code: currentIfcRev.revisionCode,
                  date: formatIsoShort(currentIfcRev.approvedAt, locale),
                })}
              </Body>
              {inspectedRevision?.id !== currentIfcRev.id ? (
                <SecondaryButton
                  label={t('teamwork.drawings.detail.jumpToIfc')}
                  onPress={() => setInspectedRevisionId(currentIfcRev.id)}
                />
              ) : null}
            </View>
          ) : (
            <View
              style={[
                localStyles.safetyCard,
                { backgroundColor: palette.warningBg, borderColor: palette.danger },
              ]}
            >
              <Text style={[localStyles.safetyTitle, { color: palette.danger }]}>
                {t('teamwork.drawings.detail.noIfcTitle')}
              </Text>
              <Body tone="danger">{t('teamwork.drawings.detail.noIfcBody')}</Body>
            </View>
          )}

          {/* Client Portal Latest-Only Share Card */}
          {activeDrawing.portalVisible && currentIfcRev ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.primary },
              ]}
            >
              <SectionHeading>{t('teamwork.drawings.detail.portalCardTitle')}</SectionHeading>
              <Body tone="muted">
                {t('teamwork.drawings.detail.portalCardBody', {
                  code: currentIfcRev.revisionCode,
                })}
              </Body>
              <View style={styles.actionsRow}>
                {onOpenSharePortal ? (
                  <SecondaryButton
                    label={t('teamwork.drawings.detail.portalOpenSheet')}
                    disabled={!showPortalShare || busyAction}
                    onPress={onOpenSharePortal}
                  />
                ) : (
                  <>
                    <SecondaryButton
                      label={t('teamwork.drawings.detail.portalCopyLink')}
                      disabled={!showPortalShare || busyAction}
                      onPress={() => void handleShareOrCopyPortalLink('copy')}
                    />
                    <SecondaryButton
                      label={t('teamwork.drawings.detail.portalShareLink')}
                      disabled={!showPortalShare || busyAction}
                      onPress={() => void handleShareOrCopyPortalLink('share')}
                    />
                  </>
                )}
              </View>
            </View>
          ) : null}

          {/* Inspected Revision Safety Banner + Authenticated Preview */}
          {inspectedRevision ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <View style={styles.row}>
                <SectionHeading>
                  {t('teamwork.drawings.preview.title', { code: inspectedRevision.revisionCode })}
                </SectionHeading>
                <Badge
                  label={t(drawingRevisionStatusLabelKey(inspectedRevision.status))}
                  tone={drawingRevisionStatusTone(inspectedRevision.status)}
                />
              </View>

              {inspectedRevision.status === 'superseded' ? (
                <Banner tone="danger">
                  <Text style={[localStyles.safetyTitle, { color: palette.danger }]}>
                    {t('teamwork.drawings.detail.supersededWarningTitle')}
                  </Text>
                  <Body tone="danger">
                    {t('teamwork.drawings.detail.supersededWarningBody', {
                      code: inspectedRevision.revisionCode,
                    })}
                  </Body>
                  {currentIfcRev ? (
                    <SecondaryButton
                      label={t('teamwork.drawings.detail.jumpToIfc')}
                      onPress={() => setInspectedRevisionId(currentIfcRev.id)}
                    />
                  ) : null}
                </Banner>
              ) : inspectedRevision.status === 'draft' ||
                inspectedRevision.status === 'in_review' ? (
                <Banner tone="warn">
                  <Text style={[localStyles.safetyTitle, { color: palette.warning }]}>
                    {t('teamwork.drawings.detail.draftWarningTitle')}
                  </Text>
                  <Body tone="warning">
                    {t('teamwork.drawings.detail.draftWarningBody', {
                      code: inspectedRevision.revisionCode,
                      status: t(drawingRevisionStatusLabelKey(inspectedRevision.status)),
                    })}
                  </Body>
                </Banner>
              ) : null}

              <Body tone="muted">{`${inspectedRevision.filename} · ${formatDrawingByteSize(inspectedRevision.byteSize)}`}</Body>

              {previewState.loading ? (
                <View style={[styles.row, { justifyContent: 'flex-start' }]}>
                  <ActivityIndicator size="small" color={palette.primary} />
                  <Body tone="muted">{t('teamwork.drawings.preview.loading')}</Body>
                </View>
              ) : previewState.error ? (
                <View style={{ gap: 8 }}>
                  <Body tone="warning">{previewState.error}</Body>
                  <SecondaryButton
                    label={t('teamwork.drawings.preview.loadButton')}
                    disabled={isOfflineOrReadOnly}
                    onPress={() => void handleLoadRevisionPreview(inspectedRevision)}
                  />
                </View>
              ) : previewState.data?.kind === 'image' ? (
                <View style={{ gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('teamwork.drawings.preview.fullscreen')}
                    onPress={() => setFullscreenOpen(true)}
                  >
                    <Image
                      source={{ uri: previewState.data.dataUri }}
                      style={localStyles.previewImage}
                      resizeMode="contain"
                    />
                  </Pressable>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.drawings.preview.fullscreen')}
                      onPress={() => setFullscreenOpen(true)}
                    />
                    <SecondaryButton
                      label={t('teamwork.drawings.preview.openWeb')}
                      onPress={() => void handleOpenWebDrawing()}
                    />
                  </View>
                </View>
              ) : previewState.data?.kind === 'pdf' ? (
                <View style={{ gap: 8 }}>
                  <Banner tone="info">
                    <Body>
                      {t('teamwork.drawings.preview.pdfReady', {
                        size: formatDrawingByteSize(previewState.data.sizeBytes),
                      })}
                    </Body>
                  </Banner>
                  <PrimaryButton
                    label={t('teamwork.drawings.preview.openWeb')}
                    onPress={() => void handleOpenWebDrawing()}
                  />
                </View>
              ) : (
                <SecondaryButton
                  label={t('teamwork.drawings.preview.loadButton')}
                  disabled={isOfflineOrReadOnly}
                  onPress={() => void handleLoadRevisionPreview(inspectedRevision)}
                />
              )}
            </View>
          ) : null}

          {/* Upload Revision Action */}
          {canUpload ? (
            <PrimaryButton
              label={t('teamwork.drawings.detail.uploadRevision')}
              onPress={openUploadRevisionModal}
            />
          ) : null}

          {/* Revision History Timeline */}
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>
              {t('teamwork.drawings.revisions.title', { count: String(sortedRevisions.length) })}
            </SectionHeading>

            {sortedRevisions.length === 0 ? (
              <Body tone="muted">{t('teamwork.drawings.revisions.empty')}</Body>
            ) : (
              sortedRevisions.map((rev) => {
                const isSelected = inspectedRevision?.id === rev.id;
                const allowApprove = canApproveIfcRevision(activeDrawing, rev, effectiveCanManage);
                const allowSupersede = canSupersedeDrawingRevision(
                  activeDrawing,
                  rev,
                  effectiveCanManage,
                );
                const allowDelete = canDeleteDrawingRevision(
                  activeDrawing,
                  rev,
                  effectiveCanManage,
                );

                return (
                  <View
                    key={rev.id}
                    style={[
                      localStyles.revisionRow,
                      {
                        borderColor:
                          rev.status === 'approved_ifc'
                            ? palette.success
                            : rev.status === 'superseded'
                              ? palette.danger
                              : isSelected
                                ? palette.primary
                                : palette.border,
                        backgroundColor: palette.background,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[localStyles.drawingCode, { color: palette.text }]}>
                        {rev.revisionCode}
                      </Text>
                      <Badge
                        label={t(drawingRevisionStatusLabelKey(rev.status))}
                        tone={drawingRevisionStatusTone(rev.status)}
                      />
                    </View>

                    <Body tone="muted">{`${rev.filename} · ${formatDrawingByteSize(rev.byteSize)} · ${formatIsoShort(rev.createdAt, locale)}`}</Body>

                    {rev.approvedAt ? (
                      <Body tone="normal">
                        {t('teamwork.drawings.revisions.approvedAt', {
                          date: formatIsoShort(rev.approvedAt, locale),
                        })}
                      </Body>
                    ) : null}
                    {rev.supersededAt ? (
                      <Body tone="danger">
                        {t('teamwork.drawings.revisions.supersededAt', {
                          date: formatIsoShort(rev.supersededAt, locale),
                        })}
                      </Body>
                    ) : null}
                    {rev.changeSummary ? (
                      <Body>
                        {t('teamwork.drawings.revisions.changeSummaryLabel', {
                          text: rev.changeSummary,
                        })}
                      </Body>
                    ) : null}
                    {rev.reviewNote ? (
                      <Body tone="muted">
                        {t('teamwork.drawings.revisions.reviewNoteLabel', {
                          text: rev.reviewNote,
                        })}
                      </Body>
                    ) : null}

                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={
                          isSelected
                            ? t('teamwork.drawings.revisions.inspecting')
                            : t('teamwork.drawings.revisions.inspect')
                        }
                        disabled={isSelected}
                        onPress={() => setInspectedRevisionId(rev.id)}
                      />
                      {allowApprove ? (
                        <PrimaryButton
                          label={t('teamwork.drawings.revisions.approveIfc')}
                          disabled={busyAction}
                          onPress={() => {
                            setApproveTarget({ drawing: activeDrawing, revision: rev });
                            setApproveNote('');
                            setApproveError(null);
                          }}
                        />
                      ) : null}
                      {allowSupersede ? (
                        <SecondaryButton
                          label={t('teamwork.drawings.revisions.supersede')}
                          disabled={busyAction}
                          onPress={() => confirmSupersedeRevision(activeDrawing, rev)}
                        />
                      ) : null}
                      {allowDelete ? (
                        <DangerButton
                          label={t('teamwork.drawings.revisions.delete')}
                          disabled={busyAction || isOfflineOrReadOnly}
                          onPress={() => confirmDeleteRevision(activeDrawing, rev)}
                        />
                      ) : null}
                    </View>
                  </View>
                );
              })
            )}
          </View>

          {/* Click-Only @Vy IFC Readiness Advisor (scoped to drawing or whole project) */}
          <DrawingsAdvisorCard
            client={client}
            projectId={projectId}
            selectedDrawingId={activeDrawing.id}
            selectedDrawingNumber={activeDrawing.drawingNumber}
            isOfflineOrReadOnly={isOfflineOrReadOnly}
            locale={locale}
            gmName={gmName}
            sharePort={sharePort}
            cachedResultsByKey={advisorResultsByKey}
            onResultCached={handleAdvisorResultCached}
            isScopeStillActive={checkStillActive}
            onSelectDrawing={handleFocusDrawingFromAdvisor}
            onNeedsMfa={() => setNeedsMfa(true)}
            onKernelError={reportKernelError}
          />
        </ScrollView>
        {renderModals()}
      </>
    );
  }

  // ============================================================================
  // Render: Drawing Register List View
  // ============================================================================
  const summary = snapshot?.summary;

  return (
    <>
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void reloadCurrentList()}
            tintColor={palette.primary}
          />
        }
      >
        <View style={styles.row}>
          <SecondaryButton label={t('teamwork.drawings.backToProject')} onPress={onBack} />
          <SecondaryButton
            label={t('teamwork.drawings.refresh')}
            disabled={refreshing || isOfflineOrReadOnly}
            onPress={() => void reloadCurrentList()}
          />
        </View>

        <View style={{ gap: 2 }}>
          <Text style={[styles.title, { color: palette.text }]}>
            {t('teamwork.drawings.title')}
          </Text>
          <Body tone="muted">{projectName}</Body>
        </View>

        {isOfflineOrReadOnly || listSource === 'cache' ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.drawings.offlineBanner', {
                time: formatIsoShort(snapshot?.savedAt ?? Date.now(), locale),
              })}
            </Body>
            {onRetryConnection ? (
              <SecondaryButton
                label={t('teamwork.drawings.retryConnection')}
                onPress={onRetryConnection}
              />
            ) : null}
          </Banner>
        ) : null}

        {isTemplate ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.drawings.templateProjectBanner')}</Body>
          </Banner>
        ) : isArchivedProject ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.drawings.archivedProjectBanner')}</Body>
          </Banner>
        ) : !effectiveCanManage ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.drawings.viewerBanner')}</Body>
          </Banner>
        ) : null}

        {needsMfa ? (
          <Banner tone="warn">
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.drawings.mfaTitle')}
            </Text>
            <Body tone="warning">{t('teamwork.drawings.mfaBody')}</Body>
            {mfaFeedback ? <Body tone="muted">{mfaFeedback}</Body> : null}
            {onVerifyMfa ? (
              <PrimaryButton
                label={t('teamwork.drawings.mfaButton')}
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

        {snapshot?.truncated ? (
          <Banner tone="info">
            <Body>
              {t(
                listSource === 'live' && !isOfflineOrReadOnly
                  ? 'teamwork.drawings.list.truncatedOnline'
                  : 'teamwork.drawings.cache.partialNotice',
                {
                  shown: String(snapshot.items.length),
                  total: String(summary?.totalDrawings ?? snapshot.items.length),
                },
              )}
            </Body>
          </Banner>
        ) : null}

        {/* KPI Summary Strip */}
        {summary ? (
          <View style={localStyles.kpiGrid}>
            <View
              style={[
                localStyles.kpiTile,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[localStyles.kpiValue, { color: palette.text }]}>
                {summary.activeDrawings}
              </Text>
              <Text style={[localStyles.kpiLabel, { color: palette.muted }]}>
                {t('teamwork.drawings.kpi.active')}
              </Text>
            </View>
            <View
              style={[
                localStyles.kpiTile,
                { backgroundColor: palette.surface, borderColor: palette.success },
              ]}
            >
              <Text style={[localStyles.kpiValue, { color: palette.success }]}>
                {summary.withCurrentIfc}
              </Text>
              <Text style={[localStyles.kpiLabel, { color: palette.muted }]}>
                {t('teamwork.drawings.kpi.approvedIfc')}
              </Text>
            </View>
            <View
              style={[
                localStyles.kpiTile,
                {
                  backgroundColor: palette.surface,
                  borderColor: summary.missingIfc > 0 ? palette.danger : palette.border,
                },
              ]}
            >
              <Text
                style={[
                  localStyles.kpiValue,
                  { color: summary.missingIfc > 0 ? palette.danger : palette.text },
                ]}
              >
                {summary.missingIfc}
              </Text>
              <Text style={[localStyles.kpiLabel, { color: palette.muted }]}>
                {t('teamwork.drawings.kpi.missingIfc')}
              </Text>
            </View>
            <View
              style={[
                localStyles.kpiTile,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[localStyles.kpiValue, { color: palette.warning }]}>
                {summary.pendingReviewRevisions}
              </Text>
              <Text style={[localStyles.kpiLabel, { color: palette.muted }]}>
                {t('teamwork.drawings.kpi.inReview')}
              </Text>
            </View>
            <View
              style={[
                localStyles.kpiTile,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[localStyles.kpiValue, { color: palette.primary }]}>
                {summary.portalVisibleCount}
              </Text>
              <Text style={[localStyles.kpiLabel, { color: palette.muted }]}>
                {t('teamwork.drawings.kpi.portalVisible')}
              </Text>
            </View>
          </View>
        ) : null}

        {renderQueueCard()}

        {effectiveCanManage ? (
          <PrimaryButton
            label={t('teamwork.drawings.newDrawingButton')}
            onPress={openCreateDrawingModal}
          />
        ) : null}

        {/* Click-Only @Vy IFC Readiness Advisor */}
        <DrawingsAdvisorCard
          client={client}
          projectId={projectId}
          selectedDrawingId={null}
          selectedDrawingNumber={null}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          locale={locale}
          gmName={gmName}
          sharePort={sharePort}
          cachedResultsByKey={advisorResultsByKey}
          onResultCached={handleAdvisorResultCached}
          isScopeStillActive={checkStillActive}
          onSelectDrawing={handleFocusDrawingFromAdvisor}
          onNeedsMfa={() => setNeedsMfa(true)}
          onKernelError={reportKernelError}
        />

        {/* Search & Filters */}
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border, gap: 8 },
          ]}
        >
          <TextInput
            accessibilityLabel={t('teamwork.drawings.searchPlaceholder')}
            style={[styles.input, { color: palette.text, borderColor: palette.border }]}
            value={searchText}
            onChangeText={setSearchText}
            placeholder={t('teamwork.drawings.searchPlaceholder')}
            placeholderTextColor={palette.muted}
          />

          <Text style={[localStyles.fieldLabel, { color: palette.muted }]}>
            {t('teamwork.drawings.filter.readinessLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {DRAWING_READINESS_FILTERS.map((f) => (
              <ChoiceChip
                key={f}
                label={t(`teamwork.drawings.filter.readiness.${f}`)}
                selected={readinessFilter === f}
                onPress={() => setReadinessFilter(f)}
              />
            ))}
          </View>

          <Text style={[localStyles.fieldLabel, { color: palette.muted }]}>
            {t('teamwork.drawings.filter.disciplineLabel')}
          </Text>
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.drawings.filter.discipline.all')}
              selected={disciplineFilter === 'all'}
              onPress={() => setDisciplineFilter('all')}
            />
            {PROJECT_DRAWING_DISCIPLINES.map((disc) => (
              <ChoiceChip
                key={disc}
                label={t(drawingDisciplineLabelKey(disc))}
                selected={disciplineFilter === disc}
                onPress={() => setDisciplineFilter(disc)}
              />
            ))}
          </View>

          <Text style={[localStyles.fieldLabel, { color: palette.muted }]}>
            {t('teamwork.drawings.filter.statusLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {DRAWING_STATUS_FILTERS.map((st) => (
              <ChoiceChip
                key={st}
                label={t(`teamwork.drawings.filter.status.${st}`)}
                selected={statusFilter === st}
                onPress={() => setStatusFilter(st)}
              />
            ))}
          </View>
        </View>

        {/* Drawing Register List */}
        {listLoading && !snapshot ? (
          <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <ActivityIndicator size="small" color={palette.primary} />
            <Body tone="muted">{t('teamwork.drawings.loading')}</Body>
          </View>
        ) : (summary?.totalDrawings ?? snapshot?.items.length ?? 0) === 0 ? (
          <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.drawings.emptyTitle')}
            </Text>
            <Body tone="muted">{t('teamwork.drawings.emptyBody')}</Body>
          </View>
        ) : filteredItems.length === 0 ? (
          <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.drawings.emptyFilteredTitle')}
            </Text>
            <Body tone="muted">{t('teamwork.drawings.emptyFilteredBody')}</Body>
            <SecondaryButton
              label={t('teamwork.drawings.resetFilters')}
              onPress={() => {
                setSearchText('');
                setDisciplineFilter('all');
                setReadinessFilter('all');
                setStatusFilter('active');
              }}
            />
          </View>
        ) : (
          filteredItems.map((item) => {
            const ifcReady = isDrawingIfcReady(item);
            const hasPending = hasDrawingPendingNewerRevision(item);
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={`${item.drawingNumber} · ${item.title}`}
                onPress={() => handleOpenDrawing(item.id)}
                style={[
                  styles.card,
                  {
                    backgroundColor: palette.surface,
                    borderColor: ifcReady ? palette.success : palette.border,
                    minHeight: 48,
                  },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[localStyles.drawingCode, { color: palette.primary }]}>
                    {item.drawingNumber}
                  </Text>
                  <Badge label={t(drawingDisciplineLabelKey(item.discipline))} tone="info" />
                </View>

                <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

                <View style={styles.actionsRow}>
                  {ifcReady && item.currentRevision ? (
                    <Badge
                      label={t('teamwork.drawings.badge.ifcReady', {
                        code: item.currentRevision.revisionCode,
                      })}
                      tone="success"
                    />
                  ) : (
                    <Badge label={t('teamwork.drawings.badge.noIfc')} tone="danger" />
                  )}

                  {hasPending && item.latestRevision ? (
                    <Badge
                      label={t('teamwork.drawings.badge.newerPending', {
                        code: item.latestRevision.revisionCode,
                      })}
                      tone="warn"
                    />
                  ) : null}

                  {item.portalVisible ? (
                    <Badge
                      label={t('teamwork.drawings.badge.portalLatestOnly')}
                      tone="info"
                    />
                  ) : null}
                </View>

                <Body tone="muted">
                  {`${t('teamwork.drawings.badge.revisionCount', {
                    count: String(item.revisionCount),
                  })}${item.sheetSize ? ` · ${item.sheetSize}` : ''}${item.scaleLabel ? ` · ${item.scaleLabel}` : ''}`}
                </Body>
              </Pressable>
            );
          })
        )}
      </ScrollView>
      {renderModals()}
    </>
  );
}
