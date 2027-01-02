// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Visual Deliverable Proofing Sheet (Wave 39A Slice 1, issue #12299):
// Proof list with summary & filters, manager-gated create/edit/archive, revision switcher & multipart upload,
// authenticated header-only image tap-to-pin canvas (letterbox-accurate contained rect) & safe PDF page viewer,
// numbered pin markup (with tainted client badges, resolve/reopen, 1-tap convert to task), internal Approve/Request
// Changes bar, and click-only metered @{gm} Proof Feedback Advisor with human-confirmed follow-up task proposals.
// Works 100% with AI off; offline mode renders scoped Keychain-cached read-only snapshot and blocks all writes.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Clipboard,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  TextInput,
  View,
  type GestureResponderEvent,
  type ImageLoadEvent,
  type LayoutChangeEvent,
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
import { t, teamworkProofsCache } from '../../runtime.ts';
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
  formatDateTimeShort,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type {
  CachedProjectProofsSnapshot,
  CachedProofDetailSnapshot,
  CachedProofItem,
  CachedProofKind,
  CachedProofPinItem,
  CachedProofRevisionItem,
  TeamworkProofsCache,
} from './proofs-cache.ts';
import {
  MAX_PROOF_DECISION_NOTE_LEN,
  MAX_PROOF_DESC_LEN,
  MAX_PROOF_PIN_BODY_LEN,
  MAX_PROOF_REVISION_NOTES_LEN,
  MAX_PROOF_TITLE_LEN,
  PROOF_EDITABLE_STATUSES,
  PROOF_KINDS,
  adviseProjectProofOnServer,
  applyProjectProofProposalOnServer,
  archiveProjectProofOnServer,
  buildProjectProofWebUrl,
  buildProofAdvisorRunSig,
  buildProofUpdatePatch,
  buildProposalIdempotencyActionKey,
  canCreateProofPin,
  canDecideProof,
  canUploadProofRevision,
  classifyProofFatalAction,
  computeContainedImageRect,
  createProofAdvisorRequestFence,
  createProjectProofOnServer,
  createProjectProofPinOnServer,
  createProofsActionLock,
  decideProjectProofOnServer,
  fetchProjectProofRevisionPreviewOnServer,
  filterProjectProofs,
  formatBytesShort,
  isProofAdvisorRunSigCurrent,
  isTargetProofActive,
  linkProjectProofPinTaskOnServer,
  loadProjectProofDetailFromServer,
  loadProjectProofsFromServer,
  normalizeManualPercentCoord,
  percentStringToPositionRatio,
  proofAdvisorChangeKindLabelKey,
  proofAdvisorFlagLabelKey,
  proofAdvisorPriorityLabelKey,
  proofAdvisorPriorityTone,
  proofKindLabelKey,
  proofStatusLabelKey,
  proofStatusTone,
  purgeProofsCacheOnError,
  resolveEligibleProposalPinIds,
  resolveProjectProofPinOnServer,
  selectPinsForRevision,
  sharedProofsIdempotencyStore,
  shouldReloadProofAfterMutationOutcome,
  shouldRetainProofIdempotencyKeyAfterError,
  sortProofRevisionsNewestFirst,
  tapToProofPercentCoords,
  updateProjectProofOnServer,
  uploadProjectProofRevisionOnServer,
  validateProofRevisionAsset,
  type ProofAdvisorApiResult,
  type ProofAdvisorTaskProposal,
  type ProofEditableStatus,
  type ProofRevisionPreviewData,
  type ProofStatusFilter,
  type ProofsActionOutcome,
  type ProofsClient,
  type ScopedProofsIdempotencyStore,
} from './proofs-model.ts';

export interface ProjectProofsTarget {
  projectId: string;
  projectName: string;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectProofsSheetProps {
  client: ProofsClient;
  getAccessToken: () => Promise<string | null>;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  canManageFallback: boolean;
  canWriteFallback: boolean;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: RandomBytesPort;
  cache?: TeamworkProofsCache;
  idempotencyStore?: ScopedProofsIdempotencyStore;
  mediaPort?: ReceiptMediaPort;
  blobPort?: ReceiptBlobPort;
  sharePort?: SharePort;
  fetchFn?: typeof fetch;
  externalWeb?: { openWeb(url: string, allowedOrigin: string): Promise<boolean> };
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function mapRevisionValidationReasonToText(code: string | null): string {
  switch (code) {
    case 'REVISION_UNSUPPORTED_TYPE':
    case 'UNSUPPORTED_FILE_TYPE':
      return t('teamwork.proofs.revisions.validationUnsupported');
    case 'REVISION_TOO_LARGE':
      return t('teamwork.proofs.revisions.validationTooLarge');
    case 'REVISION_EMPTY':
      return t('teamwork.proofs.revisions.validationEmpty');
    case 'REVISION_INVALID_SOURCE':
      return t('teamwork.proofs.revisions.validationSource');
    default:
      return t('teamwork.proofs.error.generic');
  }
}

export function ProjectProofsSheet(props: ProjectProofsSheetProps) {
  const {
    client,
    getAccessToken,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    canManageFallback,
    canWriteFallback,
    locale,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    cache = teamworkProofsCache,
    idempotencyStore = sharedProofsIdempotencyStore,
    mediaPort = deviceReceiptMedia,
    blobPort = deviceReceiptBlobPort,
    sharePort: providedSharePort,
    fetchFn,
    externalWeb = externalBrowser,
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

  // Hold unstable parent callbacks in refs so parent re-renders never abort/re-trigger fetches or preview downloads.
  const getAccessTokenRef = useRef(getAccessToken);
  getAccessTokenRef.current = getAccessToken;
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const fetchFnRef = useRef(fetchFn);
  fetchFnRef.current = fetchFn;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;

  const scopeKey = `${serverUrl}|${orgId ?? ''}|${orgSlug}|${userId ?? ''}|${projectId}`;
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;

  const cacheScope = useMemo(
    () => (orgId && userId ? { serverUrl, orgId, orgSlug, userId } : null),
    [serverUrl, orgId, orgSlug, userId],
  );

  const actionLockRef = useRef(createProofsActionLock());
  const advisorFenceRef = useRef(createProofAdvisorRequestFence());
  const listLoadSeqRef = useRef(0);
  const detailLoadSeqRef = useRef(0);

  // List state
  const [snapshot, setSnapshot] = useState<CachedProjectProofsSnapshot | null>(null);
  const snapshotRef = useRef<CachedProjectProofsSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [statusFilter, setStatusFilter] = useState<ProofStatusFilter>('all');
  const [kindFilter, setKindFilter] = useState<CachedProofKind | 'all'>('all');
  const [includeArchived, setIncludeArchived] = useState(false);

  // Create form state (portalVisible is always false on create because new proofs have 0 revisions)
  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createKind, setCreateKind] = useState<CachedProofKind>('design');
  const [creating, setCreating] = useState(false);

  // Detail state
  const [selectedProofId, setSelectedProofId] = useState<string | null>(null);
  const selectedProofIdRef = useRef<string | null>(null);
  selectedProofIdRef.current = selectedProofId;
  const [detail, setDetail] = useState<CachedProofDetailSnapshot | null>(null);
  const detailRef = useRef<CachedProofDetailSnapshot | null>(null);
  detailRef.current = detail;
  const [detailIsLive, setDetailIsLive] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(null);
  const [pdfPageNo, setPdfPageNo] = useState(1);

  // Edit proof form state
  const [editOpen, setEditOpen] = useState(false);
  const [editBaselineProof, setEditBaselineProof] = useState<CachedProofItem | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editKind, setEditKind] = useState<CachedProofKind>('design');
  const [editStatus, setEditStatus] = useState<ProofEditableStatus>('in_review');
  const [editPortalVisible, setEditPortalVisible] = useState(false);
  const [editStatusTouched, setEditStatusTouched] = useState(false);
  const [editPortalVisibleTouched, setEditPortalVisibleTouched] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [archiving, setArchiving] = useState(false);

  // Revision upload state
  const [revisionNotes, setRevisionNotes] = useState('');
  const [uploadingRevision, setUploadingRevision] = useState(false);

  // Authenticated revision preview state (in-memory only, cleared on switch/unmount/org-switch)
  const [previewState, setPreviewState] = useState<{
    revisionId: string | null;
    loading: boolean;
    error: boolean;
    data: ProofRevisionPreviewData | null;
  }>({ revisionId: null, loading: false, error: false, data: null });
  const [previewRetryTick, setPreviewRetryTick] = useState(0);
  const [canvasContainer, setCanvasContainer] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [imageNaturalSize, setImageNaturalSize] = useState<{
    width: number;
    height: number;
  } | null>(null);

  // Pin composer & actions state
  const [draftXPct, setDraftXPct] = useState('50.0000');
  const [draftYPct, setDraftYPct] = useState('50.0000');
  const [pinBody, setPinBody] = useState('');
  const [creatingPin, setCreatingPin] = useState(false);
  const [busyPinId, setBusyPinId] = useState<string | null>(null);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);

  // Decision state
  const [decisionNote, setDecisionNote] = useState('');
  const [deciding, setDeciding] = useState(false);

  // Click-only @Vy Proof Advisor state
  const [advisorRunning, setAdvisorRunning] = useState(false);
  const advisorRunningRef = useRef(false);
  const [advisorResult, setAdvisorResult] = useState<ProofAdvisorApiResult | null>(null);
  const advisorScopeSigRef = useRef<string | null>(null);
  const advisorRunSeqRef = useRef<number | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [replyDraftText, setReplyDraftText] = useState('');
  const [confirmedProposalIds, setConfirmedProposalIds] = useState<ReadonlySet<string>>(new Set());
  const [appliedProposalCounts, setAppliedProposalCounts] = useState<Readonly<Record<string, number>>>({});
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);

  const isStillCurrent = useCallback((expectedScopeKey: string) => {
    if (activeScopeKeyRef.current !== expectedScopeKey) return false;
    if (isScopeStillActiveRef.current && !isScopeStillActiveRef.current()) return false;
    return true;
  }, []);

  const isStillCurrentProof = useCallback(
    (expectedScopeKey: string, expectedProofId: string) =>
      isStillCurrent(expectedScopeKey) && selectedProofIdRef.current === expectedProofId,
    [isStillCurrent],
  );

  // Reset all in-memory preview, advisor, and detail state on tenant/project switch.
  useEffect(() => {
    detailLoadSeqRef.current += 1;
    advisorFenceRef.current.invalidate();
    setAccessDenied(false);
    advisorRunningRef.current = false;
    setAdvisorRunning(false);
    setSelectedProofId(null);
    selectedProofIdRef.current = null;
    setDetail(null);
    setDetailIsLive(false);
    setEditOpen(false);
    setEditBaselineProof(null);
    setRevisionNotes('');
    setSelectedRevisionId(null);
    setImageNaturalSize(null);
    setPreviewState({ revisionId: null, loading: false, error: false, data: null });
    setAdvisorResult(null);
    advisorRunSeqRef.current = null;
    advisorScopeSigRef.current = null;
    setAdvisorError(null);
    setReplyDraftText('');
    setConfirmedProposalIds(new Set());
    setAppliedProposalCounts({});
    setFeedback(null);
  }, [scopeKey]);

  const effectiveCanManage = accessDenied
    ? false
    : (detail?.canManage ?? snapshot?.canManage ?? canManageFallback);
  const effectiveCanWrite = accessDenied ? false : effectiveCanManage || canWriteFallback;

  const mapOutcomeErrorMessage = useCallback(
    (outcome: Extract<ProofsActionOutcome<never>, { ok: false }>): string => {
      if (outcome.kind === 'forbidden') return t('teamwork.proofs.error.forbidden');
      if (outcome.kind === 'conflict') {
        return outcome.message || t('teamwork.proofs.error.conflict');
      }
      if (outcome.kind === 'offline') return t('teamwork.proofs.offlineWriteBlocked');
      if (outcome.kind === 'validation') {
        if (outcome.code?.startsWith('REVISION_') || outcome.code === 'UNSUPPORTED_FILE_TYPE') {
          return mapRevisionValidationReasonToText(outcome.code);
        }
        if (outcome.code === 'HUMAN_CONFIRMATION_REQUIRED') {
          return t('teamwork.proofs.advisor.confirmRequired', { gm: gmName });
        }
        if (outcome.code === 'INVALID_COORDS') return t('teamwork.proofs.pins.coordInvalid');
        if (outcome.code === 'INVALID_PIN_BODY') return t('teamwork.proofs.pins.bodyRequired');
        if (outcome.code === 'INVALID_TITLE') return t('teamwork.proofs.form.titleRequired');
        if (outcome.message) return outcome.message;
      }
      return outcome.message || t('teamwork.proofs.error.generic');
    },
    [gmName],
  );

  const clearDetailViewState = useCallback(() => {
    detailLoadSeqRef.current += 1;
    advisorFenceRef.current.invalidate();
    setDetailLoading(false);
    advisorRunningRef.current = false;
    setAdvisorRunning(false);
    setDetail(null);
    setDetailIsLive(false);
    setEditOpen(false);
    setEditBaselineProof(null);
    setRevisionNotes('');
    setSelectedRevisionId(null);
    setImageNaturalSize(null);
    setPreviewState({ revisionId: null, loading: false, error: false, data: null });
    setAdvisorResult(null);
    advisorRunSeqRef.current = null;
    advisorScopeSigRef.current = null;
    setAdvisorError(null);
  }, []);

  const clearAllProofsState = useCallback(() => {
    clearDetailViewState();
    setSnapshot(null);
    setSelectedProofId(null);
    selectedProofIdRef.current = null;
    setCreateOpen(false);
  }, [clearDetailViewState]);

  const loadListRef = useRef<((options?: { isRefresh?: boolean }) => Promise<void>) | null>(null);
  const loadDetailRef = useRef<
    ((proofId: string, options?: { preferredRevisionId?: string | null }) => Promise<void>) | null
  >(null);

  const handleFatalOutcomeSideEffects = useCallback(
    async (
      outcome: Extract<ProofsActionOutcome<never>, { ok: false }>,
      options: { source: 'list' | 'detail' | 'preview' | 'mutation'; proofId: string | null },
    ) => {
      const { source, proofId } = options;
      const action = classifyProofFatalAction(outcome, source);
      const activeMatchesProof = isTargetProofActive(selectedProofIdRef.current, proofId);

      if (action === 'none' || action === 'preview-only') {
        if (shouldReloadProofAfterMutationOutcome(outcome, source)) {
          if (proofId && activeMatchesProof) {
            void loadDetailRef.current?.(proofId);
          }
          void loadListRef.current?.({ isRefresh: true });
        }
        return;
      }

      if (action === 'refresh-permissions') {
        setFeedback({ tone: 'danger', text: t('teamwork.proofs.error.forbidden') });
        if (proofId && activeMatchesProof) {
          void loadDetailRef.current?.(proofId);
        }
        void loadListRef.current?.({ isRefresh: true });
        return;
      }

      if (action === 'mfa') {
        setNeedsMfa(true);
        if ((source === 'detail' || source === 'preview') && activeMatchesProof) {
          clearDetailViewState();
        }
      } else if (action === 'clear-all') {
        if (outcome.kind === 'module-disabled') {
          setModuleDisabled(true);
        } else {
          setErrorText(
            outcome.kind === 'forbidden'
              ? t('teamwork.proofs.error.forbidden')
              : t('teamwork.proofs.loadError'),
          );
        }
        setAccessDenied(true);
        clearAllProofsState();
      } else if (action === 'drop-proof') {
        if (activeMatchesProof) {
          clearDetailViewState();
          setSelectedProofId(null);
          selectedProofIdRef.current = null;
          setFeedback({ tone: 'warn', text: mapOutcomeErrorMessage(outcome) });
        }
        if (proofId) {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  items: prev.items.filter((it) => it.id !== proofId),
                  details: prev.details.filter((d) => d.proof.id !== proofId),
                }
              : prev,
          );
        }
      } else if (action === 'drop-detail') {
        if (activeMatchesProof) {
          clearDetailViewState();
          if (source === 'detail') {
            setDetailError(t('teamwork.proofs.detailLoadError'));
          }
        }
        if (proofId) {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  details: prev.details.filter((d) => d.proof.id !== proofId),
                }
              : prev,
          );
        }
      }

      await purgeProofsCacheOnError(
        cache,
        { serverUrl, orgId, orgSlug, userId },
        projectId,
        outcome.kind,
        { code: outcome.code, proofId },
      );
    },
    [
      cache,
      serverUrl,
      orgId,
      orgSlug,
      userId,
      projectId,
      clearAllProofsState,
      clearDetailViewState,
      mapOutcomeErrorMessage,
    ],
  );

  const loadList = useCallback(
    async (options?: { isRefresh?: boolean }) => {
      const seq = (listLoadSeqRef.current += 1);
      const capturedScope = scopeKey;
      const startEpoch = cache.epoch();
      if (options?.isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setErrorText(null);
      setNeedsMfa(false);
      setModuleDisabled(false);

      // Hydrate from Keychain cache ONLY when no live snapshot for this project is in memory yet
      // (avoids overwriting a live 200-item list with the 60-item clipped offline copy on refresh).
      let cachedProject: CachedProjectProofsSnapshot | null = null;
      if (!snapshotRef.current || snapshotRef.current.projectId !== projectId) {
        if (cacheScope) {
          cachedProject = await cache.loadProject(cacheScope, projectId).catch(() => null);
        } else {
          const bySlug = await cache
            .loadByVerifiedSlug(serverUrl, orgSlug, userId)
            .catch(() => null);
          cachedProject = bySlug?.projects.find((p) => p.projectId === projectId) ?? null;
        }
        if (cachedProject && isStillCurrent(capturedScope) && seq === listLoadSeqRef.current) {
          setSnapshot(cachedProject);
        }
      }

      if (isOfflineOrReadOnly) {
        if (isStillCurrent(capturedScope) && seq === listLoadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
        return;
      }

      const outcome = await loadProjectProofsFromServer(
        client,
        { projectId, projectName, includeArchived },
        (err) => onKernelErrorRef.current?.(err),
      );
      if (!isStillCurrent(capturedScope) || seq !== listLoadSeqRef.current) return;

      if (outcome.ok) {
        setAccessDenied(false);
        setSnapshot((prev) => ({
          ...outcome.value,
          details: prev?.details ?? cachedProject?.details ?? [],
        }));
        if (cacheScope) {
          await cache
            .saveProject(cacheScope, outcome.value, { expectedEpoch: startEpoch })
            .catch(() => undefined);
        }
      } else {
        await handleFatalOutcomeSideEffects(outcome, { source: 'list', proofId: null });
        if (!isStillCurrent(capturedScope) || seq !== listLoadSeqRef.current) return;
        const fatalAction = classifyProofFatalAction(outcome, 'list');
        if (
          fatalAction === 'none' &&
          (outcome.kind !== 'offline' || (!cachedProject && !snapshotRef.current))
        ) {
          setErrorText(t('teamwork.proofs.loadError'));
        }
      }
      setLoading(false);
      setRefreshing(false);
    },
    [
      scopeKey,
      cache,
      cacheScope,
      projectId,
      serverUrl,
      orgSlug,
      userId,
      isStillCurrent,
      isOfflineOrReadOnly,
      client,
      projectName,
      includeArchived,
      handleFatalOutcomeSideEffects,
    ],
  );

  const loadDetail = useCallback(
    async (proofId: string, options?: { preferredRevisionId?: string | null }) => {
      const seq = (detailLoadSeqRef.current += 1);
      const capturedScope = scopeKey;
      const startEpoch = cache.epoch();
      const requestedRevisionId = options?.preferredRevisionId ?? null;
      setDetailLoading(true);
      setDetailError(null);

      // Hydrate from cached snapshot ONLY when no live detail for this proof is currently loaded,
      // and avoid overwriting a newer requested revision ID with a stale cached revision.
      const cachedDetail = snapshotRef.current?.details.find((d) => d.proof.id === proofId) ?? null;
      if (cachedDetail && detailRef.current?.proof.id !== proofId) {
        setDetail(cachedDetail);
        setDetailIsLive(false);
        if (isOfflineOrReadOnly) {
          const sortedCached = sortProofRevisionsNewestFirst(cachedDetail.revisions);
          setSelectedRevisionId(
            requestedRevisionId && sortedCached.some((r) => r.id === requestedRevisionId)
              ? requestedRevisionId
              : (sortedCached[0]?.id ?? null),
          );
        }
      }

      if (isOfflineOrReadOnly) {
        setDetailLoading(false);
        return;
      }

      const outcome = await loadProjectProofDetailFromServer(
        client,
        { projectId, proofId },
        (err) => onKernelErrorRef.current?.(err),
      );
      if (
        !isStillCurrentProof(capturedScope, proofId) ||
        seq !== detailLoadSeqRef.current
      ) {
        return;
      }

      if (outcome.ok) {
        setAccessDenied(false);
        setNeedsMfa(false);
        setDetail(outcome.value);
        setDetailIsLive(true);
        const sortedRevs = sortProofRevisionsNewestFirst(outcome.value.revisions);
        setSelectedRevisionId((prev) => {
          if (requestedRevisionId && sortedRevs.some((r) => r.id === requestedRevisionId)) {
            return requestedRevisionId;
          }
          if (prev && sortedRevs.some((r) => r.id === prev)) {
            return prev;
          }
          return sortedRevs[0]?.id ?? null;
        });
        // Merge fresh detail back into in-memory snapshot so offline fallback stays current.
        setSnapshot((prev) => {
          if (!prev) return prev;
          const otherDetails = prev.details.filter((d) => d.proof.id !== proofId);
          const updatedItems = prev.items.map((it) =>
            it.id === proofId ? outcome.value.proof : it,
          );
          return {
            ...prev,
            items: updatedItems,
            details: [outcome.value, ...otherDetails].slice(0, 6),
          };
        });
        if (cacheScope) {
          await cache
            .saveProofDetail(cacheScope, projectId, outcome.value, { expectedEpoch: startEpoch })
            .catch(() => undefined);
        }
      } else {
        await handleFatalOutcomeSideEffects(outcome, { source: 'detail', proofId });
        if (
          !isStillCurrentProof(capturedScope, proofId) ||
          seq !== detailLoadSeqRef.current
        ) {
          return;
        }
        if (outcome.kind !== 'offline' || (!cachedDetail && detailRef.current?.proof.id !== proofId)) {
          setDetailError(t('teamwork.proofs.detailLoadError'));
        }
      }
      setDetailLoading(false);
    },
    [
      scopeKey,
      cache,
      cacheScope,
      isOfflineOrReadOnly,
      client,
      projectId,
      isStillCurrentProof,
      handleFatalOutcomeSideEffects,
    ],
  );

  loadListRef.current = loadList;
  loadDetailRef.current = loadDetail;

  useEffect(() => {
    void loadList();
    if (selectedProofIdRef.current) {
      void loadDetail(selectedProofIdRef.current);
    }
  }, [loadList, loadDetail, refreshToken]);

  const openProofDetail = useCallback(
    (proof: CachedProofItem) => {
      detailLoadSeqRef.current += 1;
      advisorFenceRef.current.invalidate();
      advisorRunningRef.current = false;
      setAdvisorRunning(false);
      setSelectedProofId(proof.id);
      selectedProofIdRef.current = proof.id;
      setDetail(null);
      setDetailIsLive(false);
      setSelectedRevisionId(proof.latestRevisionId);
      setImageNaturalSize(null);
      setPdfPageNo(1);
      setEditOpen(false);
      setEditBaselineProof(null);
      setRevisionNotes('');
      setEditTitle(proof.title);
      setEditDesc(proof.description ?? '');
      setEditKind(proof.deliverableKind);
      setEditStatus(proof.status === 'draft' ? 'draft' : 'in_review');
      setEditPortalVisible(proof.portalVisible);
      setPinBody('');
      setDecisionNote('');
      setSelectedPinId(null);
      setAdvisorResult(null);
      advisorRunSeqRef.current = null;
      advisorScopeSigRef.current = null;
      setAdvisorError(null);
      setReplyDraftText('');
      setConfirmedProposalIds(new Set());
      setAppliedProposalCounts({});
      setFeedback(null);
      setPreviewState({ revisionId: null, loading: false, error: false, data: null });
      void loadDetail(proof.id, { preferredRevisionId: proof.latestRevisionId });
    },
    [loadDetail],
  );

  const closeProofDetail = useCallback(() => {
    detailLoadSeqRef.current += 1;
    advisorFenceRef.current.invalidate();
    advisorRunningRef.current = false;
    setAdvisorRunning(false);
    setSelectedProofId(null);
    selectedProofIdRef.current = null;
    setDetail(null);
    setDetailIsLive(false);
    setEditOpen(false);
    setEditBaselineProof(null);
    setRevisionNotes('');
    setSelectedRevisionId(null);
    setImageNaturalSize(null);
    setPreviewState({ revisionId: null, loading: false, error: false, data: null });
    setAdvisorResult(null);
    advisorRunSeqRef.current = null;
    advisorScopeSigRef.current = null;
    setAdvisorError(null);
    setFeedback(null);
  }, []);

  const sortedRevisions = useMemo(
    () => (detail ? sortProofRevisionsNewestFirst(detail.revisions) : []),
    [detail],
  );

  const activeRevision: CachedProofRevisionItem | null = useMemo(() => {
    if (sortedRevisions.length === 0) return null;
    if (selectedRevisionId) {
      const found = sortedRevisions.find((r) => r.id === selectedRevisionId);
      if (found) return found;
    }
    return sortedRevisions[0] ?? null;
  }, [sortedRevisions, selectedRevisionId]);

  const revisionNumberById = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of sortedRevisions) {
      map.set(r.id, r.revisionNo);
    }
    return map;
  }, [sortedRevisions]);

  const activeRevisionId = activeRevision?.id ?? null;
  const activeRevisionPageCount = activeRevision?.pageCount ?? null;

  // Reset image natural size ONLY when switching to a different revision ID (NOT when reloading
  // detail for the same revision after pin create/resolve/convert or pull-to-refresh).
  useEffect(() => {
    setImageNaturalSize(null);
  }, [activeRevisionId]);

  // Re-seed untouched status/portalVisible controls when live proof updates while Edit form is open.
  const liveProofStatus = detail?.proof.status ?? null;
  const liveProofPortalVisible = detail?.proof.portalVisible ?? null;
  useEffect(() => {
    if (!editOpen || liveProofStatus === null || liveProofPortalVisible === null) return;
    if (!editStatusTouched && (liveProofStatus === 'draft' || liveProofStatus === 'in_review')) {
      setEditStatus(liveProofStatus);
    }
    if (!editPortalVisibleTouched) {
      setEditPortalVisible(liveProofPortalVisible);
    }
  }, [editOpen, liveProofStatus, liveProofPortalVisible, editStatusTouched, editPortalVisibleTouched]);

  // Clamp PDF page number whenever active revision or page count changes.
  useEffect(() => {
    if (activeRevisionPageCount === null) {
      setPdfPageNo(1);
      return;
    }
    setPdfPageNo((prev) => Math.max(1, Math.min(activeRevisionPageCount, prev)));
  }, [activeRevisionId, activeRevisionPageCount]);

  // Authenticated header-only revision fetch for images ONLY (skips PDF to avoid downloading up to 25 MiB unnecessarily).
  // Cleans up in-memory data URI on revision switch, unmount, or org switch.
  useEffect(() => {
    const revId = activeRevision?.id ?? null;
    const revMime = activeRevision?.contentType ?? null;
    if (!revId || isOfflineOrReadOnly || revMime === 'application/pdf') {
      setPreviewState({ revisionId: revId, loading: false, error: false, data: null });
      return;
    }
    const controller = new AbortController();
    const capturedScope = scopeKey;
    const capturedProofId = selectedProofIdRef.current;
    setPreviewState({ revisionId: revId, loading: true, error: false, data: null });

    void fetchProjectProofRevisionPreviewOnServer(
      {
        serverUrl,
        orgSlug,
        revisionId: revId,
        signal: controller.signal,
      },
      {
        fetchFn: fetchFnRef.current,
        getAccessToken: () => getAccessTokenRef.current(),
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      },
    ).then((outcome) => {
      if (controller.signal.aborted || !isStillCurrent(capturedScope)) return;
      if (outcome.ok) {
        setPreviewState({ revisionId: revId, loading: false, error: false, data: outcome.value });
      } else {
        void handleFatalOutcomeSideEffects(outcome, {
          source: 'preview',
          proofId: capturedProofId,
        });
        setPreviewState({ revisionId: revId, loading: false, error: true, data: null });
      }
    });

    return () => {
      controller.abort();
      setPreviewState({ revisionId: null, loading: false, error: false, data: null });
    };
  }, [
    activeRevision?.id,
    activeRevision?.contentType,
    isOfflineOrReadOnly,
    scopeKey,
    serverUrl,
    orgSlug,
    isStillCurrent,
    handleFatalOutcomeSideEffects,
    previewRetryTick,
  ]);

  const activeRevisionPins = useMemo(() => {
    if (!detail || !activeRevision) return [];
    return selectPinsForRevision(detail.pins, activeRevision.id);
  }, [detail, activeRevision]);

  const activePins = useMemo(() => {
    if (!activeRevision) return [];
    if (activeRevision.contentType !== 'application/pdf') return activeRevisionPins;
    return activeRevisionPins.filter((pin) => pin.pageNo === pdfPageNo);
  }, [activeRevision, activeRevisionPins, pdfPageNo]);

  const containedRect = useMemo(
    () => computeContainedImageRect(canvasContainer, imageNaturalSize),
    [canvasContainer, imageNaturalSize],
  );

  // Handlers
  async function handleCreateProof() {
    if (isOfflineOrReadOnly || !effectiveCanManage) {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.offlineWriteBlocked') });
      return;
    }
    if (!createTitle.trim()) {
      setFeedback({ tone: 'danger', text: t('teamwork.proofs.form.titleRequired') });
      return;
    }
    const normTitle = createTitle.trim();
    const normDesc = createDesc.trim();
    const actionKey = `create:${projectId}:${createKind}:${normTitle}:${normDesc}`;
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setCreating(true);
      setFeedback(null);
      try {
        const outcome = await createProjectProofOnServer(
          client,
          {
            projectId,
            title: normTitle,
            description: normDesc || null,
            deliverableKind: createKind,
            portalVisible: false,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          setCreateOpen(false);
          setCreateTitle('');
          setCreateDesc('');
          setFeedback({
            tone: 'info',
            text: t('teamwork.proofs.create.success', { code: outcome.value.proof.code }),
          });
          await loadList({ isRefresh: true });
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId: null });
          setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
        }
      } finally {
        if (isStillCurrent(capturedScope)) setCreating(false);
      }
    });
  }

  async function handleUpdateProof() {
    if (!detail || !detailIsLive || isOfflineOrReadOnly || !effectiveCanManage) return;
    if (!editTitle.trim()) {
      setFeedback({ tone: 'danger', text: t('teamwork.proofs.form.titleRequired') });
      return;
    }
    const proof = detail.proof;
    const baseline =
      editBaselineProof && editBaselineProof.id === proof.id ? editBaselineProof : proof;
    const { patch, hasChanges } = buildProofUpdatePatch(
      baseline,
      {
        title: editTitle,
        description: editDesc,
        deliverableKind: editKind,
        status: editStatus,
        portalVisible: editPortalVisible,
        statusTouched: editStatusTouched,
        portalVisibleTouched: editPortalVisibleTouched,
      },
      proof,
    );
    if (!hasChanges) {
      setEditOpen(false);
      setEditBaselineProof(null);
      return;
    }
    const actionKey = `update:${proof.id}:${proof.updatedAt}:${JSON.stringify(patch)}`;
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setSavingEdit(true);
      setFeedback(null);
      try {
        const outcome = await updateProjectProofOnServer(
          client,
          {
            projectId,
            proofId: proof.id,
            ...patch,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          if (selectedProofIdRef.current === proof.id) {
            setEditOpen(false);
            setFeedback({ tone: 'info', text: t('teamwork.proofs.edit.success') });
            await Promise.all([loadDetail(proof.id), loadList({ isRefresh: true })]);
          } else {
            await loadList({ isRefresh: true });
          }
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId: proof.id });
          if (selectedProofIdRef.current === proof.id) {
            setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setSavingEdit(false);
      }
    });
  }

  function handleConfirmArchive(proof: CachedProofItem) {
    if (isOfflineOrReadOnly || !effectiveCanManage || proof.status === 'archived') return;
    Alert.alert(
      t('teamwork.proofs.archive.confirmTitle', { code: proof.code }),
      t('teamwork.proofs.archive.confirmBody'),
      [
        { text: t('teamwork.proofs.create.cancel'), style: 'cancel' },
        {
          text: t('teamwork.proofs.archive.confirmAction'),
          style: 'destructive',
          onPress: () => {
            const actionKey = `archive:${proof.id}`;
            const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
            const capturedScope = scopeKey;
            void actionLockRef.current.run(async () => {
              setArchiving(true);
              setFeedback(null);
              try {
                const outcome = await archiveProjectProofOnServer(
                  client,
                  { projectId, proofId: proof.id, idempotencyKey },
                  (err) => onKernelErrorRef.current?.(err),
                );
                if (!isStillCurrent(capturedScope)) return;
                if (outcome.ok) {
                  idempotencyStore.clearKey(scopeKey, actionKey);
                  if (selectedProofIdRef.current === proof.id) {
                    setFeedback({
                      tone: 'info',
                      text: t('teamwork.proofs.archive.success', { code: proof.code }),
                    });
                    await Promise.all([loadDetail(proof.id), loadList({ isRefresh: true })]);
                  } else {
                    await loadList({ isRefresh: true });
                  }
                } else {
                  if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
                    idempotencyStore.clearKey(scopeKey, actionKey);
                  }
                  await handleFatalOutcomeSideEffects(outcome, {
                    source: 'mutation',
                    proofId: proof.id,
                  });
                  if (selectedProofIdRef.current === proof.id) {
                    setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
                  }
                }
              } finally {
                if (isStillCurrent(capturedScope)) setArchiving(false);
              }
            });
          },
        },
      ],
    );
  }

  async function handlePickAndUploadRevision(mode: 'camera' | 'library') {
    if (!detail || isOfflineOrReadOnly || !canUploadProofRevision(detail.proof, effectiveCanManage)) {
      return;
    }
    const proofId = detail.proof.id;
    const picked =
      mode === 'camera' ? await mediaPort.capturePhoto() : await mediaPort.pickImage();
    if (picked.status === 'cancelled') return;
    if (picked.status === 'unavailable') {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.revisions.mediaUnavailable') });
      return;
    }
    if (picked.status === 'permission-denied') {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.revisions.permissionDenied') });
      return;
    }
    if (picked.status === 'error') {
      setFeedback({ tone: 'danger', text: t('teamwork.proofs.error.generic') });
      return;
    }

    const asset: CapturedReceiptAsset = picked.asset;
    const precheck = validateProofRevisionAsset(asset);
    if (!precheck.ok) {
      setFeedback({
        tone: 'danger',
        text: mapRevisionValidationReasonToText(`REVISION_${precheck.reason.toUpperCase()}`),
      });
      return;
    }

    const capturedScope = scopeKey;
    await actionLockRef.current.run(async () => {
      setUploadingRevision(true);
      setFeedback(null);
      try {
        const outcome = await uploadProjectProofRevisionOnServer(
          {
            serverUrl,
            orgSlug,
            projectId,
            proofId,
            asset,
            notes: revisionNotes,
          },
          {
            fetchFn: fetchFnRef.current,
            getAccessToken: () => getAccessTokenRef.current(),
            blobPort,
            onKernelError: (err) => onKernelErrorRef.current?.(err),
          },
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          if (selectedProofIdRef.current === proofId) {
            setRevisionNotes('');
            setSelectedRevisionId(outcome.value.revision.id);
            setFeedback({
              tone: 'info',
              text: t('teamwork.proofs.revisions.uploadSuccess', {
                no: String(outcome.value.revision.revisionNo),
              }),
            });
            await Promise.all([
              loadDetail(proofId, { preferredRevisionId: outcome.value.revision.id }),
              loadList({ isRefresh: true }),
            ]);
          } else {
            await loadList({ isRefresh: true });
          }
        } else {
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
          if (selectedProofIdRef.current === proofId) {
            setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setUploadingRevision(false);
      }
    });
  }

  function handleCanvasContainerLayout(event: LayoutChangeEvent) {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setCanvasContainer({ width, height });
    }
  }

  function handleImageLoad(event: ImageLoadEvent) {
    const src = event.nativeEvent?.source;
    if (src && src.width > 0 && src.height > 0) {
      setImageNaturalSize({ width: src.width, height: src.height });
    }
  }

  function handleOverlayTap(event: GestureResponderEvent) {
    if (!detail || !activeRevision || isOfflineOrReadOnly || !containedRect) return;
    if (!canCreateProofPin(detail.proof, effectiveCanWrite)) return;
    const coords = tapToProofPercentCoords(
      { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY },
      { width: containedRect.width, height: containedRect.height },
    );
    if (!coords) return;
    setDraftXPct(coords.xPct);
    setDraftYPct(coords.yPct);
    setSelectedPinId(null);
  }

  async function handleCreatePin() {
    if (!detail || !activeRevision || isOfflineOrReadOnly) return;
    if (!canCreateProofPin(detail.proof, effectiveCanWrite)) return;
    const xNorm = normalizeManualPercentCoord(draftXPct);
    const yNorm = normalizeManualPercentCoord(draftYPct);
    if (!xNorm || !yNorm) {
      setFeedback({ tone: 'danger', text: t('teamwork.proofs.pins.coordInvalid') });
      return;
    }
    const normBody = pinBody.trim();
    if (!normBody) {
      setFeedback({ tone: 'danger', text: t('teamwork.proofs.pins.bodyRequired') });
      return;
    }

    const proofId = detail.proof.id;
    const pageNo = activeRevision.contentType === 'application/pdf' ? pdfPageNo : 1;
    const actionKey = `pinCreate:${proofId}:${activeRevision.id}:${pageNo}:${xNorm}:${yNorm}:${normBody}`;
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setCreatingPin(true);
      setFeedback(null);
      try {
        const outcome = await createProjectProofPinOnServer(
          client,
          {
            projectId,
            proofId,
            revisionId: activeRevision.id,
            pageNo,
            xPct: xNorm,
            yPct: yNorm,
            body: normBody,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          if (selectedProofIdRef.current === proofId) {
            setPinBody('');
            setSelectedPinId(outcome.value.pin.id);
            setFeedback({
              tone: 'info',
              text: t('teamwork.proofs.pins.createSuccess', {
                no: String(outcome.value.pin.pinNo),
              }),
            });
            await Promise.all([loadDetail(proofId), loadList({ isRefresh: true })]);
          } else {
            await loadList({ isRefresh: true });
          }
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
          if (selectedProofIdRef.current === proofId) {
            setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setCreatingPin(false);
      }
    });
  }

  async function handleTogglePinStatus(pin: CachedProofPinItem) {
    if (!detail || isOfflineOrReadOnly || !effectiveCanWrite) return;
    const proofId = detail.proof.id;
    const nextStatus = pin.status === 'open' ? 'resolved' : 'open';
    const actionKey = `pinResolve:${pin.id}:${pin.updatedAt}:${nextStatus}`;
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setBusyPinId(pin.id);
      setFeedback(null);
      try {
        const outcome = await resolveProjectProofPinOnServer(
          client,
          {
            projectId,
            proofId,
            pinId: pin.id,
            status: nextStatus,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          if (selectedProofIdRef.current === proofId) {
            setFeedback({
              tone: 'info',
              text: t('teamwork.proofs.pins.resolveSuccess', { no: String(pin.pinNo) }),
            });
            await Promise.all([loadDetail(proofId), loadList({ isRefresh: true })]);
          } else {
            await loadList({ isRefresh: true });
          }
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
          if (selectedProofIdRef.current === proofId) {
            setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setBusyPinId(null);
      }
    });
  }

  async function handleConvertPinToTask(pin: CachedProofPinItem) {
    if (!detail || isOfflineOrReadOnly || !effectiveCanManage || pin.linkedTaskId) return;
    const proofId = detail.proof.id;
    const actionKey = `pinLinkTask:${pin.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setBusyPinId(pin.id);
      setFeedback(null);
      try {
        const outcome = await linkProjectProofPinTaskOnServer(
          client,
          {
            projectId,
            proofId,
            pinId: pin.id,
            idempotencyKey,
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          if (selectedProofIdRef.current === proofId) {
            setFeedback({
              tone: 'info',
              text: t('teamwork.proofs.pins.convertSuccess', { no: String(pin.pinNo) }),
            });
            await loadDetail(proofId);
          }
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
          if (selectedProofIdRef.current === proofId) {
            setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setBusyPinId(null);
      }
    });
  }

  function handleConfirmDecision(decision: 'approved' | 'changes_requested') {
    if (!detail || !activeRevision || isOfflineOrReadOnly) return;
    if (!canDecideProof(detail.proof, activeRevision, effectiveCanManage)) return;

    const proof = detail.proof;
    const revId = activeRevision.id;
    const revNo = activeRevision.revisionNo;
    const normNote = decisionNote.trim();
    const titleKey =
      decision === 'approved'
        ? 'teamwork.proofs.decide.confirmApproveTitle'
        : 'teamwork.proofs.decide.confirmChangesTitle';
    const bodyKey =
      decision === 'approved'
        ? 'teamwork.proofs.decide.confirmApproveBody'
        : 'teamwork.proofs.decide.confirmChangesBody';

    Alert.alert(
      t(titleKey, { code: proof.code, no: String(revNo) }),
      t(bodyKey, { no: String(revNo) }),
      [
        { text: t('teamwork.proofs.create.cancel'), style: 'cancel' },
        {
          text:
            decision === 'approved'
              ? t('teamwork.proofs.decide.approve')
              : t('teamwork.proofs.decide.requestChanges'),
          onPress: () => {
            const actionKey = `decide:${proof.id}:${revId}:${proof.updatedAt}:${decision}:${normNote}`;
            const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
            const capturedScope = scopeKey;
            void actionLockRef.current.run(async () => {
              setDeciding(true);
              setFeedback(null);
              try {
                const outcome = await decideProjectProofOnServer(
                  client,
                  {
                    projectId,
                    proofId: proof.id,
                    revisionId: revId,
                    decision,
                    decisionNote: normNote || null,
                    idempotencyKey,
                  },
                  (err) => onKernelErrorRef.current?.(err),
                );
                if (!isStillCurrent(capturedScope)) return;
                if (outcome.ok) {
                  idempotencyStore.clearKey(scopeKey, actionKey);
                  if (selectedProofIdRef.current === proof.id) {
                    setDecisionNote('');
                    setFeedback({
                      tone: 'info',
                      text: t(
                        decision === 'approved'
                          ? 'teamwork.proofs.decide.successApproved'
                          : 'teamwork.proofs.decide.successChanges',
                        { code: proof.code },
                      ),
                    });
                    await Promise.all([loadDetail(proof.id), loadList({ isRefresh: true })]);
                  } else {
                    await loadList({ isRefresh: true });
                  }
                } else {
                  if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
                    idempotencyStore.clearKey(scopeKey, actionKey);
                  }
                  await handleFatalOutcomeSideEffects(outcome, {
                    source: 'mutation',
                    proofId: proof.id,
                  });
                  if (selectedProofIdRef.current === proof.id) {
                    setFeedback({ tone: 'danger', text: mapOutcomeErrorMessage(outcome) });
                  }
                }
              } finally {
                if (isStillCurrent(capturedScope)) setDeciding(false);
              }
            });
          },
        },
      ],
    );
  }

  // Click-only @Vy Proof Advisor trigger (NEVER called automatically on mount or proof switch)
  async function handleRunVyAdvisor() {
    if (
      !detail ||
      isOfflineOrReadOnly ||
      !effectiveCanManage ||
      actionLockRef.current.isBusy()
    ) {
      return;
    }
    const proofId = detail.proof.id;
    const fenceScope = {
      orgId: orgId ?? orgSlug,
      projectId,
      proofId,
    };
    const seq = advisorFenceRef.current.begin(fenceScope);
    const capturedScope = scopeKey;
    const sig = buildProofAdvisorRunSig(fenceScope, seq);

    advisorRunningRef.current = true;
    setAdvisorRunning(true);
    setAdvisorError(null);
    try {
      const outcome = await adviseProjectProofOnServer(
        client,
        {
          projectId,
          proofId,
          ...(activeRevision ? { revisionId: activeRevision.id } : {}),
          locale,
        },
        (err) => onKernelErrorRef.current?.(err),
      );
      if (
        !isStillCurrentProof(capturedScope, proofId) ||
        !advisorFenceRef.current.isCurrent(seq, fenceScope)
      ) {
        return;
      }
      if (outcome.ok) {
        advisorRunSeqRef.current = seq;
        advisorScopeSigRef.current = sig;
        setAdvisorResult(outcome.value);
        setReplyDraftText(outcome.value.clientReplyDraft);
        setConfirmedProposalIds(new Set());
        setAppliedProposalCounts({});
      } else {
        await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
        if (
          !isStillCurrentProof(capturedScope, proofId) ||
          !advisorFenceRef.current.isCurrent(seq, fenceScope)
        ) {
          return;
        }
        setAdvisorError(t('teamwork.proofs.advisor.error', { gm: gmName }));
      }
    } finally {
      if (
        isStillCurrentProof(capturedScope, proofId) &&
        advisorFenceRef.current.isCurrent(seq, fenceScope)
      ) {
        advisorRunningRef.current = false;
        setAdvisorRunning(false);
      }
    }
  }

  async function handleCopyReplyDraft() {
    if (!replyDraftText.trim()) return;
    const copied = await sharePort.copyText(replyDraftText);
    if (copied) {
      setFeedback({ tone: 'info', text: t('teamwork.proofs.advisor.copiedReply') });
    } else {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.error.generic') });
    }
  }

  async function handleApplyProposal(proposal: ProofAdvisorTaskProposal) {
    if (
      !detail ||
      !advisorResult ||
      advisorRunningRef.current ||
      advisorRunning ||
      isOfflineOrReadOnly ||
      !effectiveCanManage
    ) {
      return;
    }
    const proofId = detail.proof.id;
    const fenceScope = {
      orgId: orgId ?? orgSlug,
      projectId,
      proofId,
    };
    const capturedRunSeq = advisorRunSeqRef.current;
    const expectedSig =
      capturedRunSeq !== null ? buildProofAdvisorRunSig(fenceScope, capturedRunSeq) : null;
    if (!isProofAdvisorRunSigCurrent(advisorScopeSigRef.current, expectedSig, fenceScope)) {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.advisor.staleError', { gm: gmName }) });
      return;
    }
    const isConfirmed = confirmedProposalIds.has(proposal.id);
    if (!isConfirmed) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.proofs.advisor.confirmRequired', { gm: gmName }),
      });
      return;
    }
    const eligiblePinIds = resolveEligibleProposalPinIds(proposal, detail.pins);
    if (eligiblePinIds.length === 0) {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.error.conflict') });
      return;
    }

    const actionKey = buildProposalIdempotencyActionKey(proofId, proposal, eligiblePinIds);
    const idempotencyKey = idempotencyStore.getOrCreate(scopeKey, actionKey, crypto);
    const capturedScope = scopeKey;

    await actionLockRef.current.run(async () => {
      setApplyingProposalId(proposal.id);
      setFeedback(null);
      try {
        const outcome = await applyProjectProofProposalOnServer(
          client,
          {
            projectId,
            proofId,
            proposal,
            pinIds: eligiblePinIds,
            confirmed: isConfirmed,
            idempotencyKey,
            isScopeCurrent: () =>
              isStillCurrentProof(capturedScope, proofId) &&
              isProofAdvisorRunSigCurrent(advisorScopeSigRef.current, expectedSig, fenceScope),
          },
          (err) => onKernelErrorRef.current?.(err),
        );
        if (!isStillCurrent(capturedScope)) return;
        if (outcome.ok) {
          idempotencyStore.clearKey(scopeKey, actionKey);
          const count = outcome.value.linkedPinIds.length;
          if (
            isStillCurrentProof(capturedScope, proofId) &&
            isProofAdvisorRunSigCurrent(advisorScopeSigRef.current, expectedSig, fenceScope)
          ) {
            setAppliedProposalCounts((prev) => ({ ...prev, [proposal.id]: count }));
            setFeedback({
              tone: 'info',
              text: t('teamwork.proofs.advisor.applySuccess', { count: String(count) }),
            });
            await loadDetail(proofId);
          }
        } else {
          if (!shouldRetainProofIdempotencyKeyAfterError(outcome.kind)) {
            idempotencyStore.clearKey(scopeKey, actionKey);
          }
          await handleFatalOutcomeSideEffects(outcome, { source: 'mutation', proofId });
          if (selectedProofIdRef.current === proofId) {
            setFeedback({
              tone: 'danger',
              text:
                outcome.code === 'STALE_ADVISOR_SCOPE'
                  ? t('teamwork.proofs.advisor.staleError', { gm: gmName })
                  : mapOutcomeErrorMessage(outcome),
            });
          }
        }
      } finally {
        if (isStillCurrent(capturedScope)) setApplyingProposalId(null);
      }
    });
  }

  async function handleOpenPdfOnWeb() {
    const target = buildProjectProofWebUrl(serverUrl, orgSlug, projectId);
    if (!target) {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.preview.openWebError') });
      return;
    }
    const opened = await externalWeb.openWeb(target.url, target.allowedOrigin).catch(() => false);
    if (!opened) {
      setFeedback({ tone: 'warn', text: t('teamwork.proofs.preview.openWebError') });
    }
  }

  const anyMutationBusy =
    creating ||
    savingEdit ||
    archiving ||
    uploadingRevision ||
    creatingPin ||
    busyPinId !== null ||
    deciding ||
    applyingProposalId !== null;

  // ============================================================================
  // Render: Proof Detail View
  // ============================================================================
  if (selectedProofId) {
    const proof = detail?.proof ?? snapshot?.items.find((it) => it.id === selectedProofId) ?? null;
    const isPdf = activeRevision?.contentType === 'application/pdf';
    const canUpload = proof ? canUploadProofRevision(proof, effectiveCanManage) : false;
    const canPin = proof ? canCreateProofPin(proof, effectiveCanWrite) : false;
    const canDecide = proof ? canDecideProof(proof, activeRevision, effectiveCanManage) : false;
    const draftXRatio = percentStringToPositionRatio(draftXPct);
    const draftYRatio = percentStringToPositionRatio(draftYPct);
    const hasRevision = (proof?.currentRevisionNo ?? 0) > 0;
    const libraryAvailable = mediaPort.isLibraryAvailable();
    const cameraAvailable = mediaPort.isCameraAvailable();

    return (
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={detailLoading}
            onRefresh={() => void loadDetail(selectedProofId)}
            tintColor={palette.primary}
          />
        }
      >
        <View style={styles.row}>
          <SecondaryButton
            label={t('teamwork.proofs.backToList')}
            onPress={closeProofDetail}
          />
        </View>

        {isOfflineOrReadOnly && (detail || snapshot) ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.proofs.offlineBanner', {
                time: formatDateTimeShort(detail?.savedAt ?? snapshot?.savedAt ?? Date.now(), locale),
              })}
            </Body>
          </Banner>
        ) : null}

        {needsMfa ? (
          <Banner tone="warn">
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.proofs.mfaTitle')}
            </Text>
            <Body tone="warning">{t('teamwork.proofs.mfaBody')}</Body>
            {mfaFeedback ? <Body tone="muted">{mfaFeedback}</Body> : null}
            {onVerifyMfa ? (
              <PrimaryButton
                label={t('teamwork.proofs.mfaButton')}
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

        {detailError ? (
          <Banner tone="danger">
            <Body tone="danger">{detailError}</Body>
            <SecondaryButton
              label={t('teamwork.proofs.retry')}
              onPress={() => void loadDetail(selectedProofId)}
            />
          </Banner>
        ) : null}

        {detailLoading && !proof ? (
          <View style={{ padding: 24, alignItems: 'center' }}>
            <ActivityIndicator color={palette.primary} />
          </View>
        ) : proof ? (
          <>
            {/* Header & Metadata Card */}
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>{proof.code}</Text>
              <SectionHeading>{proof.title}</SectionHeading>
              {proof.description ? <Body tone="muted">{proof.description}</Body> : null}

              <View style={styles.actionsRow}>
                <Badge
                  label={t(proofStatusLabelKey(proof.status))}
                  tone={proofStatusTone(proof.status)}
                />
                <Badge label={t(proofKindLabelKey(proof.deliverableKind))} tone="info" />
                {proof.portalVisible ? (
                  <Badge label={t('teamwork.proofs.portalVisibleBadge')} tone="info" />
                ) : null}
                {proof.tainted ? (
                  <Badge label={t('teamwork.proofs.taintedBadge')} tone="warn" />
                ) : null}
              </View>

              {proof.decision ? (
                <Banner tone={proof.decision === 'approved' ? 'info' : 'warn'}>
                  <Body>
                    {t('teamwork.proofs.decide.banner', {
                      decision: t(
                        proof.decision === 'approved'
                          ? 'teamwork.proofs.status.approved'
                          : 'teamwork.proofs.status.changes_requested',
                      ),
                      actor: proof.decidedByName ?? '-',
                      via: t(
                        proof.decidedVia === 'portal'
                          ? 'teamwork.proofs.decide.viaPortal'
                          : 'teamwork.proofs.decide.viaInternal',
                      ),
                    })}
                  </Body>
                  {proof.decisionNote ? <Body tone="muted">{proof.decisionNote}</Body> : null}
                </Banner>
              ) : null}

              {effectiveCanManage && !isOfflineOrReadOnly && proof.status !== 'archived' ? (
                <View style={styles.actionsRow}>
                  <SecondaryButton
                    label={t('teamwork.proofs.edit.open')}
                    disabled={!detailIsLive || detailLoading}
                    onPress={() => {
                      if (!detailIsLive) return;
                      setEditBaselineProof(proof);
                      setEditTitle(proof.title);
                      setEditDesc(proof.description ?? '');
                      setEditKind(proof.deliverableKind);
                      setEditStatus(proof.status === 'draft' ? 'draft' : 'in_review');
                      setEditPortalVisible(proof.portalVisible);
                      setEditStatusTouched(false);
                      setEditPortalVisibleTouched(false);
                      setEditOpen((v) => !v);
                    }}
                  />
                  <DangerButton
                    label={t('teamwork.proofs.archive.button')}
                    disabled={anyMutationBusy}
                    onPress={() => handleConfirmArchive(proof)}
                  />
                </View>
              ) : null}

              {editOpen && detailIsLive && effectiveCanManage ? (
                <View style={{ gap: 10, marginTop: 8 }}>
                  <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.titleLabel')}</Text>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.background,
                      },
                    ]}
                    value={editTitle}
                    onChangeText={setEditTitle}
                    accessibilityLabel={t('teamwork.proofs.form.titleLabel')}
                    placeholder={t('teamwork.proofs.form.titlePlaceholder')}
                    placeholderTextColor={palette.muted}
                    maxLength={MAX_PROOF_TITLE_LEN}
                  />
                  <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.descLabel')}</Text>
                  <TextInput
                    style={[
                      styles.input,
                      {
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.background,
                      },
                    ]}
                    value={editDesc}
                    onChangeText={setEditDesc}
                    accessibilityLabel={t('teamwork.proofs.form.descLabel')}
                    placeholder={t('teamwork.proofs.form.descPlaceholder')}
                    placeholderTextColor={palette.muted}
                    multiline
                    maxLength={MAX_PROOF_DESC_LEN}
                  />
                  <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.kindLabel')}</Text>
                  <View style={styles.actionsRow}>
                    {PROOF_KINDS.map((k) => (
                      <ChoiceChip
                        key={k}
                        label={t(proofKindLabelKey(k))}
                        selected={editKind === k}
                        onPress={() => setEditKind(k)}
                      />
                    ))}
                  </View>
                  {proof.status === 'draft' || proof.status === 'in_review' ? (
                    <>
                      <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.statusLabel')}</Text>
                      <View style={styles.actionsRow}>
                        {PROOF_EDITABLE_STATUSES.map((st) => (
                          <ChoiceChip
                            key={st}
                            label={t(proofStatusLabelKey(st))}
                            selected={editStatus === st}
                            disabled={st === 'in_review' && !hasRevision}
                            onPress={() => {
                              setEditStatusTouched(true);
                              setEditStatus(st);
                              if (st === 'draft') {
                                setEditPortalVisibleTouched(true);
                                setEditPortalVisible(false);
                              }
                            }}
                          />
                        ))}
                      </View>
                    </>
                  ) : null}
                  <CheckboxRow
                    label={t('teamwork.proofs.form.portalVisibleLabel')}
                    checked={hasRevision && editPortalVisible}
                    disabled={!hasRevision}
                    onToggle={() => {
                      if (!hasRevision) return;
                      setEditPortalVisibleTouched(true);
                      setEditPortalVisible((prev) => {
                        const next = !prev;
                        if (next && editStatus === 'draft') {
                          setEditStatusTouched(true);
                          setEditStatus('in_review');
                        }
                        return next;
                      });
                    }}
                  />
                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={
                        savingEdit
                          ? t('teamwork.proofs.edit.submitting')
                          : t('teamwork.proofs.edit.submit')
                      }
                      busy={savingEdit}
                      disabled={anyMutationBusy || isOfflineOrReadOnly}
                      onPress={() => void handleUpdateProof()}
                    />
                    <SecondaryButton
                      label={t('teamwork.proofs.create.cancel')}
                      onPress={() => setEditOpen(false)}
                    />
                  </View>
                </View>
              ) : null}
            </View>

            {/* Detail-dependent sections (revisions, preview, pins, decisions, @Vy advisor) */}
            {detail === null ? (
              isOfflineOrReadOnly ? (
                <Banner tone="info">
                  <Body tone="muted">{t('teamwork.proofs.detailOfflineUnavailable')}</Body>
                </Banner>
              ) : detailLoading ? (
                <View style={{ padding: 24, alignItems: 'center' }}>
                  <ActivityIndicator color={palette.primary} />
                </View>
              ) : null
            ) : (
              <>
            {/* Revision Switcher & Upload */}
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <SectionHeading>{t('teamwork.proofs.revisions.heading')}</SectionHeading>

              {sortedRevisions.length === 0 ? (
                <Body tone="muted">{t('teamwork.proofs.revisions.empty')}</Body>
              ) : (
                <>
                  <View style={styles.actionsRow}>
                    {sortedRevisions.map((rev) => (
                      <ChoiceChip
                        key={rev.id}
                        label={t('teamwork.proofs.revisions.chip', { no: String(rev.revisionNo) })}
                        accessibilityLabel={t('teamwork.proofs.revisions.chipA11y', {
                          no: String(rev.revisionNo),
                          filename: rev.filename,
                        })}
                        selected={activeRevision?.id === rev.id}
                        onPress={() => {
                          setSelectedRevisionId(rev.id);
                          setPdfPageNo(1);
                          setSelectedPinId(null);
                        }}
                      />
                    ))}
                  </View>
                  {activeRevision ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('teamwork.proofs.revisions.meta', {
                          filename: activeRevision.filename,
                          size: formatBytesShort(activeRevision.sizeBytes),
                          pages: String(activeRevision.pageCount),
                        })}
                      </Text>
                      {activeRevision.notes ? (
                        <Body tone="muted">{activeRevision.notes}</Body>
                      ) : null}
                    </View>
                  ) : null}
                </>
              )}

              {/* Manager-gated Revision Upload */}
              {effectiveCanManage ? (
                canUpload ? (
                  <View style={{ gap: 8, marginTop: 8 }}>
                    <Text style={fieldLabelStyle}>
                      {t('teamwork.proofs.revisions.uploadHeading')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                      value={revisionNotes}
                      onChangeText={setRevisionNotes}
                      accessibilityLabel={t('teamwork.proofs.revisions.uploadHeading')}
                      placeholder={t('teamwork.proofs.revisions.notesPlaceholder')}
                      placeholderTextColor={palette.muted}
                      maxLength={MAX_PROOF_REVISION_NOTES_LEN}
                      editable={!isOfflineOrReadOnly && !uploadingRevision}
                    />
                    <View style={styles.actionsRow}>
                      <PrimaryButton
                        label={
                          uploadingRevision
                            ? t('teamwork.proofs.revisions.uploading')
                            : t('teamwork.proofs.revisions.pickPhoto')
                        }
                        busy={uploadingRevision}
                        disabled={isOfflineOrReadOnly || anyMutationBusy || !libraryAvailable}
                        onPress={() => void handlePickAndUploadRevision('library')}
                      />
                      <SecondaryButton
                        label={t('teamwork.proofs.revisions.capturePhoto')}
                        disabled={isOfflineOrReadOnly || anyMutationBusy || !cameraAvailable}
                        onPress={() => void handlePickAndUploadRevision('camera')}
                      />
                    </View>
                    {!libraryAvailable && !cameraAvailable ? (
                      <Body tone="muted">{t('teamwork.proofs.revisions.mediaUnavailable')}</Body>
                    ) : null}
                  </View>
                ) : (
                  <Body tone="muted">{t('teamwork.proofs.revisions.lockedHint')}</Body>
                )
              ) : (
                <Body tone="muted">{t('teamwork.proofs.revisions.managerOnlyHint')}</Body>
              )}
            </View>

            {/* Visual Preview & Tap-to-Pin Canvas */}
            {activeRevision ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <SectionHeading>{t('teamwork.proofs.preview.heading')}</SectionHeading>

                {isPdf ? (
                  <View style={{ gap: 10 }}>
                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                      {t('teamwork.proofs.preview.pdfTitle', {
                        pages: String(activeRevision.pageCount),
                      })}
                    </Text>
                    <Body tone="muted">{t('teamwork.proofs.preview.pdfBody')}</Body>
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={t('teamwork.proofs.preview.pdfPrev')}
                        disabled={pdfPageNo <= 1}
                        onPress={() => setPdfPageNo((p) => Math.max(1, p - 1))}
                      />
                      <Badge
                        label={t('teamwork.proofs.preview.pdfPageLabel', {
                          page: String(pdfPageNo),
                          total: String(activeRevision.pageCount),
                        })}
                        tone="info"
                      />
                      <SecondaryButton
                        label={t('teamwork.proofs.preview.pdfNext')}
                        disabled={pdfPageNo >= activeRevision.pageCount}
                        onPress={() =>
                          setPdfPageNo((p) => Math.min(activeRevision.pageCount, p + 1))
                        }
                      />
                    </View>
                    <SecondaryButton
                      label={t('teamwork.proofs.preview.openWeb')}
                      onPress={() => void handleOpenPdfOnWeb()}
                    />
                  </View>
                ) : isOfflineOrReadOnly ? (
                  <Banner tone="info">
                    <Body tone="muted">{t('teamwork.proofs.preview.offlineImage')}</Body>
                  </Banner>
                ) : previewState.loading ? (
                  <View style={{ padding: 24, alignItems: 'center', gap: 8 }}>
                    <ActivityIndicator color={palette.primary} />
                    <Body tone="muted">{t('teamwork.proofs.preview.loading')}</Body>
                  </View>
                ) : previewState.error || previewState.data?.kind !== 'image' ? (
                  <Banner tone="warn">
                    <Body tone="warning">{t('teamwork.proofs.preview.error')}</Body>
                    <SecondaryButton
                      label={t('teamwork.proofs.retry')}
                      onPress={() => setPreviewRetryTick((v) => v + 1)}
                    />
                  </Banner>
                ) : (
                  <View style={{ gap: 8 }}>
                    <Body tone="muted">{t('teamwork.proofs.preview.tapHint')}</Body>
                    <View
                      onLayout={handleCanvasContainerLayout}
                      style={{
                        width: '100%',
                        height: 280,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        overflow: 'hidden',
                        position: 'relative',
                      }}
                    >
                      <Image
                        source={{ uri: previewState.data.dataUri }}
                        resizeMode="contain"
                        onLoad={handleImageLoad}
                        pointerEvents="none"
                        style={{ width: '100%', height: '100%' }}
                      />

                      {/* Contained image rect overlay: excludes letterbox bars so taps & pins align 1:1 with web/portal */}
                      {containedRect ? (
                        <View
                          style={{
                            position: 'absolute',
                            left: containedRect.left,
                            top: containedRect.top,
                            width: containedRect.width,
                            height: containedRect.height,
                          }}
                        >
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('teamwork.proofs.preview.canvasA11y', {
                              no: String(activeRevision.revisionNo),
                            })}
                            onPress={handleOverlayTap}
                            style={{
                              position: 'absolute',
                              left: 0,
                              top: 0,
                              right: 0,
                              bottom: 0,
                            }}
                          />
                          {/* Sibling pin overlay with box-none so VoiceOver traverses pin markers independently of the canvas tap button */}
                          <View
                            pointerEvents="box-none"
                            style={{
                              position: 'absolute',
                              left: 0,
                              top: 0,
                              right: 0,
                              bottom: 0,
                            }}
                          >
                            {/* Numbered Pin Badges (>= 44pt touch target centered at xPct%, yPct% of the image) */}
                            {activePins.map((pin) => {
                              const leftPct = percentStringToPositionRatio(pin.xPct);
                              const topPct = percentStringToPositionRatio(pin.yPct);
                              const isSelected = selectedPinId === pin.id;
                              const bgColor =
                                pin.status === 'resolved'
                                  ? palette.success
                                  : pin.tainted
                                    ? palette.warning
                                    : palette.primary;
                              return (
                                <Pressable
                                  key={pin.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={t('teamwork.proofs.preview.pinMarkerA11y', {
                                    no: String(pin.pinNo),
                                    x: pin.xPct,
                                    y: pin.yPct,
                                  })}
                                  onPress={() => {
                                    setSelectedPinId(pin.id);
                                  }}
                                  style={{
                                    position: 'absolute',
                                    left: `${leftPct}%`,
                                    top: `${topPct}%`,
                                    width: 44,
                                    height: 44,
                                    marginLeft: -22,
                                    marginTop: -22,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                  }}
                                >
                                  <View
                                    style={{
                                      minWidth: 28,
                                      height: 28,
                                      borderRadius: 14,
                                      backgroundColor: bgColor,
                                      borderWidth: isSelected ? 3 : 2,
                                      borderColor: palette.background,
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      paddingHorizontal: 4,
                                    }}
                                  >
                                    <Text
                                      style={{
                                        color: palette.primaryText,
                                        fontSize: 12,
                                        fontWeight: '700',
                                      }}
                                    >
                                      {pin.pinNo}
                                    </Text>
                                  </View>
                                </Pressable>
                              );
                            })}

                            {/* Draft Pin Position Marker */}
                            {!isOfflineOrReadOnly && canPin ? (
                              <View
                                pointerEvents="none"
                                style={{
                                  position: 'absolute',
                                  left: `${draftXRatio}%`,
                                  top: `${draftYRatio}%`,
                                  width: 24,
                                  height: 24,
                                  marginLeft: -12,
                                  marginTop: -12,
                                  borderRadius: 12,
                                  borderWidth: 2,
                                  borderColor: palette.danger,
                                  backgroundColor: palette.surface,
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                }}
                              >
                                <Text
                                  style={{ color: palette.danger, fontSize: 12, fontWeight: '700' }}
                                >
                                  +
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        </View>
                      ) : null}
                    </View>
                  </View>
                )}

                {/* Pin Composer (hidden on approved or archived proofs) */}
                {canPin ? (
                  <View style={{ gap: 8, marginTop: 10 }}>
                    <Text style={fieldLabelStyle}>
                      {t('teamwork.proofs.pins.composerHeading', {
                        no: String(activeRevision.revisionNo),
                      })}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.proofs.pins.coordSummary', {
                        x: draftXPct,
                        y: draftYPct,
                        page: String(isPdf ? pdfPageNo : 1),
                      })}
                    </Text>
                    <View style={styles.row}>
                      <View style={{ flex: 1, gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.proofs.pins.xLabel')}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              borderColor: palette.border,
                              color: palette.text,
                              backgroundColor: palette.background,
                            },
                          ]}
                          value={draftXPct}
                          onChangeText={setDraftXPct}
                          keyboardType="decimal-pad"
                          accessibilityLabel={t('teamwork.proofs.pins.xLabel')}
                          editable={!isOfflineOrReadOnly && !creatingPin}
                        />
                      </View>
                      <View style={{ flex: 1, gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.proofs.pins.yLabel')}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              borderColor: palette.border,
                              color: palette.text,
                              backgroundColor: palette.background,
                            },
                          ]}
                          value={draftYPct}
                          onChangeText={setDraftYPct}
                          keyboardType="decimal-pad"
                          accessibilityLabel={t('teamwork.proofs.pins.yLabel')}
                          editable={!isOfflineOrReadOnly && !creatingPin}
                        />
                      </View>
                    </View>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                      value={pinBody}
                      onChangeText={setPinBody}
                      accessibilityLabel={t('teamwork.proofs.pins.composerHeading', {
                        no: String(activeRevision.revisionNo),
                      })}
                      placeholder={t('teamwork.proofs.pins.bodyPlaceholder')}
                      placeholderTextColor={palette.muted}
                      multiline
                      maxLength={MAX_PROOF_PIN_BODY_LEN}
                      editable={!isOfflineOrReadOnly && !creatingPin}
                    />
                    <PrimaryButton
                      label={
                        creatingPin
                          ? t('teamwork.proofs.pins.submitting')
                          : t('teamwork.proofs.pins.submit')
                      }
                      busy={creatingPin}
                      disabled={isOfflineOrReadOnly || anyMutationBusy || pinBody.trim().length === 0}
                      onPress={() => void handleCreatePin()}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Pin Thread List */}
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <SectionHeading>
                {t('teamwork.proofs.pins.heading', {
                  open: String(proof.openPinCount),
                  total: String(proof.totalPinCount),
                })}
              </SectionHeading>

              {activeRevisionPins.length === 0 ? (
                <Body tone="muted">{t('teamwork.proofs.pins.empty')}</Body>
              ) : (
                <View style={{ gap: 10 }}>
                  {activeRevisionPins.map((pin) => {
                    const isBusy = busyPinId === pin.id;
                    const isSelected = selectedPinId === pin.id;
                    const revNo =
                      revisionNumberById.get(pin.revisionId) ?? activeRevision?.revisionNo ?? 1;
                    return (
                      <View
                        key={pin.id}
                        style={[
                          styles.card,
                          {
                            backgroundColor: palette.background,
                            borderColor: isSelected ? palette.primary : palette.border,
                          },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('teamwork.proofs.preview.pinMarkerA11y', {
                            no: String(pin.pinNo),
                            x: pin.xPct,
                            y: pin.yPct,
                          })}
                          onPress={() => {
                            setSelectedPinId(pin.id);
                            if (isPdf && pin.pageNo !== pdfPageNo) {
                              setPdfPageNo(pin.pageNo);
                            }
                          }}
                          style={{ gap: 6, minHeight: 44 }}
                        >
                          <View style={styles.actionsRow}>
                            <Badge label={`#${pin.pinNo}`} tone="info" />
                            <Badge
                              label={t(
                                pin.status === 'resolved'
                                  ? 'teamwork.proofs.pins.statusResolved'
                                  : 'teamwork.proofs.pins.statusOpen',
                              )}
                              tone={pin.status === 'resolved' ? 'success' : 'warn'}
                            />
                            {pin.tainted || pin.authorKind === 'client' ? (
                              <Badge label={t('teamwork.proofs.pins.clientBadge')} tone="warn" />
                            ) : (
                              <Badge label={t('teamwork.proofs.pins.memberBadge')} tone="info" />
                            )}
                            {pin.linkedTaskId ? (
                              <Badge
                                label={t('teamwork.proofs.pins.linkedTaskBadge')}
                                tone="success"
                              />
                            ) : null}
                          </View>

                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {pin.authorName} ·{' '}
                            {t('teamwork.proofs.pins.coordMeta', {
                              rev: String(revNo),
                              page: String(pin.pageNo),
                              x: pin.xPct,
                              y: pin.yPct,
                            })}
                          </Text>

                          <Body>{pin.body}</Body>
                        </Pressable>

                        {!isOfflineOrReadOnly && proof.status !== 'archived' ? (
                          <View style={styles.actionsRow}>
                            {effectiveCanWrite ? (
                              <SecondaryButton
                                label={t(
                                  pin.status === 'open'
                                    ? 'teamwork.proofs.pins.resolve'
                                    : 'teamwork.proofs.pins.reopen',
                                )}
                                disabled={isBusy || anyMutationBusy}
                                onPress={() => void handleTogglePinStatus(pin)}
                              />
                            ) : null}
                            {effectiveCanManage && !pin.linkedTaskId ? (
                              <SecondaryButton
                                label={
                                  isBusy
                                    ? t('teamwork.proofs.pins.convertingTask')
                                    : t('teamwork.proofs.pins.convertTask')
                                }
                                disabled={isBusy || anyMutationBusy}
                                onPress={() => void handleConvertPinToTask(pin)}
                              />
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              )}
            </View>

            {/* Internal Approve / Request Changes Bar (Manager-only, latest revision only, non-approved/non-archived) */}
            {canDecide && activeRevision ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <SectionHeading>
                  {t('teamwork.proofs.decide.heading', {
                    no: String(activeRevision.revisionNo),
                  })}
                </SectionHeading>
                <TextInput
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                  value={decisionNote}
                  onChangeText={setDecisionNote}
                  accessibilityLabel={t('teamwork.proofs.decide.notePlaceholder')}
                  placeholder={t('teamwork.proofs.decide.notePlaceholder')}
                  placeholderTextColor={palette.muted}
                  multiline
                  maxLength={MAX_PROOF_DECISION_NOTE_LEN}
                  editable={!isOfflineOrReadOnly && !deciding}
                />
                <View style={styles.actionsRow}>
                  <PrimaryButton
                    label={t('teamwork.proofs.decide.approve')}
                    busy={deciding}
                    disabled={isOfflineOrReadOnly || anyMutationBusy}
                    onPress={() => handleConfirmDecision('approved')}
                  />
                  <SecondaryButton
                    label={t('teamwork.proofs.decide.requestChanges')}
                    disabled={isOfflineOrReadOnly || anyMutationBusy}
                    onPress={() => handleConfirmDecision('changes_requested')}
                  />
                </View>
              </View>
            ) : null}

            {/* Click-Only Metered @Vy Proof Feedback Advisor (Manager-only) */}
            {effectiveCanManage ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <SectionHeading>
                  {t('teamwork.proofs.advisor.heading', { gm: gmName })}
                </SectionHeading>
                <Body tone="muted">{t('teamwork.proofs.advisor.lead', { gm: gmName })}</Body>

                <PrimaryButton
                  label={
                    advisorRunning
                      ? t('teamwork.proofs.advisor.running', { gm: gmName })
                      : advisorResult
                        ? t('teamwork.proofs.advisor.refresh', { gm: gmName })
                        : t('teamwork.proofs.advisor.trigger', { gm: gmName })
                  }
                  accessibilityLabel={t('teamwork.proofs.advisor.triggerA11y', { gm: gmName })}
                  busy={advisorRunning}
                  disabled={isOfflineOrReadOnly || advisorRunning || anyMutationBusy}
                  onPress={() => void handleRunVyAdvisor()}
                />

                {advisorError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{advisorError}</Body>
                  </Banner>
                ) : null}

                {advisorResult ? (
                  <View style={{ gap: 12, marginTop: 8 }}>
                    <View style={styles.actionsRow}>
                      <Badge
                        label={
                          advisorResult.mode === 'ai'
                            ? t('teamwork.proofs.advisor.modeAi', { gm: gmName })
                            : t('teamwork.proofs.advisor.modeDeterministic')
                        }
                        tone={advisorResult.mode === 'ai' ? 'info' : 'warn'}
                      />
                      {advisorResult.verifiedFlagCodes.map((flag) => (
                        <Badge
                          key={flag}
                          label={t(proofAdvisorFlagLabelKey(flag))}
                          tone={
                            flag === 'CLIENT_TAINTED_FEEDBACK' || flag === 'SCOPE_CHANGE_SIGNAL'
                              ? 'warn'
                              : 'info'
                          }
                        />
                      ))}
                    </View>

                    <Banner tone="warn">
                      <Body tone="warning">
                        {t('teamwork.proofs.advisor.taintedNotice', { gm: gmName })}
                      </Body>
                    </Banner>

                    {advisorResult.notice ? (
                      <Banner tone="info">
                        <Body tone="muted">{advisorResult.notice}</Body>
                      </Banner>
                    ) : null}

                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.proofs.advisor.stats', {
                        open: String(advisorResult.stats.openPinCount),
                        resolved: String(advisorResult.stats.resolvedPinCount),
                        client: String(advisorResult.stats.clientTaintedPinCount),
                        unlinked: String(advisorResult.stats.unlinkedOpenPinCount),
                      })}
                    </Text>

                    <Body>{advisorResult.summary}</Body>

                    {advisorResult.highlights.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        {advisorResult.highlights.map((hl, idx) => (
                          <Text
                            key={`${idx}-${hl.slice(0, 16)}`}
                            style={[styles.meta, { color: palette.text }]}
                          >
                            • {hl}
                          </Text>
                        ))}
                      </View>
                    ) : null}

                    {/* Clusters */}
                    <Text style={fieldLabelStyle}>
                      {t('teamwork.proofs.advisor.clustersHeading', {
                        count: String(advisorResult.clusters.length),
                      })}
                    </Text>
                    {advisorResult.clusters.length === 0 ? (
                      <Body tone="muted">{t('teamwork.proofs.advisor.clustersEmpty')}</Body>
                    ) : (
                      advisorResult.clusters.map((cluster) => (
                        <View
                          key={cluster.id}
                          style={[
                            styles.card,
                            { backgroundColor: palette.background, borderColor: palette.border },
                          ]}
                        >
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {cluster.title}
                          </Text>
                          <View style={styles.actionsRow}>
                            <Badge
                              label={t(proofAdvisorChangeKindLabelKey(cluster.changeKind))}
                              tone="info"
                            />
                            <Badge
                              label={t(proofAdvisorPriorityLabelKey(cluster.priority))}
                              tone={proofAdvisorPriorityTone(cluster.priority)}
                            />
                            {cluster.hasTaintedClientPin ? (
                              <Badge label={t('teamwork.proofs.pins.clientBadge')} tone="warn" />
                            ) : null}
                          </View>
                          <Body tone="muted">{cluster.summary}</Body>
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.proofs.advisor.clusterPins', {
                              pins: cluster.pinNos.map((n) => `#${n}`).join(', '),
                              pages: cluster.pageNos.join(', '),
                            })}
                          </Text>
                        </View>
                      ))
                    )}

                    {/* Copyable Client Reply Draft (never auto-sent) */}
                    <Text style={fieldLabelStyle}>
                      {t('teamwork.proofs.advisor.replyHeading')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                      value={replyDraftText}
                      onChangeText={setReplyDraftText}
                      accessibilityLabel={t('teamwork.proofs.advisor.replyHeading')}
                      multiline
                    />
                    <SecondaryButton
                      label={t('teamwork.proofs.advisor.copyReply')}
                      disabled={replyDraftText.trim().length === 0}
                      onPress={() => void handleCopyReplyDraft()}
                    />

                    {/* Human-Confirmed Follow-Up Task Proposals */}
                    <Text style={fieldLabelStyle}>
                      {t('teamwork.proofs.advisor.proposalsHeading', {
                        count: String(advisorResult.taskProposals.length),
                      })}
                    </Text>
                    {advisorResult.taskProposals.length === 0 ? (
                      <Body tone="muted">{t('teamwork.proofs.advisor.proposalsEmpty')}</Body>
                    ) : (
                      advisorResult.taskProposals.map((proposal) => {
                        const appliedCount = appliedProposalCounts[proposal.id];
                        const isConfirmed = confirmedProposalIds.has(proposal.id);
                        const isApplying = applyingProposalId === proposal.id;
                        const eligiblePins = detail
                          ? resolveEligibleProposalPinIds(proposal, detail.pins)
                          : proposal.pinIds;
                        return (
                          <View
                            key={proposal.id}
                            style={[
                              styles.card,
                              { backgroundColor: palette.background, borderColor: palette.border },
                            ]}
                          >
                            <Text style={[styles.cardTitle, { color: palette.text }]}>
                              {proposal.title}
                            </Text>
                            <View style={styles.actionsRow}>
                              <Badge
                                label={t(proofAdvisorPriorityLabelKey(proposal.priority))}
                                tone={proofAdvisorPriorityTone(proposal.priority)}
                              />
                              <Badge
                                label={t(proofAdvisorChangeKindLabelKey(proposal.changeKind))}
                                tone="info"
                              />
                              {proposal.hasTaintedClientPin ? (
                                <Badge label={t('teamwork.proofs.pins.clientBadge')} tone="warn" />
                              ) : null}
                              {appliedCount !== undefined ? (
                                <Badge
                                  label={t('teamwork.proofs.advisor.appliedBadge', {
                                    count: String(appliedCount),
                                  })}
                                  tone="success"
                                />
                              ) : null}
                            </View>
                            <Body tone="muted">{proposal.description}</Body>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {proposal.rationale}
                            </Text>

                            {appliedCount === undefined ? (
                              <>
                                <CheckboxRow
                                  label={t('teamwork.proofs.advisor.confirmCheckbox')}
                                  checked={isConfirmed}
                                  disabled={
                                    isOfflineOrReadOnly ||
                                    isApplying ||
                                    advisorRunning ||
                                    eligiblePins.length === 0
                                  }
                                  onToggle={() => {
                                    setConfirmedProposalIds((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(proposal.id)) {
                                        next.delete(proposal.id);
                                      } else {
                                        next.add(proposal.id);
                                      }
                                      return next;
                                    });
                                  }}
                                />
                                <PrimaryButton
                                  label={
                                    isApplying
                                      ? t('teamwork.proofs.advisor.applyingProposal')
                                      : t('teamwork.proofs.advisor.applyProposal')
                                  }
                                  busy={isApplying}
                                  disabled={
                                    isOfflineOrReadOnly ||
                                    anyMutationBusy ||
                                    advisorRunning ||
                                    !isConfirmed ||
                                    eligiblePins.length === 0
                                  }
                                  onPress={() => void handleApplyProposal(proposal)}
                                />
                              </>
                            ) : null}
                          </View>
                        );
                      })
                    )}
                  </View>
                ) : null}
              </View>
            ) : null}
              </>
            )}
          </>
        ) : null}

        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.proofs.aiOffHint')}
        </Text>
      </ScrollView>
    );
  }

  // ============================================================================
  // Render: Proof List View
  // ============================================================================
  const allItems = snapshot?.items ?? [];
  const filteredItems = filterProjectProofs(allItems, statusFilter, kindFilter);
  const summary = snapshot?.summary;

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => void loadList({ isRefresh: true })}
          tintColor={palette.primary}
        />
      }
    >
      <View style={styles.row}>
        <SecondaryButton label={t('teamwork.proofs.back')} onPress={onBack} />
      </View>

      <SectionHeading>{`${t('teamwork.proofs.title')} · ${projectName}`}</SectionHeading>

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.proofs.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
        </Banner>
      ) : null}

      {needsMfa ? (
        <Banner tone="warn">
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.proofs.mfaTitle')}
          </Text>
          <Body tone="warning">{t('teamwork.proofs.mfaBody')}</Body>
          {mfaFeedback ? <Body tone="muted">{mfaFeedback}</Body> : null}
          {onVerifyMfa ? (
            <PrimaryButton
              label={t('teamwork.proofs.mfaButton')}
              busy={verifyingMfa}
              disabled={verifyingMfa}
              onPress={onVerifyMfa}
            />
          ) : null}
        </Banner>
      ) : null}

      {moduleDisabled ? (
        <Banner tone="info">
          <Body>{t('teamwork.proofs.moduleOff')}</Body>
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
          <SecondaryButton
            label={t('teamwork.proofs.retry')}
            onPress={() => void loadList({ isRefresh: true })}
          />
        </Banner>
      ) : null}

      {/* Summary Strip */}
      {summary ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <View style={styles.actionsRow}>
            <Badge
              label={t('teamwork.proofs.summary.inReview', { count: String(summary.inReview) })}
              tone="warn"
            />
            <Badge
              label={t('teamwork.proofs.summary.changesRequested', {
                count: String(summary.changesRequested),
              })}
              tone="danger"
            />
            <Badge
              label={t('teamwork.proofs.summary.approved', { count: String(summary.approved) })}
              tone="success"
            />
            <Badge
              label={t('teamwork.proofs.summary.openPins', {
                count: String(summary.openPinCount),
              })}
              tone="info"
            />
          </View>
        </View>
      ) : null}

      {/* Manager-gated Create Proof Trigger & Form */}
      {effectiveCanManage && !isOfflineOrReadOnly ? (
        createOpen ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.proofs.create.title')}</SectionHeading>
            <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.titleLabel')}</Text>
            <TextInput
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.background,
                },
              ]}
              value={createTitle}
              onChangeText={setCreateTitle}
              accessibilityLabel={t('teamwork.proofs.form.titleLabel')}
              placeholder={t('teamwork.proofs.form.titlePlaceholder')}
              placeholderTextColor={palette.muted}
              maxLength={MAX_PROOF_TITLE_LEN}
            />
            <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.descLabel')}</Text>
            <TextInput
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.background,
                },
              ]}
              value={createDesc}
              onChangeText={setCreateDesc}
              accessibilityLabel={t('teamwork.proofs.form.descLabel')}
              placeholder={t('teamwork.proofs.form.descPlaceholder')}
              placeholderTextColor={palette.muted}
              multiline
              maxLength={MAX_PROOF_DESC_LEN}
            />
            <Text style={fieldLabelStyle}>{t('teamwork.proofs.form.kindLabel')}</Text>
            <View style={styles.actionsRow}>
              {PROOF_KINDS.map((k) => (
                <ChoiceChip
                  key={k}
                  label={t(proofKindLabelKey(k))}
                  selected={createKind === k}
                  onPress={() => setCreateKind(k)}
                />
              ))}
            </View>
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  creating
                    ? t('teamwork.proofs.create.submitting')
                    : t('teamwork.proofs.create.submit')
                }
                busy={creating}
                disabled={creating || createTitle.trim().length === 0}
                onPress={() => void handleCreateProof()}
              />
              <SecondaryButton
                label={t('teamwork.proofs.create.cancel')}
                onPress={() => setCreateOpen(false)}
              />
            </View>
          </View>
        ) : (
          <PrimaryButton
            label={t('teamwork.proofs.create.open')}
            accessibilityLabel={t('teamwork.proofs.create.openA11y')}
            onPress={() => setCreateOpen(true)}
          />
        )
      ) : null}

      {/* Status & Kind Filters */}
      <View style={styles.actionsRow}>
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.proofs.filter.statusAll', { count: String(allItems.length) })}
          selected={statusFilter === 'all'}
          onPress={() => setStatusFilter('all')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.proofs.filter.inReview', {
            count: String(summary?.inReview ?? 0),
          })}
          selected={statusFilter === 'in_review'}
          onPress={() => setStatusFilter('in_review')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.proofs.filter.changesRequested', {
            count: String(summary?.changesRequested ?? 0),
          })}
          selected={statusFilter === 'changes_requested'}
          onPress={() => setStatusFilter('changes_requested')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.proofs.filter.approved', {
            count: String(summary?.approved ?? 0),
          })}
          selected={statusFilter === 'approved'}
          onPress={() => setStatusFilter('approved')}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('teamwork.proofs.filter.draft', { count: String(summary?.draft ?? 0) })}
          selected={statusFilter === 'draft'}
          onPress={() => setStatusFilter('draft')}
        />
        {includeArchived ? (
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.proofs.filter.archived', {
              count: String(summary?.archived ?? 0),
            })}
            selected={statusFilter === 'archived'}
            onPress={() => setStatusFilter('archived')}
          />
        ) : null}
      </View>

      <View style={styles.actionsRow}>
        <ChoiceChip
          label={t('teamwork.proofs.filter.kindAll')}
          selected={kindFilter === 'all'}
          onPress={() => setKindFilter('all')}
        />
        {PROOF_KINDS.map((k) => (
          <ChoiceChip
            key={k}
            label={t(proofKindLabelKey(k))}
            selected={kindFilter === k}
            onPress={() => setKindFilter(k)}
          />
        ))}
      </View>

      <CheckboxRow
        label={t('teamwork.proofs.includeArchived')}
        checked={includeArchived}
        onToggle={() => {
          setIncludeArchived((prev) => {
            const next = !prev;
            if (!next && statusFilter === 'archived') setStatusFilter('all');
            return next;
          });
        }}
      />

      {/* Proof Cards */}
      {loading && !snapshot ? (
        <View style={{ padding: 24, alignItems: 'center' }}>
          <ActivityIndicator color={palette.primary} />
        </View>
      ) : accessDenied || moduleDisabled || (Boolean(errorText) && !snapshot) ? null : allItems.length === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.proofs.emptyTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.proofs.emptyBody')}</Body>
        </View>
      ) : filteredItems.length === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.proofs.emptyFilteredTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.proofs.emptyFilteredBody')}</Body>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {filteredItems.map((proof) => (
            <Pressable
              key={proof.id}
              accessibilityRole="button"
              accessibilityLabel={t('teamwork.proofs.openProofA11y', {
                code: proof.code,
                title: proof.title,
              })}
              onPress={() => openProofDetail(proof)}
              style={[
                styles.card,
                {
                  backgroundColor: palette.surface,
                  borderColor:
                    proof.status === 'changes_requested' ? palette.danger : palette.border,
                  minHeight: 48,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>{proof.code}</Text>
              <Text style={[styles.cardTitle, { color: palette.text }]}>{proof.title}</Text>
              <View style={styles.actionsRow}>
                <Badge
                  label={t(proofStatusLabelKey(proof.status))}
                  tone={proofStatusTone(proof.status)}
                />
                <Badge label={t(proofKindLabelKey(proof.deliverableKind))} tone="info" />
                {proof.portalVisible ? (
                  <Badge label={t('teamwork.proofs.portalVisibleBadge')} tone="info" />
                ) : null}
                {proof.tainted ? (
                  <Badge label={t('teamwork.proofs.taintedBadge')} tone="warn" />
                ) : null}
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {proof.currentRevisionNo > 0
                  ? t('teamwork.proofs.cardMeta', {
                      rev: String(proof.currentRevisionNo),
                      openPins: String(proof.openPinCount),
                      totalPins: String(proof.totalPinCount),
                    })
                  : t('teamwork.proofs.cardNoRevision', {
                      openPins: String(proof.openPinCount),
                    })}
              </Text>
            </Pressable>
          ))}
        </View>
      )}

      {snapshot && !isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.proofs.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('teamwork.proofs.aiOffHint')}
      </Text>
    </ScrollView>
  );
}
