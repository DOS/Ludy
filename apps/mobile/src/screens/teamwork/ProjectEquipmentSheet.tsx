// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Equipment, Machinery & Shared Tool Check-Out / Return Log,
// Condition Photos, Persistent Encrypted Offline Field Queue, and Click-Only Metered
// @{gm} Equipment Advisor Sheet (Wave 44A Slice 1, issue #13005).
// Enforces project/filter request fencing, optimistic concurrency (expectedUpdatedAt)
// with explicit "Reload latest", zero post-delete detail refetch, authenticated condition
// photo upload & preview (zero URL tokens), exact scaled-BigInt rental preview (zero JS
// floats), strict non-manager rental redaction (zero $null/NaN), unchecked-by-default
// opt-in recordExpense gate, RBAC parity, and click-only @{gm} advisor.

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
import { t, teamworkEquipmentQueue } from '../../runtime.ts';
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
  createIdempotencyKey,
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
import { EquipmentAdvisorCard } from './EquipmentAdvisorCard.tsx';
import {
  EQUIPMENT_ASSET_CATEGORIES,
  EQUIPMENT_ASSET_CATEGORY_FILTERS,
  EQUIPMENT_ASSET_CODE_MAX,
  EQUIPMENT_ASSET_LIST_LIMIT_MAX,
  EQUIPMENT_ASSET_LIST_STEP,
  EQUIPMENT_ASSET_NAME_MAX,
  EQUIPMENT_ASSET_NOTES_MAX,
  EQUIPMENT_ASSET_OWNERSHIP_FILTERS,
  EQUIPMENT_ASSET_OWNERSHIP_KINDS,
  EQUIPMENT_ASSET_SERIAL_MAX,
  EQUIPMENT_ASSET_STATUS_FILTERS,
  EQUIPMENT_ASSET_UPDATABLE_STATUSES,
  EQUIPMENT_ASSET_VENDOR_NAME_MAX,
  EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX,
  EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX,
  EQUIPMENT_CHECKOUT_LIST_STEP,
  EQUIPMENT_CHECKOUT_NOTE_MAX,
  EQUIPMENT_CHECKOUT_NUMBER_MAX,
  EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX,
  EQUIPMENT_CHECKOUT_STATUS_FILTERS,
  EQUIPMENT_CONDITIONS,
  EQUIPMENT_CURRENCIES,
  EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT,
  EQUIPMENT_PHOTO_CAPTION_MAX,
  EQUIPMENT_PHOTO_KINDS,
  EQUIPMENT_QUEUE_BUSY_RETRY_MS,
  EQUIPMENT_RETURN_OUTCOMES,
  EQUIPMENT_SEARCH_MAX,
  MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE,
  MAX_OFFLINE_EQUIPMENT_CHECKOUTS,
  MAX_OFFLINE_EQUIPMENT_PHOTOS,
  MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT,
  MAX_OFFLINE_EQUIPMENT_RETURNS,
  applyMutatedAssetToList,
  applyMutatedCheckoutToList,
  canCancelEquipmentCheckout,
  canCreateEquipmentCheckout,
  canDeleteEquipmentAsset,
  canDeleteEquipmentPhoto,
  canEditEquipmentAssetStatus,
  canEditEquipmentCheckout,
  canLoadMoreEquipmentAssets,
  canLoadMoreEquipmentCheckouts,
  canReturnEquipmentCheckout,
  canUploadEquipmentPhoto,
  canUseEquipmentAdvisor,
  cancelEquipmentCheckoutOnServer,
  computeElapsedRentalDaysClient,
  computeRentalTotalPreview,
  createEquipmentActionLock,
  createEquipmentAssetOnServer,
  createEquipmentCheckoutOnServer,
  createEquipmentRequestFence,
  defaultPostReturnAssetStatus,
  deleteEquipmentAssetOnServer,
  deleteEquipmentPhotoOnServer,
  equipmentAssetStatusLabelKey,
  equipmentAssetStatusTone,
  equipmentCategoryLabelKey,
  equipmentCheckoutStatusLabelKey,
  equipmentCheckoutStatusTone,
  equipmentConditionLabelKey,
  equipmentConditionTone,
  equipmentOwnershipLabelKey,
  equipmentPhotoKindLabelKey,
  equipmentPhotoKindTone,
  evaluateRecordExpenseGate,
  evictEquipmentPhotoPreviewsOverBudget,
  fetchProjectEquipmentPhotoPreviewOnServer,
  flushEquipmentQueue,
  formatEquipmentMoneyDisplay,
  getEquipmentAssetOnServer,
  getEquipmentCheckoutOnServer,
  isEquipmentQueueIdempotencyExpired,
  isPostReturnAssetStatusAllowed,
  isQueuedEquipmentMutationAutoRetryEligible,
  isQueuedEquipmentPhotoAutoRetryEligible,
  listEquipmentAssetsOnServer,
  listEquipmentCheckoutsOnServer,
  loadEquipmentProjectContextOnServer,
  parseEquipmentRentalDaysInput,
  removeDeletedAssetFromList,
  resolveEffectiveEquipmentCanManage,
  returnEquipmentCheckoutOnServer,
  sharedEquipmentIdempotencyStore,
  shouldRetainEquipmentIdempotencyKeyAfterError,
  updateEquipmentAssetOnServer,
  updateEquipmentCheckoutOnServer,
  uploadSingleEquipmentPhoto,
  validateEquipmentAssetFormInput,
  validateEquipmentCheckoutFormInput,
  validateEquipmentPhotoAsset,
  type EquipmentActionOutcome,
  type EquipmentAssetCategory,
  type EquipmentAssetCategoryFilter,
  type EquipmentAssetDetailApiResult,
  type EquipmentAssetOwnershipFilter,
  type EquipmentAssetOwnershipKind,
  type EquipmentAssetStatusFilter,
  type EquipmentAssetUpdatableStatus,
  type EquipmentAssetView,
  type EquipmentCheckoutDetailApiResult,
  type EquipmentCheckoutReturnOutcome,
  type EquipmentCheckoutStatusFilter,
  type EquipmentCheckoutSummary,
  type EquipmentCheckoutView,
  type EquipmentClient,
  type EquipmentCondition,
  type EquipmentMemberPickerOption,
  type EquipmentPhotoItem,
  type EquipmentPhotoKind,
  type EquipmentPhotoPreviewCacheEntry,
  type EquipmentPhotoValidationReason,
  type EquipmentQueueScope,
  type QueuedEquipmentCheckoutDraft,
  type QueuedEquipmentPhotoUpload,
  type QueuedEquipmentReturnUpdate,
  type TeamworkEquipmentQueue,
} from './equipment-model.ts';

export interface ProjectEquipmentTarget {
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  isTemplate?: boolean | undefined;
  canManage: boolean;
  canWrite: boolean;
  canManageCatalog: boolean;
}

export interface ProjectEquipmentSheetProps {
  client: EquipmentClient;
  getAccessToken: () => Promise<string | null>;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  isTemplate?: boolean;
  canManage: boolean;
  canWrite: boolean;
  canManageCatalog: boolean;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: CryptoPort;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  equipmentQueue?: TeamworkEquipmentQueue;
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

type SheetTab = 'checkouts' | 'catalog';

interface DraftPhotoPending {
  localId: string;
  kind: EquipmentPhotoKind;
  caption: string;
  asset: CapturedReceiptAsset;
  sha256: string | null;
}

function mapPhotoValidationError(reason: EquipmentPhotoValidationReason): string {
  switch (reason) {
    case 'empty':
      return t('teamwork.equipment.photos.errorEmpty');
    case 'too_large':
      return t('teamwork.equipment.photos.errorTooLarge');
    case 'unsupported_type':
      return t('teamwork.equipment.photos.errorUnsupported');
    default:
      return t('teamwork.equipment.photos.errorInvalidSource');
  }
}

export function ProjectEquipmentSheet(props: ProjectEquipmentSheetProps) {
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
    canManage,
    canWrite,
    canManageCatalog,
    locale,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    idempotencyStore = sharedEquipmentIdempotencyStore,
    equipmentQueue = teamworkEquipmentQueue,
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
  const queueScope: EquipmentQueueScope | null = useMemo(() => {
    if (!serverUrl || !orgId || !userId) return null;
    return { serverUrl, orgId, orgSlug, userId };
  }, [serverUrl, orgId, orgSlug, userId]);

  const isArchived = projectStatus === 'archived';
  const [serverCanManage, setServerCanManage] = useState<boolean | null>(null);
  const [serverCanManageCatalog, setServerCanManageCatalog] = useState<boolean | null>(null);
  const effectiveCanManage = resolveEffectiveEquipmentCanManage({
    isArchived,
    propCanManage: canManage,
    serverCanManage,
  });
  const effectiveCanWrite = canWrite || effectiveCanManage;
  const effectiveCanManageCatalog = serverCanManageCatalog ?? canManageCatalog;
  const isViewer = !effectiveCanWrite && !effectiveCanManage;
  const gateOpts = useMemo(
    () => ({ canManage: effectiveCanManage, projectStatus, isTemplate }),
    [effectiveCanManage, projectStatus, isTemplate],
  );
  const canCreateCheckout = canCreateEquipmentCheckout(gateOpts);
  const canUseAdvisor = canUseEquipmentAdvisor(effectiveCanWrite, effectiveCanManage);

  // Active tab & filters
  const [activeTab, setActiveTab] = useState<SheetTab>('checkouts');
  const [checkoutStatusFilter, setCheckoutStatusFilter] =
    useState<EquipmentCheckoutStatusFilter>('all');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [checkoutSearchInput, setCheckoutSearchInput] = useState('');
  const [debouncedCheckoutSearch, setDebouncedCheckoutSearch] = useState('');
  const [checkoutLimit, setCheckoutLimit] = useState<number>(EQUIPMENT_CHECKOUT_LIST_STEP);

  const [assetStatusFilter, setAssetStatusFilter] = useState<EquipmentAssetStatusFilter>('all');
  const [assetCategoryFilter, setAssetCategoryFilter] =
    useState<EquipmentAssetCategoryFilter>('all');
  const [assetOwnershipFilter, setAssetOwnershipFilter] =
    useState<EquipmentAssetOwnershipFilter>('all');
  const [assetSearchInput, setAssetSearchInput] = useState('');
  const [debouncedAssetSearch, setDebouncedAssetSearch] = useState('');
  const [assetLimit, setAssetLimit] = useState<number>(EQUIPMENT_ASSET_LIST_STEP);

  // Server data state
  const [checkouts, setCheckouts] = useState<EquipmentCheckoutView[]>([]);
  const [summary, setSummary] = useState<EquipmentCheckoutSummary | null>(null);
  const [selectedCheckoutId, setSelectedCheckoutId] = useState<string | null>(null);
  const [selectedCheckoutDetail, setSelectedCheckoutDetail] =
    useState<EquipmentCheckoutDetailApiResult | null>(null);
  const [photoKindFilter, setPhotoKindFilter] = useState<'all' | EquipmentPhotoKind>('all');

  const [assets, setAssets] = useState<EquipmentAssetView[]>([]);
  const [availableAssets, setAvailableAssets] = useState<EquipmentAssetView[]>([]);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [selectedAssetDetail, setSelectedAssetDetail] =
    useState<EquipmentAssetDetailApiResult | null>(null);

  const [members, setMembers] = useState<EquipmentMemberPickerOption[]>([]);
  const [projectCurrency, setProjectCurrency] = useState<string>('VND');

  // Loading & error state
  const [loadingCheckouts, setLoadingCheckouts] = useState<boolean>(!isOfflineOrReadOnly);
  const [loadingAssets, setLoadingAssets] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMoreCheckouts, setLoadingMoreCheckouts] = useState<boolean>(false);
  const [loadingMoreAssets, setLoadingMoreAssets] = useState<boolean>(false);
  const [loadingCheckoutDetail, setLoadingCheckoutDetail] = useState<boolean>(false);
  const [loadingAssetDetail, setLoadingAssetDetail] = useState<boolean>(false);
  const [checkoutsError, setCheckoutsError] = useState<string | null>(null);
  const [checkoutDetailError, setCheckoutDetailError] = useState<string | null>(null);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [assetDetailError, setAssetDetailError] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Offline field queue state
  const [queuedCheckouts, setQueuedCheckouts] = useState<QueuedEquipmentCheckoutDraft[]>([]);
  const [queuedReturns, setQueuedReturns] = useState<QueuedEquipmentReturnUpdate[]>([]);
  const [queuedPhotos, setQueuedPhotos] = useState<QueuedEquipmentPhotoUpload[]>([]);
  const [syncingQueue, setSyncingQueue] = useState<boolean>(false);
  const [queueAutoPaused, setQueueAutoPaused] = useState<boolean>(false);
  const queueCooldownUntilRef = useRef<number>(0);
  const pendingForceRetryRef = useRef<boolean>(false);

  // Condition photo upload & authenticated preview state
  const [uploadPhotoKind, setUploadPhotoKind] = useState<EquipmentPhotoKind>('checkout');
  const [uploadPhotoCaption, setUploadPhotoCaption] = useState('');
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [photoPreviews, setPhotoPreviews] = useState<
    Record<string, EquipmentPhotoPreviewCacheEntry>
  >({});
  const photoPreviewsRef = useRef<Record<string, EquipmentPhotoPreviewCacheEntry>>({});
  photoPreviewsRef.current = photoPreviews;
  const [fullscreenPhoto, setFullscreenPhoto] = useState<EquipmentPhotoItem | null>(null);
  const fullscreenPhotoIdRef = useRef<string | null>(null);
  fullscreenPhotoIdRef.current = fullscreenPhoto?.id ?? null;
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);

  // Create / Edit / Edit-Queued Check-Out modal state
  const [checkoutFormOpen, setCheckoutFormOpen] = useState(false);
  const [checkoutFormMode, setCheckoutFormMode] = useState<'create' | 'edit' | 'edit-queued'>(
    'create',
  );
  const [editingCheckoutId, setEditingCheckoutId] = useState<string | null>(null);
  const [editingQueuedCheckoutId, setEditingQueuedCheckoutId] = useState<string | null>(null);
  const [editCheckoutExpectedUpdatedAt, setEditCheckoutExpectedUpdatedAt] = useState('');
  const [formAssetId, setFormAssetId] = useState<string>('');
  const [formCheckoutNumber, setFormCheckoutNumber] = useState('');
  const [formCustodianMemberId, setFormCustodianMemberId] = useState<string | null>(null);
  const [formCustodianName, setFormCustodianName] = useState('');
  const [formExpectedReturnDate, setFormExpectedReturnDate] = useState('');
  const [formCheckoutCondition, setFormCheckoutCondition] =
    useState<EquipmentCondition>('good');
  const [formDailyRentalRate, setFormDailyRentalRate] = useState('');
  const [formCurrency, setFormCurrency] = useState('VND');
  const [formCheckoutNote, setFormCheckoutNote] = useState('');
  const [draftPhotos, setDraftPhotos] = useState<DraftPhotoPending[]>([]);
  const [draftPhotoKind, setDraftPhotoKind] = useState<EquipmentPhotoKind>('checkout');
  const [draftPhotoCaption, setDraftPhotoCaption] = useState('');
  const [checkoutFormError, setCheckoutFormError] = useState<string | null>(null);
  const [checkoutFormStale, setCheckoutFormStale] = useState(false);

  // Return / Lost-Damaged modal state
  const [returnModalOpen, setReturnModalOpen] = useState(false);
  const [returnCheckoutTarget, setReturnCheckoutTarget] = useState<EquipmentCheckoutView | null>(
    null,
  );
  const [returnOutcome, setReturnOutcome] = useState<EquipmentCheckoutReturnOutcome>('returned');
  const [returnCondition, setReturnCondition] = useState<EquipmentCondition>('good');
  const [returnRentalDaysInput, setReturnRentalDaysInput] = useState('0');
  const [returnNextAssetStatus, setReturnNextAssetStatus] =
    useState<EquipmentAssetUpdatableStatus>('available');
  const [returnNote, setReturnNote] = useState('');
  const [returnRecordExpense, setReturnRecordExpense] = useState(false);
  const [returnExpenseBillable, setReturnExpenseBillable] = useState(false);
  const [returnDraftPhotos, setReturnDraftPhotos] = useState<DraftPhotoPending[]>([]);
  const [returnPhotoCaption, setReturnPhotoCaption] = useState('');
  const [returnModalError, setReturnModalError] = useState<string | null>(null);
  const [returnModalStale, setReturnModalStale] = useState(false);

  // Cancel Check-Out modal state
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelCheckoutTarget, setCancelCheckoutTarget] = useState<EquipmentCheckoutView | null>(
    null,
  );
  const [cancelReason, setCancelReason] = useState('');
  const [cancelModalError, setCancelModalError] = useState<string | null>(null);
  const [cancelModalStale, setCancelModalStale] = useState(false);

  // Asset Create / Edit modal state (admin-only)
  const [assetFormOpen, setAssetFormOpen] = useState(false);
  const [assetFormMode, setAssetFormMode] = useState<'create' | 'edit'>('create');
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null);
  const [editingAssetOriginalStatus, setEditingAssetOriginalStatus] =
    useState<EquipmentAssetView['status']>('available');
  const [editAssetExpectedUpdatedAt, setEditAssetExpectedUpdatedAt] = useState('');
  const [assetCodeInput, setAssetCodeInput] = useState('');
  const [assetNameInput, setAssetNameInput] = useState('');
  const [assetCategoryInput, setAssetCategoryInput] = useState<EquipmentAssetCategory>('power_tool');
  const [assetOwnershipInput, setAssetOwnershipInput] =
    useState<EquipmentAssetOwnershipKind>('owned');
  const [assetStatusInput, setAssetStatusInput] =
    useState<EquipmentAssetUpdatableStatus>('available');
  const [assetRateInput, setAssetRateInput] = useState('0');
  const [assetCurrencyInput, setAssetCurrencyInput] = useState('VND');
  const [assetSerialInput, setAssetSerialInput] = useState('');
  const [assetVendorInput, setAssetVendorInput] = useState('');
  const [assetNotesInput, setAssetNotesInput] = useState('');
  const [assetFormError, setAssetFormError] = useState<string | null>(null);
  const [assetFormStale, setAssetFormStale] = useState(false);

  // Refs & request fences
  const mountedRef = useRef(true);
  const checkoutsFenceRef = useRef(createEquipmentRequestFence());
  const checkoutDetailFenceRef = useRef(createEquipmentRequestFence());
  const assetsFenceRef = useRef(createEquipmentRequestFence());
  const availableAssetsFenceRef = useRef(createEquipmentRequestFence());
  const assetDetailFenceRef = useRef(createEquipmentRequestFence());
  const contextFenceRef = useRef(createEquipmentRequestFence());
  const actionLockRef = useRef(createEquipmentActionLock());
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

  const editingQueuedCheckoutIdRef = useRef<string | null>(null);
  editingQueuedCheckoutIdRef.current = editingQueuedCheckoutId;

  useEffect(() => {
    mountedRef.current = true;
    const cf = checkoutsFenceRef.current;
    const cdf = checkoutDetailFenceRef.current;
    const af = assetsFenceRef.current;
    const aaf = availableAssetsFenceRef.current;
    const adf = assetDetailFenceRef.current;
    const ctxf = contextFenceRef.current;
    return () => {
      mountedRef.current = false;
      const activeEditId = editingQueuedCheckoutIdRef.current;
      if (activeEditId) {
        equipmentQueue.endEdit(activeEditId);
        editingQueuedCheckoutIdRef.current = null;
      }
      cf.invalidate();
      cdf.invalidate();
      af.invalidate();
      aaf.invalidate();
      adf.invalidate();
      ctxf.invalidate();
    };
  }, [equipmentQueue]);

  // Debounce search inputs
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedCheckoutSearch(checkoutSearchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [checkoutSearchInput]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedAssetSearch(assetSearchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [assetSearchInput]);

  // Reset pagination when filters change
  useEffect(() => {
    setCheckoutLimit(EQUIPMENT_CHECKOUT_LIST_STEP);
  }, [checkoutStatusFilter, overdueOnly, debouncedCheckoutSearch, projectId, scopeKey]);

  useEffect(() => {
    setAssetLimit(EQUIPMENT_ASSET_LIST_STEP);
  }, [assetStatusFilter, assetCategoryFilter, assetOwnershipFilter, debouncedAssetSearch, scopeKey]);

  // Reset state cleanly on project or tenant change
  useEffect(() => {
    checkoutsFenceRef.current.invalidate();
    checkoutDetailFenceRef.current.invalidate();
    assetsFenceRef.current.invalidate();
    availableAssetsFenceRef.current.invalidate();
    assetDetailFenceRef.current.invalidate();
    contextFenceRef.current.invalidate();
    setServerCanManage(null);
    setServerCanManageCatalog(null);
    setSelectedCheckoutId(null);
    setSelectedCheckoutDetail(null);
    setSelectedAssetId(null);
    setSelectedAssetDetail(null);
    setCheckouts([]);
    setSummary(null);
    setAssets([]);
    setAvailableAssets([]);
    setPhotoPreviews({});
    setFullscreenPhoto(null);
    setFeedback(null);
    setNeedsMfa(false);
    setQueueAutoPaused(false);
    queueCooldownUntilRef.current = 0;
  }, [projectId, scopeKey]);

  // Helper: map server error kind to user-friendly Vietnamese/English copy
  const formatOutcomeError = useCallback(
    (
      outcome: Extract<EquipmentActionOutcome<unknown>, { ok: false }>,
      targetKind: 'checkout' | 'asset' = 'checkout',
    ): string => {
      if (outcome.kind === 'mfa') return t('stepUp.kernel');
      if (outcome.kind === 'offline') {
        return t('teamwork.equipment.offlineWriteBlocked', { gm: gmName });
      }
      if (outcome.kind === 'forbidden') return t('teamwork.equipment.error.restricted');
      if (outcome.kind === 'stale') {
        return targetKind === 'asset'
          ? t('teamwork.equipment.error.staleAsset')
          : t('teamwork.equipment.error.staleCheckout');
      }
      if (outcome.kind === 'locked') return t('teamwork.equipment.error.checkoutLocked');
      if (outcome.kind === 'duplicate-code') {
        return outcome.code === 'PROJECT_EQUIPMENT_ASSET_CODE_EXISTS'
          ? t('teamwork.equipment.error.assetCodeExists')
          : t('teamwork.equipment.error.checkoutNumberExists');
      }
      if (outcome.kind === 'asset-checked-out') {
        return t('teamwork.equipment.error.assetCheckedOut');
      }
      if (outcome.kind === 'asset-unavailable') {
        return t('teamwork.equipment.error.assetNotAvailable');
      }
      if (outcome.kind === 'asset-has-checkouts') {
        return t('teamwork.equipment.error.assetHasCheckouts');
      }
      if (outcome.kind === 'photo-limit') {
        return t('teamwork.equipment.photos.limitReached', {
          max: String(EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
        });
      }
      if (outcome.kind === 'expense-currency-mismatch') {
        return t('teamwork.equipment.error.expenseCurrencyMismatch');
      }
      if (outcome.kind === 'expense-zero-total') {
        return t('teamwork.equipment.error.expenseZeroTotal');
      }
      if (outcome.kind === 'return-before-checkout') {
        return t('teamwork.equipment.error.returnBeforeCheckout');
      }
      return outcome.message?.trim() || t('teamwork.equipment.error.generic');
    },
    [gmName],
  );

  // Loaders
  const loadCheckouts = useCallback(
    async (opts?: { isRefresh?: boolean; isLoadMore?: boolean; limitOverride?: number }) => {
      if (isOfflineOrReadOnly) {
        setLoadingCheckouts(false);
        setRefreshing(false);
        setLoadingMoreCheckouts(false);
        return;
      }
      const token = checkoutsFenceRef.current.next(
        `${scopeKey}|${checkoutStatusFilter}|${overdueOnly ? '1' : '0'}|${debouncedCheckoutSearch}`,
        projectId,
      );
      if (opts?.isRefresh) setRefreshing(true);
      else if (opts?.isLoadMore) setLoadingMoreCheckouts(true);
      else setLoadingCheckouts(true);

      const outcome = await listEquipmentCheckoutsOnServer({
        client,
        projectId,
        status: checkoutStatusFilter === 'all' ? undefined : checkoutStatusFilter,
        overdueOnly,
        search: debouncedCheckoutSearch || undefined,
        limit: opts?.limitOverride ?? checkoutLimit,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !checkoutsFenceRef.current.isCurrent(token)) return;
      setLoadingCheckouts(false);
      setRefreshing(false);
      setLoadingMoreCheckouts(false);

      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setCheckoutsError(formatOutcomeError(outcome, 'checkout'));
        return;
      }
      setNeedsMfa(false);
      setCheckoutsError(null);
      setCheckouts(outcome.value.items);
      setSummary(outcome.value.summary);
      setServerCanManage(outcome.value.canManage);
    },
    [
      canStillApply,
      checkoutLimit,
      checkoutStatusFilter,
      client,
      debouncedCheckoutSearch,
      formatOutcomeError,
      isOfflineOrReadOnly,
      overdueOnly,
      projectId,
      scopeKey,
    ],
  );

  const loadAssets = useCallback(
    async (opts?: { isLoadMore?: boolean; limitOverride?: number }) => {
      if (isOfflineOrReadOnly) {
        setLoadingAssets(false);
        setLoadingMoreAssets(false);
        return;
      }
      const token = assetsFenceRef.current.next(
        `${scopeKey}|${assetStatusFilter}|${assetCategoryFilter}|${assetOwnershipFilter}|${debouncedAssetSearch}`,
        projectId,
      );
      if (opts?.isLoadMore) setLoadingMoreAssets(true);
      else setLoadingAssets(true);

      const outcome = await listEquipmentAssetsOnServer({
        client,
        status: assetStatusFilter === 'all' ? undefined : assetStatusFilter,
        category: assetCategoryFilter === 'all' ? undefined : assetCategoryFilter,
        ownershipKind: assetOwnershipFilter === 'all' ? undefined : assetOwnershipFilter,
        search: debouncedAssetSearch || undefined,
        limit: opts?.limitOverride ?? assetLimit,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !assetsFenceRef.current.isCurrent(token)) return;
      setLoadingAssets(false);
      setLoadingMoreAssets(false);

      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setAssetsError(formatOutcomeError(outcome, 'asset'));
        return;
      }
      setAssetsError(null);
      setAssets(outcome.value.items);
      setServerCanManageCatalog(outcome.value.canManageCatalog);
    },
    [
      assetCategoryFilter,
      assetLimit,
      assetOwnershipFilter,
      assetStatusFilter,
      canStillApply,
      client,
      debouncedAssetSearch,
      formatOutcomeError,
      isOfflineOrReadOnly,
      projectId,
      scopeKey,
    ],
  );

  const loadAvailableAssetsForPicker = useCallback(async () => {
    if (isOfflineOrReadOnly) return;
    const token = availableAssetsFenceRef.current.next(scopeKey, projectId);
    const outcome = await listEquipmentAssetsOnServer({
      client,
      status: 'available',
      limit: EQUIPMENT_ASSET_LIST_LIMIT_MAX,
      isOffline: isOfflineOrReadOnly,
      onKernelError: (err) => onKernelErrorRef.current?.(err),
    });
    if (!canStillApply() || !availableAssetsFenceRef.current.isCurrent(token)) return;
    if (outcome.ok) {
      setAvailableAssets(outcome.value.items);
      setServerCanManageCatalog(outcome.value.canManageCatalog);
    }
  }, [canStillApply, client, isOfflineOrReadOnly, projectId, scopeKey]);

  const loadCheckoutDetail = useCallback(
    async (checkoutId: string) => {
      if (isOfflineOrReadOnly) return;
      const token = checkoutDetailFenceRef.current.next(`${scopeKey}|${checkoutId}`, projectId);
      setLoadingCheckoutDetail(true);
      setCheckoutDetailError(null);
      const outcome = await getEquipmentCheckoutOnServer({
        client,
        projectId,
        checkoutId,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !checkoutDetailFenceRef.current.isCurrent(token)) return;
      setLoadingCheckoutDetail(false);
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setCheckoutDetailError(formatOutcomeError(outcome, 'checkout'));
        return;
      }
      setSelectedCheckoutDetail(outcome.value);
      setServerCanManage(outcome.value.canManage);
      setCheckouts((prev) =>
        applyMutatedCheckoutToList(prev, outcome.value.checkout, {
          statusFilter: checkoutStatusFilter,
          overdueOnly,
        }),
      );
    },
    [
      canStillApply,
      checkoutStatusFilter,
      client,
      formatOutcomeError,
      isOfflineOrReadOnly,
      overdueOnly,
      projectId,
      scopeKey,
    ],
  );

  const loadAssetDetail = useCallback(
    async (assetId: string) => {
      if (isOfflineOrReadOnly) return;
      const token = assetDetailFenceRef.current.next(`${scopeKey}|${assetId}`, projectId);
      setLoadingAssetDetail(true);
      setAssetDetailError(null);
      const outcome = await getEquipmentAssetOnServer({
        client,
        assetId,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !assetDetailFenceRef.current.isCurrent(token)) return;
      setLoadingAssetDetail(false);
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setAssetDetailError(formatOutcomeError(outcome, 'asset'));
        return;
      }
      setSelectedAssetDetail(outcome.value);
      setServerCanManageCatalog(outcome.value.canManageCatalog);
      setAssets((prev) =>
        applyMutatedAssetToList(prev, outcome.value.asset, {
          statusFilter: assetStatusFilter,
          categoryFilter: assetCategoryFilter,
          ownershipFilter: assetOwnershipFilter,
        }),
      );
    },
    [
      assetCategoryFilter,
      assetOwnershipFilter,
      assetStatusFilter,
      canStillApply,
      client,
      formatOutcomeError,
      isOfflineOrReadOnly,
      projectId,
      scopeKey,
    ],
  );

  // Load project members & project currency once per project
  useEffect(() => {
    if (isOfflineOrReadOnly) return;
    const token = contextFenceRef.current.next(scopeKey, projectId);
    void loadEquipmentProjectContextOnServer({ client, projectId }).then((ctx) => {
      if (!canStillApply() || !contextFenceRef.current.isCurrent(token)) return;
      setMembers(ctx.members);
      if (ctx.projectCurrency) setProjectCurrency(ctx.projectCurrency);
    });
  }, [canStillApply, client, isOfflineOrReadOnly, projectId, scopeKey]);

  useEffect(() => {
    void loadCheckouts();
  }, [loadCheckouts, refreshToken]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets, refreshToken]);

  useEffect(() => {
    void loadAvailableAssetsForPicker();
  }, [loadAvailableAssetsForPicker, refreshToken]);

  useEffect(() => {
    if (selectedCheckoutId) {
      void loadCheckoutDetail(selectedCheckoutId);
    } else {
      setSelectedCheckoutDetail(null);
      setCheckoutDetailError(null);
    }
  }, [selectedCheckoutId, loadCheckoutDetail]);

  useEffect(() => {
    if (selectedAssetId) {
      void loadAssetDetail(selectedAssetId);
    } else {
      setSelectedAssetDetail(null);
      setAssetDetailError(null);
    }
  }, [selectedAssetId, loadAssetDetail]);

  // Load & subscribe to offline field queue for this project
  useEffect(() => {
    if (!queueScope) {
      setQueuedCheckouts([]);
      setQueuedReturns([]);
      setQueuedPhotos([]);
      return;
    }
    let active = true;
    const refreshQueue = () => {
      void equipmentQueue.loadProject(queueScope, projectId).then((st) => {
        if (!active || !canStillApply()) return;
        setQueuedCheckouts(st.checkouts);
        setQueuedReturns(st.returns);
        setQueuedPhotos(st.photos);
      });
    };
    refreshQueue();
    const unsub = equipmentQueue.subscribe(refreshQueue);
    return () => {
      active = false;
      unsub();
    };
  }, [canStillApply, equipmentQueue, projectId, queueScope]);

  // Queue sync handler
  const handleSyncQueue = useCallback(
    async (forceRetry: boolean) => {
      if (!queueScope || isOfflineOrReadOnly || syncingQueue) return;
      if (forceRetry) {
        pendingForceRetryRef.current = false;
        setQueueAutoPaused(false);
        queueCooldownUntilRef.current = 0;
      }
      setSyncingQueue(true);
      try {
        const res = await flushEquipmentQueue({
          queue: equipmentQueue,
          scope: queueScope,
          projectId,
          client,
          getAccessToken: () => getAccessTokenRef.current(),
          blobPort,
          crypto,
          fetchFn: fetchFnRef.current,
          forceRetry,
          isScopeStillActive: () => canStillApply(),
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply()) return;

        if (res.stoppedReason === 'busy') {
          if (forceRetry) {
            pendingForceRetryRef.current = true;
            setFeedback({ tone: 'info', text: t('teamwork.equipment.queue.syncing') });
          }
          queueCooldownUntilRef.current = Math.max(
            queueCooldownUntilRef.current,
            Date.now() + EQUIPMENT_QUEUE_BUSY_RETRY_MS,
          );
          return;
        }

        const projCheckouts = res.state.checkouts.filter((c) => c.projectId === projectId);
        const projReturns = res.state.returns.filter((r) => r.projectId === projectId);
        const projPhotos = res.state.photos.filter((p) => p.projectId === projectId);
        setQueuedCheckouts(projCheckouts);
        setQueuedReturns(projReturns);
        setQueuedPhotos(projPhotos);

        if (res.lastSummary) {
          setSummary(res.lastSummary);
        }
        if (res.syncedCount > 0) {
          void loadCheckouts();
          void loadAssets();
          void loadAvailableAssetsForPicker();
          if (selectedCheckoutId) {
            void loadCheckoutDetail(selectedCheckoutId);
          }
        }

        if (res.stoppedReason === 'mfa') {
          setNeedsMfa(true);
          setQueueAutoPaused(true);
          setFeedback({ tone: 'warn', text: t('stepUp.kernel') });
        } else if (res.stoppedReason === 'auth') {
          setQueueAutoPaused(true);
        } else if (res.stoppedReason === 'storage_error') {
          setQueueAutoPaused(true);
          setFeedback({
            tone: 'danger',
            text: t('teamwork.equipment.queue.tooLarge'),
          });
        } else if (res.stoppedReason === 'offline') {
          queueCooldownUntilRef.current = Date.now() + 10_000;
          if (forceRetry) {
            setFeedback({
              tone: 'warn',
              text: t('teamwork.equipment.queue.syncStillOffline'),
            });
          }
        } else if (res.syncedCount > 0) {
          setQueueAutoPaused(false);
          queueCooldownUntilRef.current = 0;
          setFeedback({
            tone: res.remainingCount > 0 ? 'warn' : 'info',
            text:
              res.remainingCount > 0
                ? t('teamwork.equipment.queue.syncPartial', {
                    synced: String(res.syncedCount),
                    remaining: String(res.remainingCount),
                  })
                : t('teamwork.equipment.queue.syncDone', {
                    synced: String(res.syncedCount),
                  }),
          });
        } else if (forceRetry && res.remainingCount > 0) {
          setFeedback({
            tone: 'warn',
            text: t('teamwork.equipment.queue.syncPartial', {
              synced: '0',
              remaining: String(res.remainingCount),
            }),
          });
        }
      } finally {
        if (mountedRef.current) setSyncingQueue(false);
      }
    },
    [
      blobPort,
      canStillApply,
      client,
      crypto,
      equipmentQueue,
      isOfflineOrReadOnly,
      loadAssets,
      loadAvailableAssetsForPicker,
      loadCheckoutDetail,
      loadCheckouts,
      projectId,
      queueScope,
      selectedCheckoutId,
      syncingQueue,
    ],
  );

  // Auto-flush on reconnect (offline -> online transition)
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if (wasOffline && !isOfflineOrReadOnly && queueScope) {
      setQueueAutoPaused(false);
      queueCooldownUntilRef.current = 0;
      void loadCheckouts();
      void loadAssets();
      void loadAvailableAssetsForPicker();
      if (queuedCheckouts.length + queuedReturns.length + queuedPhotos.length > 0) {
        void handleSyncQueue(true);
      }
    }
  }, [
    handleSyncQueue,
    isOfflineOrReadOnly,
    loadAssets,
    loadAvailableAssetsForPicker,
    loadCheckouts,
    queueScope,
    queuedCheckouts.length,
    queuedPhotos.length,
    queuedReturns.length,
  ]);

  // Scheduled auto-retry for eligible queued items when online
  useEffect(() => {
    if (isOfflineOrReadOnly || !queueScope || syncingQueue || queueAutoPaused) return;
    const nowMs = Date.now();
    const forcePending = pendingForceRetryRef.current;
    let earliest: number | null = null;
    for (const c of queuedCheckouts) {
      if (equipmentQueue.isEditing(c.id)) continue;
      const eligible = forcePending
        ? c.syncStatus !== 'syncing' && c.retryable && !isEquipmentQueueIdempotencyExpired(c, nowMs)
        : isQueuedEquipmentMutationAutoRetryEligible(c, nowMs);
      if (!eligible) continue;
      const due = forcePending ? nowMs : (c.nextRetryAt ?? nowMs);
      earliest = earliest === null ? due : Math.min(earliest, due);
    }
    for (const r of queuedReturns) {
      const eligible = forcePending
        ? r.syncStatus !== 'syncing' && r.retryable && !isEquipmentQueueIdempotencyExpired(r, nowMs)
        : isQueuedEquipmentMutationAutoRetryEligible(r, nowMs);
      if (!eligible) continue;
      const due = forcePending ? nowMs : (r.nextRetryAt ?? nowMs);
      earliest = earliest === null ? due : Math.min(earliest, due);
    }
    for (const p of queuedPhotos) {
      const eligible = forcePending
        ? p.syncStatus !== 'syncing' && p.retryable
        : isQueuedEquipmentPhotoAutoRetryEligible(p);
      if (!eligible) continue;
      const due = forcePending ? nowMs : (p.nextRetryAt ?? nowMs);
      earliest = earliest === null ? due : Math.min(earliest, due);
    }
    if (earliest === null) {
      pendingForceRetryRef.current = false;
      return;
    }
    const delayMs = Math.max(0, Math.max(earliest, queueCooldownUntilRef.current) - nowMs);
    const timer = setTimeout(() => {
      const retryForce = pendingForceRetryRef.current;
      pendingForceRetryRef.current = false;
      void handleSyncQueue(retryForce);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    equipmentQueue,
    handleSyncQueue,
    isOfflineOrReadOnly,
    queueAutoPaused,
    queueScope,
    queuedCheckouts,
    queuedPhotos,
    queuedReturns,
    syncingQueue,
  ]);

  // Authenticated condition photo preview loader (lazy per visible photo, bounded LRU cache)
  const visiblePhotos = useMemo(() => {
    const list = selectedCheckoutDetail?.photos ?? [];
    if (photoKindFilter === 'all') return list;
    return list.filter((p) => p.kind === photoKindFilter);
  }, [photoKindFilter, selectedCheckoutDetail]);

  const loadPhotoPreview = useCallback(
    async (photo: EquipmentPhotoItem, signal?: AbortSignal) => {
      if (isOfflineOrReadOnly) return;
      const existing = photoPreviewsRef.current[photo.id];
      if (existing && (existing.status === 'loaded' || existing.status === 'loading')) return;

      setPhotoPreviews((prev) => ({
        ...prev,
        [photo.id]: { status: 'loading', touchedAt: Date.now() },
      }));

      const outcome = await fetchProjectEquipmentPhotoPreviewOnServer(
        {
          serverUrl,
          orgSlug,
          photoId: photo.id,
          ...(signal ? { signal } : {}),
        },
        {
          fetchFn: fetchFnRef.current,
          getAccessToken: () => getAccessTokenRef.current(),
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        },
      );
      if (signal?.aborted) {
        if (mountedRef.current) {
          setPhotoPreviews((prev) => {
            if (prev[photo.id]?.status !== 'loading') return prev;
            const next = { ...prev };
            delete next[photo.id];
            return next;
          });
        }
        return;
      }
      if (!canStillApply()) return;

      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setPhotoPreviews((prev) => ({
          ...prev,
          [photo.id]: {
            status: 'error',
            errorCode: outcome.code,
            touchedAt: Date.now(),
          },
        }));
        return;
      }

      setPhotoPreviews((prev) => {
        const updated: Record<string, EquipmentPhotoPreviewCacheEntry> = {
          ...prev,
          [photo.id]: {
            status: 'loaded',
            dataUri: outcome.value.dataUri,
            mimeType: outcome.value.mimeType,
            touchedAt: Date.now(),
          },
        };
        const keep = new Set<string>([photo.id]);
        if (fullscreenPhotoIdRef.current) keep.add(fullscreenPhotoIdRef.current);
        return evictEquipmentPhotoPreviewsOverBudget(
          updated,
          keep,
          MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE,
        );
      });
    },
    [canStillApply, isOfflineOrReadOnly, orgSlug, serverUrl],
  );

  useEffect(() => {
    if (isOfflineOrReadOnly || visiblePhotos.length === 0) return;
    const controller = new AbortController();
    for (const photo of visiblePhotos.slice(0, MAX_EQUIPMENT_PHOTO_PREVIEW_CACHE)) {
      const entry = photoPreviewsRef.current[photo.id];
      if (!entry) {
        void loadPhotoPreview(photo, controller.signal);
      }
    }
    return () => controller.abort();
  }, [isOfflineOrReadOnly, loadPhotoPreview, previewRetryNonce, visiblePhotos]);

  // Capture / Pick condition photo helper
  const pickConditionPhoto = useCallback(
    async (source: 'camera' | 'library'): Promise<{
      ok: true;
      asset: CapturedReceiptAsset;
      sha256: string | null;
    } | { ok: false; error: string | null }> => {
      const captured =
        source === 'camera'
          ? await mediaPort.capturePhoto()
          : await mediaPort.pickImage();
      if (captured.status !== 'picked') {
        if (captured.status === 'cancelled') return { ok: false, error: null };
        if (captured.status === 'permission-denied') {
          return { ok: false, error: t('teamwork.equipment.photos.permissionDenied') };
        }
        return { ok: false, error: t('teamwork.equipment.photos.mediaUnavailable') };
      }

      let asset = captured.asset;
      if (!asset.bytes && asset.uri) {
        try {
          const bytes = await blobPort.readBytes(asset.uri);
          asset = { ...asset, bytes, sizeBytes: bytes.byteLength };
        } catch {
          return { ok: false, error: t('teamwork.equipment.photos.errorInvalidSource') };
        }
      }

      const validated = validateEquipmentPhotoAsset(asset);
      if (!validated.ok) {
        return { ok: false, error: mapPhotoValidationError(validated.reason) };
      }

      let sha256: string | null = null;
      if (validated.value.bytes) {
        try {
          sha256 = await computeBytesSha256Hex(crypto, validated.value.bytes);
        } catch {
          sha256 = null;
        }
      }

      return {
        ok: true,
        asset: {
          uri: validated.value.uri,
          bytes: validated.value.bytes,
          filename: validated.value.filename,
          mimeType: validated.value.mimeType,
          sizeBytes: validated.value.sizeBytes,
        },
        sha256,
      };
    },
    [blobPort, crypto, mediaPort],
  );

  // Upload or queue photo directly on an existing check-out
  const handleAddCheckoutPhoto = async (source: 'camera' | 'library') => {
    const checkout = selectedCheckoutDetail?.checkout;
    if (!checkout) return;
    const serverPhotoCount = selectedCheckoutDetail?.photos.length ?? checkout.photoCount;
    if (!canUploadEquipmentPhoto(checkout, serverPhotoCount, gateOpts)) return;
    if (processingPhoto) return;

    setProcessingPhoto(true);
    setFeedback(null);
    try {
      const picked = await pickConditionPhoto(source);
      if (!canStillApply()) return;
      if (!picked.ok) {
        if (picked.error) setFeedback({ tone: 'danger', text: picked.error });
        return;
      }

      if (isOfflineOrReadOnly) {
        if (!queueScope) {
          setFeedback({
            tone: 'danger',
            text: t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }),
          });
          return;
        }
        const queued = await equipmentQueue.enqueuePhoto(
          queueScope,
          {
            projectId,
            checkoutId: checkout.id,
            kind: uploadPhotoKind,
            caption: uploadPhotoCaption,
            asset: picked.asset,
            sha256: picked.sha256,
            existingServerPhotoCount: serverPhotoCount,
          },
          { crypto },
          { isScopeStillActive: () => canStillApply() },
        );
        if (!canStillApply()) return;
        if (!queued.ok) {
          const msg =
            queued.reason === 'photo_limit'
              ? t('teamwork.equipment.photos.limitReached', {
                  max: String(EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
                })
              : queued.reason === 'queue_full'
                ? t('teamwork.equipment.queue.queueFull', {
                    max: String(MAX_OFFLINE_EQUIPMENT_PHOTOS),
                  })
                : queued.reason === 'too_large'
                  ? t('teamwork.equipment.queue.tooLarge')
                  : t('teamwork.equipment.error.generic');
          setFeedback({ tone: 'danger', text: msg });
          return;
        }
        setUploadPhotoCaption('');
        setFeedback({ tone: 'info', text: t('teamwork.equipment.photos.queued') });
        return;
      }

      const tempItem: QueuedEquipmentPhotoUpload = {
        id: createIdempotencyKey(crypto),
        projectId,
        checkoutId: checkout.id,
        kind: uploadPhotoKind,
        caption: uploadPhotoCaption.trim().slice(0, EQUIPMENT_PHOTO_CAPTION_MAX),
        filename: picked.asset.filename,
        mimeType: picked.asset.mimeType as EquipmentPhotoItem['mimeType'],
        sizeBytes: picked.asset.sizeBytes,
        uri: picked.asset.uri ?? null,
        sha256: picked.sha256,
        ambiguousUpload: false,
        syncStatus: 'syncing',
        attempts: 0,
        serverAttempts: 0,
        nextRetryAt: null,
        retryable: true,
        lastErrorCode: null,
        lastErrorMessage: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const uploaded = await uploadSingleEquipmentPhoto(
        {
          fetchFn: fetchFnRef.current,
          getAccessToken: () => getAccessTokenRef.current(),
          blobPort,
          crypto,
          client: client.projects.equipmentCheckouts,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        },
        {
          scope: queueScope ?? { serverUrl, orgId: orgId ?? '', orgSlug, userId: userId ?? '' },
          item: tempItem,
          memoryBytes: picked.asset.bytes ?? null,
        },
      );
      if (!canStillApply()) return;

      if (uploaded.ok) {
        setUploadPhotoCaption('');
        setFeedback({ tone: 'info', text: t('teamwork.equipment.photos.uploaded') });
        void loadCheckoutDetail(checkout.id);
        void loadCheckouts();
        return;
      }

      if (uploaded.kind === 'mfa') {
        setNeedsMfa(true);
        setFeedback({ tone: 'warn', text: t('stepUp.kernel') });
        return;
      }

      // Network/transient failure -> fall back automatically into offline photo queue,
      // preserving tempItem.id and ambiguousUpload so reconnect flush reconciles duplicates.
      if (uploaded.kind === 'transient' && queueScope) {
        const queued = await equipmentQueue.enqueuePhoto(
          queueScope,
          {
            id: tempItem.id,
            projectId,
            checkoutId: checkout.id,
            kind: uploadPhotoKind,
            caption: uploadPhotoCaption,
            asset: picked.asset,
            sha256: picked.sha256,
            ambiguousUpload: uploaded.ambiguous,
            existingServerPhotoCount: serverPhotoCount,
          },
          { crypto },
          { isScopeStillActive: () => canStillApply() },
        );
        if (canStillApply() && queued.ok) {
          setUploadPhotoCaption('');
          setFeedback({
            tone: 'warn',
            text: t('teamwork.equipment.queue.networkFallbackSaved'),
          });
          return;
        }
      }

      setFeedback({
        tone: 'danger',
        text:
          uploaded.code === 'PROJECT_EQUIPMENT_PHOTO_LIMIT'
            ? t('teamwork.equipment.photos.limitReached', {
                max: String(EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
              })
            : uploaded.message?.trim() || t('teamwork.equipment.error.generic'),
      });
    } finally {
      if (mountedRef.current) setProcessingPhoto(false);
    }
  };

  const confirmDeletePhoto = (photo: EquipmentPhotoItem) => {
    const checkout = selectedCheckoutDetail?.checkout;
    if (!checkout) return;
    Alert.alert(
      t('teamwork.equipment.photos.deleteTitle'),
      t('teamwork.equipment.photos.deleteBody', { name: photo.filename || photo.id }),
      [
        { text: t('teamwork.equipment.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.equipment.photos.deleteConfirm'),
          style: 'destructive',
          onPress: () => void executeDeletePhoto(checkout.id, photo.id),
        },
      ],
    );
  };

  const executeDeletePhoto = async (checkoutId: string, photoId: string) => {
    const lockKey = `photo:delete:${photoId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `photo-delete:${photoId}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, photoId, crypto);
    try {
      const outcome = await deleteEquipmentPhotoOnServer({
        client,
        crypto,
        projectId,
        checkoutId,
        photoId,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome, 'checkout') });
        return;
      }
      setPhotoPreviews((prev) => {
        const next = { ...prev };
        delete next[photoId];
        return next;
      });
      if (fullscreenPhotoIdRef.current === photoId) setFullscreenPhoto(null);
      setSelectedCheckoutDetail((prev) =>
        prev && prev.checkout.id === checkoutId
          ? {
              ...prev,
              photos: prev.photos.filter((p) => p.id !== photoId),
              checkout: {
                ...prev.checkout,
                photoCount: Math.max(0, prev.checkout.photoCount - 1),
              },
            }
          : prev,
      );
      setFeedback({ tone: 'info', text: t('teamwork.equipment.photos.deleted') });
      void loadCheckouts();
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Draft photo helpers for Create Check-Out & Return modals
  const handleAddModalDraftPhoto = async (
    target: 'checkout' | 'return',
    source: 'camera' | 'library',
  ) => {
    const currentList = target === 'checkout' ? draftPhotos : returnDraftPhotos;
    if (currentList.length >= MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.equipment.queue.queueFull', {
          max: String(MAX_OFFLINE_EQUIPMENT_PHOTOS_PER_DRAFT),
        }),
      });
      return;
    }
    const picked = await pickConditionPhoto(source);
    if (!canStillApply()) return;
    if (!picked.ok) {
      if (picked.error) {
        if (target === 'checkout') setCheckoutFormError(picked.error);
        else setReturnModalError(picked.error);
      }
      return;
    }
    const entry: DraftPhotoPending = {
      localId: `draft-photo-${draftPhotoSeqRef.current++}`,
      kind:
        target === 'checkout'
          ? draftPhotoKind
          : returnOutcome === 'lost_damaged' || returnCondition === 'damaged'
            ? 'damage'
            : 'return',
      caption: (target === 'checkout' ? draftPhotoCaption : returnPhotoCaption)
        .trim()
        .slice(0, EQUIPMENT_PHOTO_CAPTION_MAX),
      asset: picked.asset,
      sha256: picked.sha256,
    };
    if (target === 'checkout') {
      setDraftPhotos((prev) => [...prev, entry]);
      setDraftPhotoCaption('');
    } else {
      setReturnDraftPhotos((prev) => [...prev, entry]);
      setReturnPhotoCaption('');
    }
  };

  // Check-Out Modal Openers
  const openCreateCheckoutModal = (preselectedAsset?: EquipmentAssetView) => {
    if (!canCreateCheckout) return;
    setCheckoutFormMode('create');
    setEditingCheckoutId(null);
    setEditingQueuedCheckoutId(null);
    setEditCheckoutExpectedUpdatedAt('');
    const chosen = preselectedAsset ?? availableAssets[0] ?? null;
    setFormAssetId(chosen?.id ?? '');
    setFormCheckoutNumber('');
    setFormCustodianMemberId(null);
    setFormCustodianName('');
    setFormExpectedReturnDate('');
    setFormCheckoutCondition('good');
    setFormDailyRentalRate(chosen?.dailyRentalRate ?? '');
    setFormCurrency(chosen?.currency ?? projectCurrency);
    setFormCheckoutNote('');
    setDraftPhotos([]);
    setDraftPhotoKind('checkout');
    setDraftPhotoCaption('');
    setCheckoutFormError(null);
    setCheckoutFormStale(false);
    setCheckoutFormOpen(true);
    if (!isOfflineOrReadOnly) {
      void loadAvailableAssetsForPicker();
    }
  };

  const openEditCheckoutModal = (checkout: EquipmentCheckoutView) => {
    if (!canEditEquipmentCheckout(checkout, gateOpts)) return;
    setCheckoutFormMode('edit');
    setEditingCheckoutId(checkout.id);
    setEditingQueuedCheckoutId(null);
    setEditCheckoutExpectedUpdatedAt(checkout.updatedAt);
    setFormAssetId(checkout.assetId);
    setFormCheckoutNumber(checkout.checkoutNumber);
    setFormCustodianMemberId(checkout.custodianMemberId);
    setFormCustodianName(checkout.custodianName);
    setFormExpectedReturnDate(checkout.expectedReturnDate ?? '');
    setFormCheckoutCondition(checkout.checkoutCondition);
    setFormDailyRentalRate(checkout.dailyRentalRate ?? '');
    setFormCurrency(checkout.currency);
    setFormCheckoutNote(checkout.checkoutNote);
    setDraftPhotos([]);
    setCheckoutFormError(null);
    setCheckoutFormStale(false);
    setCheckoutFormOpen(true);
  };

  const openEditQueuedCheckoutModal = (draft: QueuedEquipmentCheckoutDraft) => {
    if (draft.syncStatus === 'syncing') {
      setFeedback({ tone: 'warn', text: t('teamwork.equipment.queue.draftAlreadySyncing') });
      return;
    }
    equipmentQueue.beginEdit(draft.id);
    setCheckoutFormMode('edit-queued');
    setEditingCheckoutId(null);
    setEditingQueuedCheckoutId(draft.id);
    setEditCheckoutExpectedUpdatedAt('');
    setFormAssetId(draft.assetId);
    setFormCheckoutNumber(draft.checkoutNumber);
    setFormCustodianMemberId(draft.custodianMemberId);
    setFormCustodianName(draft.custodianName);
    setFormExpectedReturnDate(draft.expectedReturnDate ?? '');
    setFormCheckoutCondition(draft.checkoutCondition);
    setFormDailyRentalRate(draft.dailyRentalRate ?? '');
    setFormCurrency(draft.currency);
    setFormCheckoutNote(draft.checkoutNote);
    setDraftPhotos([]);
    setCheckoutFormError(null);
    setCheckoutFormStale(false);
    setCheckoutFormOpen(true);
  };

  const closeCheckoutFormModal = () => {
    if (editingQueuedCheckoutId) {
      equipmentQueue.endEdit(editingQueuedCheckoutId);
    }
    setCheckoutFormOpen(false);
    setEditingQueuedCheckoutId(null);
  };

  const handleSelectAssetForCheckout = (asset: EquipmentAssetView) => {
    setFormAssetId(asset.id);
    setFormDailyRentalRate(asset.dailyRentalRate ?? '');
    setFormCurrency(asset.currency);
  };

  // Submit Check-Out (Online, Offline Queue, Edit Online, or Edit Queued Draft)
  const submitCheckoutForm = async (saveMode: 'online' | 'offline') => {
    const validated = validateEquipmentCheckoutFormInput({
      requireAssetId: checkoutFormMode === 'create',
      assetId: formAssetId,
      checkoutNumber: formCheckoutNumber,
      expectedReturnDate: formExpectedReturnDate,
      dailyRentalRate: formDailyRentalRate,
      currency: formCurrency,
    });
    if (!validated.ok) {
      const errMap = {
        assetRequired: t('teamwork.equipment.error.assetRequired'),
        codeInvalid: t('teamwork.equipment.error.codeInvalid'),
        dateInvalid: t('teamwork.equipment.error.dateInvalid'),
        rateInvalid: t('teamwork.equipment.error.rateInvalid'),
      };
      setCheckoutFormError(errMap[validated.reason]);
      return;
    }
    setCheckoutFormError(null);
    setCheckoutFormStale(false);

    const trimmedRate = formDailyRentalRate.trim();
    const trimmedDate = formExpectedReturnDate.trim() || null;

    if (checkoutFormMode === 'edit-queued' && editingQueuedCheckoutId && queueScope) {
      const res = await equipmentQueue.updateCheckoutDraft(
        queueScope,
        editingQueuedCheckoutId,
        {
          checkoutNumber: formCheckoutNumber.trim(),
          custodianMemberId: formCustodianMemberId,
          custodianName: formCustodianName.trim(),
          expectedReturnDate: trimmedDate,
          checkoutCondition: formCheckoutCondition,
          dailyRentalRate: trimmedRate || null,
          currency: formCurrency,
          checkoutNote: formCheckoutNote.trim(),
        },
        { crypto },
        { isScopeStillActive: () => canStillApply() },
      );
      if (!canStillApply()) return;
      if (!res.ok) {
        setCheckoutFormError(
          res.reason === 'outcome_unknown'
            ? t('teamwork.equipment.queue.outcomeUnknownHint')
            : res.reason === 'in_flight'
              ? t('teamwork.equipment.queue.draftAlreadySyncing')
              : res.reason === 'too_large'
                ? t('teamwork.equipment.queue.tooLarge')
                : t('teamwork.equipment.error.generic'),
        );
        return;
      }
      closeCheckoutFormModal();
      setFeedback({ tone: 'info', text: t('teamwork.equipment.queue.draftUpdated') });
      return;
    }

    if (checkoutFormMode === 'create' && (saveMode === 'offline' || isOfflineOrReadOnly)) {
      if (!queueScope) {
        setCheckoutFormError(t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }));
        return;
      }
      const chosenAsset =
        availableAssets.find((a) => a.id === formAssetId) ??
        assets.find((a) => a.id === formAssetId) ??
        null;
      const queued = await equipmentQueue.enqueueCheckout(
        queueScope,
        {
          projectId,
          projectName,
          assetId: formAssetId,
          assetCode: chosenAsset?.code ?? '',
          assetName: chosenAsset?.name ?? formAssetId,
          checkoutNumber: formCheckoutNumber.trim() || undefined,
          custodianMemberId: formCustodianMemberId,
          custodianName: formCustodianName.trim(),
          expectedReturnDate: trimmedDate,
          checkoutCondition: formCheckoutCondition,
          dailyRentalRate: trimmedRate || null,
          currency: formCurrency,
          checkoutNote: formCheckoutNote.trim(),
          queuedPhotos: draftPhotos.map((p) => ({
            kind: p.kind,
            caption: p.caption,
            asset: p.asset,
            sha256: p.sha256,
          })),
        },
        { crypto },
        { isScopeStillActive: () => canStillApply() },
      );
      if (!canStillApply()) return;
      if (!queued.ok) {
        setCheckoutFormError(
          queued.reason === 'queue_full'
            ? t('teamwork.equipment.queue.queueFull', {
                max: String(MAX_OFFLINE_EQUIPMENT_CHECKOUTS),
              })
            : queued.reason === 'too_large'
              ? t('teamwork.equipment.queue.tooLarge')
              : t('teamwork.equipment.error.generic'),
        );
        return;
      }
      closeCheckoutFormModal();
      setFeedback({ tone: 'info', text: t('teamwork.equipment.queue.savedOffline') });
      return;
    }

    const lockKey =
      checkoutFormMode === 'edit' && editingCheckoutId
        ? `checkout:edit:${editingCheckoutId}`
        : 'checkout:create';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const sig = JSON.stringify({
      mode: checkoutFormMode,
      id: editingCheckoutId,
      assetId: formAssetId,
      number: formCheckoutNumber.trim(),
      memberId: formCustodianMemberId,
      custodianName: formCustodianName.trim(),
      expectedReturnDate: trimmedDate,
      condition: formCheckoutCondition,
      rate: trimmedRate,
      currency: formCurrency,
      note: formCheckoutNote.trim(),
      expectedUpdatedAt: editCheckoutExpectedUpdatedAt,
    });
    const slotKey =
      checkoutFormMode === 'edit' && editingCheckoutId
        ? `checkout-edit:${editingCheckoutId}`
        : 'checkout-create';
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      if (checkoutFormMode === 'edit' && editingCheckoutId) {
        const outcome = await updateEquipmentCheckoutOnServer({
          client,
          crypto,
          projectId,
          checkoutId: editingCheckoutId,
          expectedUpdatedAt: editCheckoutExpectedUpdatedAt,
          custodianMemberId: formCustodianMemberId,
          custodianName: formCustodianName.trim(),
          expectedReturnDate: trimmedDate,
          checkoutCondition: formCheckoutCondition,
          dailyRentalRate: trimmedRate || undefined,
          currency: formCurrency,
          checkoutNote: formCheckoutNote.trim(),
          idempotencyKey,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (
          outcome.ok ||
          !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
        ) {
          idempotencyStore.clear(idemScopeKey, slotKey);
        }
        if (!canStillApply()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          if (outcome.kind === 'stale') setCheckoutFormStale(true);
          setCheckoutFormError(formatOutcomeError(outcome, 'checkout'));
          return;
        }
        setSummary(outcome.value.summary);
        setCheckouts((prev) =>
          applyMutatedCheckoutToList(prev, outcome.value.checkout, {
            statusFilter: checkoutStatusFilter,
            overdueOnly,
          }),
        );
        if (selectedCheckoutId === editingCheckoutId) {
          setSelectedCheckoutDetail((prev) =>
            prev ? { ...prev, checkout: outcome.value.checkout } : prev,
          );
        }
        closeCheckoutFormModal();
        setFeedback({
          tone: 'info',
          text: t('teamwork.equipment.feedback.checkoutUpdated', {
            number: outcome.value.checkout.checkoutNumber,
          }),
        });
        return;
      }

      // Online create
      const outcome = await createEquipmentCheckoutOnServer({
        client,
        crypto,
        projectId,
        assetId: formAssetId,
        checkoutNumber: formCheckoutNumber.trim() || undefined,
        custodianMemberId: formCustodianMemberId,
        custodianName: formCustodianName.trim(),
        expectedReturnDate: trimmedDate,
        checkoutCondition: formCheckoutCondition,
        dailyRentalRate: trimmedRate || undefined,
        currency: formCurrency,
        checkoutNote: formCheckoutNote.trim(),
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });

      if (!outcome.ok && outcome.kind === 'offline' && queueScope) {
        const chosenAsset =
          availableAssets.find((a) => a.id === formAssetId) ??
          assets.find((a) => a.id === formAssetId) ??
          null;
        const queued = await equipmentQueue.enqueueCheckout(
          queueScope,
          {
            projectId,
            projectName,
            assetId: formAssetId,
            assetCode: chosenAsset?.code ?? '',
            assetName: chosenAsset?.name ?? formAssetId,
            checkoutNumber: formCheckoutNumber.trim() || undefined,
            custodianMemberId: formCustodianMemberId,
            custodianName: formCustodianName.trim(),
            expectedReturnDate: trimmedDate,
            checkoutCondition: formCheckoutCondition,
            dailyRentalRate: trimmedRate || null,
            currency: formCurrency,
            checkoutNote: formCheckoutNote.trim(),
            queuedPhotos: draftPhotos.map((p) => ({
              kind: p.kind,
              caption: p.caption,
              asset: p.asset,
              sha256: p.sha256,
            })),
            idempotencyKey,
            outcomeUnknown: true,
          },
          { crypto },
          { isScopeStillActive: () => canStillApply() },
        );
        if (queued.ok) {
          idempotencyStore.clear(idemScopeKey, slotKey);
          if (canStillApply()) {
            closeCheckoutFormModal();
            setFeedback({
              tone: 'warn',
              text: t('teamwork.equipment.queue.networkFallbackSaved'),
            });
            return;
          }
        }
      }

      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setCheckoutFormError(formatOutcomeError(outcome, 'checkout'));
        return;
      }

      const createdCheckout = outcome.value.checkout;
      setSummary(outcome.value.summary);
      setCheckouts((prev) =>
        applyMutatedCheckoutToList(prev, createdCheckout, {
          statusFilter: checkoutStatusFilter,
          overdueOnly,
        }),
      );
      setAssets((prev) =>
        applyMutatedAssetToList(prev, outcome.value.asset, {
          statusFilter: assetStatusFilter,
          categoryFilter: assetCategoryFilter,
          ownershipFilter: assetOwnershipFilter,
        }),
      );

      let failedDraftPhotos = 0;
      if (draftPhotos.length > 0 && queueScope) {
        for (const p of draftPhotos) {
          const enq = await equipmentQueue.enqueuePhoto(
            queueScope,
            {
              projectId,
              checkoutId: createdCheckout.id,
              kind: p.kind,
              caption: p.caption,
              asset: p.asset,
              sha256: p.sha256,
            },
            { crypto },
            { isScopeStillActive: () => canStillApply() },
          );
          if (!enq.ok) failedDraftPhotos += 1;
        }
      }

      closeCheckoutFormModal();
      setFeedback({
        tone: failedDraftPhotos > 0 ? 'warn' : 'info',
        text:
          failedDraftPhotos > 0
            ? t('teamwork.equipment.photos.partialQueueFailed', {
                number: createdCheckout.checkoutNumber,
                failed: String(failedDraftPhotos),
              })
            : t('teamwork.equipment.feedback.checkoutCreated', {
                number: createdCheckout.checkoutNumber,
              }),
      });
      void loadAvailableAssetsForPicker();
      if (draftPhotos.length > 0 && queueScope) {
        void handleSyncQueue(false);
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Return / Lost-Damaged Modal Open & Submit
  const openReturnModal = (checkout: EquipmentCheckoutView) => {
    if (!canReturnEquipmentCheckout(checkout, gateOpts)) return;
    const elapsedDays = computeElapsedRentalDaysClient(checkout.checkedOutAt);
    setReturnCheckoutTarget(checkout);
    setReturnOutcome('returned');
    setReturnCondition('good');
    setReturnRentalDaysInput(String(elapsedDays));
    setReturnNextAssetStatus(defaultPostReturnAssetStatus('returned', 'good'));
    setReturnNote('');
    // HARD RULE: recordExpense MUST be unchecked by default every time modal opens!
    setReturnRecordExpense(false);
    setReturnExpenseBillable(false);
    setReturnDraftPhotos([]);
    setReturnPhotoCaption('');
    setReturnModalError(null);
    setReturnModalStale(false);
    setReturnModalOpen(true);
  };

  const parsedReturnDays = parseEquipmentRentalDaysInput(returnRentalDaysInput);
  const returnRentalPreview = useMemo(() => {
    if (!returnCheckoutTarget || parsedReturnDays === null) return null;
    return computeRentalTotalPreview({
      dailyRentalRate: returnCheckoutTarget.dailyRentalRate,
      rentalDays: parsedReturnDays,
      currency: returnCheckoutTarget.currency,
    });
  }, [parsedReturnDays, returnCheckoutTarget]);

  const returnExpenseGate = useMemo(
    () =>
      evaluateRecordExpenseGate({
        rentalTotalPositive: returnRentalPreview?.isPositive === true,
        checkoutCurrency: returnCheckoutTarget?.currency ?? projectCurrency,
        projectCurrency,
        projectStatus,
        isTemplate,
      }),
    [
      isTemplate,
      projectCurrency,
      projectStatus,
      returnCheckoutTarget?.currency,
      returnRentalPreview?.isPositive,
    ],
  );

  // If recordExpense becomes ineligible while modal is open (e.g. rentalDays changed to 0), uncheck it immediately.
  useEffect(() => {
    if (!returnExpenseGate.allowed && returnRecordExpense) {
      setReturnRecordExpense(false);
      setReturnExpenseBillable(false);
    }
  }, [returnExpenseGate.allowed, returnRecordExpense]);

  const handleReturnOutcomeOrConditionChange = (
    nextOutcome: EquipmentCheckoutReturnOutcome,
    nextCondition: EquipmentCondition,
  ) => {
    setReturnOutcome(nextOutcome);
    setReturnCondition(nextCondition);
    const defaultStatus = defaultPostReturnAssetStatus(nextOutcome, nextCondition);
    if (
      !isPostReturnAssetStatusAllowed(returnNextAssetStatus, {
        outcome: nextOutcome,
        returnCondition: nextCondition,
        canManageCatalog: effectiveCanManageCatalog,
      }) ||
      nextOutcome === 'lost_damaged' ||
      nextCondition === 'damaged'
    ) {
      setReturnNextAssetStatus(defaultStatus);
    }
  };

  const submitReturnCheckout = async (saveMode: 'online' | 'offline') => {
    if (!returnCheckoutTarget) return;
    if (parsedReturnDays === null) {
      setReturnModalError(t('teamwork.equipment.error.rentalDaysInvalid'));
      return;
    }
    setReturnModalError(null);
    setReturnModalStale(false);

    const safeRecordExpense = returnExpenseGate.allowed && returnRecordExpense;
    const safeBillable = safeRecordExpense && returnExpenseBillable;

    if (saveMode === 'offline' || isOfflineOrReadOnly) {
      if (!queueScope) {
        setReturnModalError(t('teamwork.equipment.offlineWriteBlocked', { gm: gmName }));
        return;
      }
      const queued = await equipmentQueue.enqueueReturn(
        queueScope,
        {
          projectId,
          checkoutId: returnCheckoutTarget.id,
          checkoutNumber: returnCheckoutTarget.checkoutNumber,
          assetName: returnCheckoutTarget.assetName,
          expectedUpdatedAt: returnCheckoutTarget.updatedAt,
          outcome: returnOutcome,
          returnCondition,
          rentalDays: parsedReturnDays,
          nextAssetStatus: returnNextAssetStatus,
          returnNote: returnNote.trim(),
          recordExpense: safeRecordExpense,
          expenseBillable: safeBillable,
          queuedPhotos: returnDraftPhotos.map((p) => ({
            kind: p.kind,
            caption: p.caption,
            asset: p.asset,
            sha256: p.sha256,
          })),
        },
        { crypto },
        { isScopeStillActive: () => canStillApply() },
      );
      if (!canStillApply()) return;
      if (!queued.ok) {
        setReturnModalError(
          queued.reason === 'duplicate_checkout'
            ? t('teamwork.equipment.queue.duplicateReturn')
            : queued.reason === 'queue_full'
              ? t('teamwork.equipment.queue.queueFull', {
                  max: String(MAX_OFFLINE_EQUIPMENT_RETURNS),
                })
              : queued.reason === 'too_large'
                ? t('teamwork.equipment.queue.tooLarge')
                : t('teamwork.equipment.error.generic'),
        );
        return;
      }
      setReturnModalOpen(false);
      setFeedback({ tone: 'info', text: t('teamwork.equipment.queue.savedOffline') });
      return;
    }

    const lockKey = `checkout:return:${returnCheckoutTarget.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const sig = JSON.stringify({
      checkoutId: returnCheckoutTarget.id,
      expectedUpdatedAt: returnCheckoutTarget.updatedAt,
      outcome: returnOutcome,
      returnCondition,
      rentalDays: parsedReturnDays,
      nextAssetStatus: returnNextAssetStatus,
      returnNote: returnNote.trim(),
      recordExpense: safeRecordExpense,
      expenseBillable: safeBillable,
    });
    const slotKey = `checkout-return:${returnCheckoutTarget.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      const outcome = await returnEquipmentCheckoutOnServer({
        client,
        crypto,
        projectId,
        checkoutId: returnCheckoutTarget.id,
        expectedUpdatedAt: returnCheckoutTarget.updatedAt,
        outcome: returnOutcome,
        returnCondition,
        rentalDays: parsedReturnDays,
        nextAssetStatus: returnNextAssetStatus,
        returnNote: returnNote.trim(),
        recordExpense: safeRecordExpense,
        expenseBillable: safeBillable,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });

      if (!outcome.ok && outcome.kind === 'offline' && queueScope) {
        const queued = await equipmentQueue.enqueueReturn(
          queueScope,
          {
            projectId,
            checkoutId: returnCheckoutTarget.id,
            checkoutNumber: returnCheckoutTarget.checkoutNumber,
            assetName: returnCheckoutTarget.assetName,
            expectedUpdatedAt: returnCheckoutTarget.updatedAt,
            outcome: returnOutcome,
            returnCondition,
            rentalDays: parsedReturnDays,
            nextAssetStatus: returnNextAssetStatus,
            returnNote: returnNote.trim(),
            recordExpense: safeRecordExpense,
            expenseBillable: safeBillable,
            queuedPhotos: returnDraftPhotos.map((p) => ({
              kind: p.kind,
              caption: p.caption,
              asset: p.asset,
              sha256: p.sha256,
            })),
            idempotencyKey,
            outcomeUnknown: true,
          },
          { crypto },
          { isScopeStillActive: () => canStillApply() },
        );
        if (queued.ok) {
          idempotencyStore.clear(idemScopeKey, slotKey);
          if (canStillApply()) {
            setReturnModalOpen(false);
            setFeedback({
              tone: 'warn',
              text: t('teamwork.equipment.queue.networkFallbackSaved'),
            });
            return;
          }
        }
      }

      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setReturnModalStale(true);
        setReturnModalError(formatOutcomeError(outcome, 'checkout'));
        return;
      }

      setSummary(outcome.value.summary);
      setCheckouts((prev) =>
        applyMutatedCheckoutToList(prev, outcome.value.checkout, {
          statusFilter: checkoutStatusFilter,
          overdueOnly,
        }),
      );
      setAssets((prev) =>
        applyMutatedAssetToList(prev, outcome.value.asset, {
          statusFilter: assetStatusFilter,
          categoryFilter: assetCategoryFilter,
          ownershipFilter: assetOwnershipFilter,
        }),
      );
      if (selectedCheckoutId === outcome.value.checkout.id) {
        setSelectedCheckoutDetail((prev) =>
          prev ? { ...prev, checkout: outcome.value.checkout } : prev,
        );
      }

      let failedDraftPhotos = 0;
      if (returnDraftPhotos.length > 0 && queueScope) {
        for (const p of returnDraftPhotos) {
          const enq = await equipmentQueue.enqueuePhoto(
            queueScope,
            {
              projectId,
              checkoutId: outcome.value.checkout.id,
              kind: p.kind,
              caption: p.caption,
              asset: p.asset,
              sha256: p.sha256,
            },
            { crypto },
            { isScopeStillActive: () => canStillApply() },
          );
          if (!enq.ok) failedDraftPhotos += 1;
        }
      }

      setReturnModalOpen(false);
      setFeedback({
        tone: failedDraftPhotos > 0 ? 'warn' : 'info',
        text:
          failedDraftPhotos > 0
            ? t('teamwork.equipment.photos.partialQueueFailed', {
                number: outcome.value.checkout.checkoutNumber,
                failed: String(failedDraftPhotos),
              })
            : outcome.value.expenseId
              ? t('teamwork.equipment.feedback.checkoutReturnedWithExpense', {
                  number: outcome.value.checkout.checkoutNumber,
                })
              : t('teamwork.equipment.feedback.checkoutReturned', {
                  number: outcome.value.checkout.checkoutNumber,
                }),
      });
      void loadAvailableAssetsForPicker();
      if (returnDraftPhotos.length > 0 && queueScope) {
        void handleSyncQueue(false);
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Cancel Check-Out Modal Open & Submit
  const openCancelModal = (checkout: EquipmentCheckoutView) => {
    if (!canCancelEquipmentCheckout(checkout, gateOpts)) return;
    setCancelCheckoutTarget(checkout);
    setCancelReason('');
    setCancelModalError(null);
    setCancelModalStale(false);
    setCancelModalOpen(true);
  };

  const submitCancelCheckout = async () => {
    if (!cancelCheckoutTarget) return;
    const lockKey = `checkout:cancel:${cancelCheckoutTarget.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const sig = JSON.stringify({
      checkoutId: cancelCheckoutTarget.id,
      expectedUpdatedAt: cancelCheckoutTarget.updatedAt,
      reason: cancelReason.trim(),
    });
    const slotKey = `checkout-cancel:${cancelCheckoutTarget.id}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);
    try {
      const outcome = await cancelEquipmentCheckoutOnServer({
        client,
        crypto,
        projectId,
        checkoutId: cancelCheckoutTarget.id,
        expectedUpdatedAt: cancelCheckoutTarget.updatedAt,
        reason: cancelReason.trim(),
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setCancelModalStale(true);
        setCancelModalError(formatOutcomeError(outcome, 'checkout'));
        return;
      }
      setSummary(outcome.value.summary);
      setCheckouts((prev) =>
        applyMutatedCheckoutToList(prev, outcome.value.checkout, {
          statusFilter: checkoutStatusFilter,
          overdueOnly,
        }),
      );
      setAssets((prev) =>
        applyMutatedAssetToList(prev, outcome.value.asset, {
          statusFilter: assetStatusFilter,
          categoryFilter: assetCategoryFilter,
          ownershipFilter: assetOwnershipFilter,
        }),
      );
      if (selectedCheckoutId === outcome.value.checkout.id) {
        setSelectedCheckoutDetail((prev) =>
          prev ? { ...prev, checkout: outcome.value.checkout } : prev,
        );
      }
      setCancelModalOpen(false);
      setFeedback({
        tone: 'info',
        text: t('teamwork.equipment.feedback.checkoutCancelled', {
          number: outcome.value.checkout.checkoutNumber,
        }),
      });
      void loadAvailableAssetsForPicker();
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Catalog Asset Create / Edit / Delete (Admin-only)
  const openCreateAssetModal = () => {
    if (!effectiveCanManageCatalog) return;
    setAssetFormMode('create');
    setEditingAssetId(null);
    setEditingAssetOriginalStatus('available');
    setEditAssetExpectedUpdatedAt('');
    setAssetCodeInput('');
    setAssetNameInput('');
    setAssetCategoryInput('power_tool');
    setAssetOwnershipInput('owned');
    setAssetStatusInput('available');
    setAssetRateInput('0');
    setAssetCurrencyInput(projectCurrency);
    setAssetSerialInput('');
    setAssetVendorInput('');
    setAssetNotesInput('');
    setAssetFormError(null);
    setAssetFormStale(false);
    setAssetFormOpen(true);
  };

  const openEditAssetModal = (asset: EquipmentAssetView) => {
    if (!effectiveCanManageCatalog) return;
    setAssetFormMode('edit');
    setEditingAssetId(asset.id);
    setEditingAssetOriginalStatus(asset.status);
    setEditAssetExpectedUpdatedAt(asset.updatedAt);
    setAssetCodeInput(asset.code);
    setAssetNameInput(asset.name);
    setAssetCategoryInput(asset.category);
    setAssetOwnershipInput(asset.ownershipKind);
    setAssetStatusInput(asset.status === 'checked_out' ? 'available' : asset.status);
    setAssetRateInput(asset.dailyRentalRate ?? '0');
    setAssetCurrencyInput(asset.currency);
    setAssetSerialInput(asset.serialNumber);
    setAssetVendorInput(asset.vendorName);
    setAssetNotesInput(asset.notes);
    setAssetFormError(null);
    setAssetFormStale(false);
    setAssetFormOpen(true);
  };

  const submitAssetForm = async () => {
    const validated = validateEquipmentAssetFormInput({
      code: assetCodeInput,
      name: assetNameInput,
      dailyRentalRate: assetRateInput,
      currency: assetCurrencyInput,
    });
    if (!validated.ok) {
      const errMap = {
        nameRequired: t('teamwork.equipment.error.assetNameRequired'),
        codeInvalid: t('teamwork.equipment.error.codeInvalid'),
        rateInvalid: t('teamwork.equipment.error.rateInvalid'),
      };
      setAssetFormError(errMap[validated.reason]);
      return;
    }
    setAssetFormError(null);
    setAssetFormStale(false);

    const lockKey =
      assetFormMode === 'edit' && editingAssetId
        ? `asset:edit:${editingAssetId}`
        : 'asset:create';
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const sig = JSON.stringify({
      mode: assetFormMode,
      id: editingAssetId,
      code: assetCodeInput.trim(),
      name: assetNameInput.trim(),
      category: assetCategoryInput,
      ownership: assetOwnershipInput,
      status: editingAssetOriginalStatus === 'checked_out' ? undefined : assetStatusInput,
      rate: assetRateInput.trim(),
      currency: assetCurrencyInput,
      serial: assetSerialInput.trim(),
      vendor: assetVendorInput.trim(),
      notes: assetNotesInput.trim(),
      expectedUpdatedAt: editAssetExpectedUpdatedAt,
    });
    const slotKey =
      assetFormMode === 'edit' && editingAssetId ? `asset-edit:${editingAssetId}` : 'asset-create';
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, sig, crypto);

    try {
      const outcome =
        assetFormMode === 'edit' && editingAssetId
          ? await updateEquipmentAssetOnServer({
              client,
              crypto,
              assetId: editingAssetId,
              expectedUpdatedAt: editAssetExpectedUpdatedAt,
              code: assetCodeInput.trim() || undefined,
              name: assetNameInput.trim(),
              category: assetCategoryInput,
              ownershipKind: assetOwnershipInput,
              serialNumber: assetSerialInput.trim(),
              vendorName: assetVendorInput.trim(),
              dailyRentalRate: assetRateInput.trim() || '0',
              currency: assetCurrencyInput,
              ...(editingAssetOriginalStatus !== 'checked_out'
                ? { status: assetStatusInput }
                : {}),
              notes: assetNotesInput.trim(),
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            })
          : await createEquipmentAssetOnServer({
              client,
              crypto,
              code: assetCodeInput.trim() || undefined,
              name: assetNameInput.trim(),
              category: assetCategoryInput,
              ownershipKind: assetOwnershipInput,
              serialNumber: assetSerialInput.trim(),
              vendorName: assetVendorInput.trim(),
              dailyRentalRate: assetRateInput.trim() || '0',
              currency: assetCurrencyInput,
              status: assetStatusInput,
              notes: assetNotesInput.trim(),
              idempotencyKey,
              isOffline: isOfflineOrReadOnly,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            });

      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        if (outcome.kind === 'stale') setAssetFormStale(true);
        setAssetFormError(formatOutcomeError(outcome, 'asset'));
        return;
      }

      const savedAsset = outcome.value.asset;
      setAssets((prev) =>
        applyMutatedAssetToList(prev, savedAsset, {
          statusFilter: assetStatusFilter,
          categoryFilter: assetCategoryFilter,
          ownershipFilter: assetOwnershipFilter,
        }),
      );
      if (selectedAssetId === savedAsset.id) {
        setSelectedAssetDetail((prev) => (prev ? { ...prev, asset: savedAsset } : prev));
      }
      setAssetFormOpen(false);
      setFeedback({
        tone: 'info',
        text:
          assetFormMode === 'edit'
            ? t('teamwork.equipment.feedback.assetUpdated', { code: savedAsset.code })
            : t('teamwork.equipment.feedback.assetCreated', { code: savedAsset.code }),
      });
      void loadAvailableAssetsForPicker();
      void loadCheckouts();
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmDeleteAsset = (asset: EquipmentAssetView) => {
    Alert.alert(
      t('teamwork.equipment.catalog.deleteTitle'),
      t('teamwork.equipment.catalog.deleteBody', { name: asset.name }),
      [
        { text: t('teamwork.equipment.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.equipment.catalog.deleteConfirm'),
          style: 'destructive',
          onPress: () => void executeDeleteAsset(asset.id),
        },
      ],
    );
  };

  const executeDeleteAsset = async (assetId: string) => {
    const lockKey = `asset:delete:${assetId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    const slotKey = `asset-delete:${assetId}`;
    const idempotencyKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, assetId, crypto);
    try {
      const outcome = await deleteEquipmentAssetOnServer({
        client,
        crypto,
        assetId,
        idempotencyKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainEquipmentIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome, 'asset') });
        return;
      }
      // Zero post-delete detail refetch: clear selection synchronously first.
      assetDetailFenceRef.current.invalidate();
      setSelectedAssetId(null);
      setSelectedAssetDetail(null);
      setAssets((prev) => removeDeletedAssetFromList(prev, assetId));
      setAvailableAssets((prev) => removeDeletedAssetFromList(prev, assetId));
      setFeedback({ tone: 'info', text: t('teamwork.equipment.feedback.assetDeleted') });
      void loadCheckouts();
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Discard queued offline item
  const confirmDiscardQueueItem = (
    kind: 'checkout' | 'return' | 'photo',
    id: string,
    label: string,
  ) => {
    if (!queueScope) return;
    Alert.alert(
      t('teamwork.equipment.queue.discardTitle'),
      t('teamwork.equipment.queue.discardBody', { name: label }),
      [
        { text: t('teamwork.equipment.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.equipment.queue.discardConfirm'),
          style: 'destructive',
          onPress: () => {
            void (async () => {
              const res =
                kind === 'checkout'
                  ? await equipmentQueue.removeCheckout(queueScope, id)
                  : kind === 'return'
                    ? await equipmentQueue.removeReturn(queueScope, id)
                    : await equipmentQueue.removePhoto(queueScope, id);
              if (canStillApply() && res.ok) {
                setFeedback({
                  tone: 'info',
                  text: t('teamwork.equipment.queue.draftDiscarded'),
                });
              }
            })();
          },
        },
      ],
    );
  };

  // Formatted summary rental spend (cleanly redacted for non-managers)
  const formattedSummaryRental = useMemo(() => {
    if (!summary || !effectiveCanManage) return null;
    const parts: string[] = [];
    for (const row of summary.rentalTotalsByCurrency) {
      const formatted = formatEquipmentMoneyDisplay(row.totalRental, row.currency, locale);
      if (formatted) parts.push(formatted);
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [effectiveCanManage, locale, summary]);

  const totalQueueCount = queuedCheckouts.length + queuedReturns.length + queuedPhotos.length;

  const canLoadMoreCheckouts = canLoadMoreEquipmentCheckouts({
    itemCount: checkouts.length,
    currentLimit: checkoutLimit,
    loadingMore: loadingMoreCheckouts,
    loadingList: loadingCheckouts,
    refreshing,
    isOfflineOrReadOnly,
  });

  const canLoadMoreAssets = canLoadMoreEquipmentAssets({
    itemCount: assets.length,
    currentLimit: assetLimit,
    loadingMore: loadingMoreAssets,
    loadingList: loadingAssets,
    refreshing,
    isOfflineOrReadOnly,
  });

  const handlePullRefresh = () => {
    void loadCheckouts({ isRefresh: true });
    void loadAssets();
    void loadAvailableAssetsForPicker();
    if (selectedCheckoutId) void loadCheckoutDetail(selectedCheckoutId);
    if (selectedAssetId) void loadAssetDetail(selectedAssetId);
  };

  const renderExpenseDisabledReasonText = (): string | null => {
    switch (returnExpenseGate.reason) {
      case 'archived':
        return t('teamwork.equipment.returnForm.expenseDisabledArchived');
      case 'template':
        return t('teamwork.equipment.returnForm.expenseDisabledTemplate');
      case 'currency_mismatch':
        return t('teamwork.equipment.returnForm.expenseDisabledCurrency', {
          checkout: returnCheckoutTarget?.currency ?? '',
          project: projectCurrency,
        });
      case 'zero_total':
        return t('teamwork.equipment.returnForm.expenseDisabledZero');
      default:
        return null;
    }
  };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={handlePullRefresh}
            tintColor={palette.primary}
          />
        }
      >
        {/* Header Bar */}
        <View style={styles.row}>
          <SecondaryButton
            label={t('teamwork.equipment.back')}
            accessibilityLabel={t('teamwork.equipment.back')}
            onPress={onBack}
          />
          <SecondaryButton
            label={t('teamwork.equipment.refresh')}
            disabled={isOfflineOrReadOnly || refreshing}
            onPress={handlePullRefresh}
          />
        </View>

        <View style={{ gap: 4 }}>
          <Title>{t('teamwork.equipment.title')}</Title>
          <Body tone="muted">{projectName}</Body>
        </View>

        {/* RBAC & Lifecycle Banners */}
        {isTemplate ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.equipment.templateBanner')}</Body>
          </Banner>
        ) : null}

        {isArchived ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.equipment.archivedBanner')}</Body>
          </Banner>
        ) : null}

        {isViewer ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.equipment.viewerBanner', { gm: gmName })}</Body>
          </Banner>
        ) : !effectiveCanManage ? (
          <Banner tone="info">
            <Body tone="muted">{t('teamwork.equipment.memberBanner', { gm: gmName })}</Body>
          </Banner>
        ) : null}

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {canCreateCheckout || effectiveCanManage
                ? t('teamwork.equipment.offlineBanner')
                : t('teamwork.equipment.offlineBannerReadOnly')}
            </Body>
            {onRetryConnection ? (
              <SecondaryButton
                label={t('teamwork.equipment.retryConnection')}
                onPress={onRetryConnection}
              />
            ) : null}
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

        {feedback ? (
          <Banner tone={feedback.tone}>
            <Body tone={feedback.tone === 'danger' ? 'danger' : feedback.tone === 'warn' ? 'warning' : 'normal'}>
              {feedback.text}
            </Body>
          </Banner>
        ) : null}

        {/* KPI Summary Strip */}
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <SectionHeading>{t('teamwork.equipment.kpi.heading')}</SectionHeading>
            <View style={styles.actionsRow}>
              <Badge
                label={t('teamwork.equipment.kpi.active', {
                  count: String(summary.activeCheckouts),
                })}
                tone="info"
              />
              <Badge
                label={t('teamwork.equipment.kpi.overdue', {
                  count: String(summary.overdueCheckouts),
                })}
                tone={summary.overdueCheckouts > 0 ? 'danger' : 'success'}
              />
              <Badge
                label={t('teamwork.equipment.kpi.returned', {
                  count: String(summary.returnedCount),
                })}
                tone="success"
              />
              <Badge
                label={t('teamwork.equipment.kpi.lostDamaged', {
                  count: String(summary.lostDamagedCount),
                })}
                tone={summary.lostDamagedCount > 0 ? 'danger' : 'info'}
              />
            </View>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.equipment.kpi.assetsSummary', {
                total: String(summary.totalAssets),
                available: String(summary.availableAssets),
                checkedOut: String(summary.checkedOutAssets),
                maintenance: String(summary.maintenanceAssets),
              })}
            </Text>
            {effectiveCanManage ? (
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {formattedSummaryRental
                  ? t('teamwork.equipment.kpi.rentalSpend', { value: formattedSummaryRental })
                  : t('teamwork.equipment.kpi.rentalSpendZero')}
              </Text>
            ) : (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.equipment.kpi.rentalRedacted')}
              </Text>
            )}
          </View>
        ) : null}

        {/* Offline Field Queue Card */}
        {totalQueueCount > 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.warning },
            ]}
          >
            <View style={styles.row}>
              <SectionHeading>
                {t('teamwork.equipment.queue.heading', { count: String(totalQueueCount) })}
              </SectionHeading>
              <Badge
                label={t('teamwork.equipment.queue.badge', { count: String(totalQueueCount) })}
                tone="warn"
              />
            </View>
            <Body tone="muted">{t('teamwork.equipment.queue.subtitle')}</Body>
            <PrimaryButton
              label={
                syncingQueue
                  ? t('teamwork.equipment.queue.syncing')
                  : t('teamwork.equipment.queue.syncNow', { count: String(totalQueueCount) })
              }
              busy={syncingQueue}
              disabled={syncingQueue || isOfflineOrReadOnly}
              onPress={() => void handleSyncQueue(true)}
            />

            {queuedCheckouts.map((draft) => {
              const expired = isEquipmentQueueIdempotencyExpired(draft);
              const title = t('teamwork.equipment.queue.checkoutItemTitle', {
                asset: draft.assetName || draft.assetCode || draft.assetId,
              });
              return (
                <View
                  key={draft.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                      {title}
                    </Text>
                    <Badge
                      label={t(`teamwork.equipment.queue.status.${draft.syncStatus}`)}
                      tone={draft.syncStatus === 'failed' ? 'danger' : 'warn'}
                    />
                  </View>
                  {draft.attempts > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.equipment.queue.attemptsMeta', {
                        attempts: String(draft.attempts),
                      })}
                    </Text>
                  ) : null}
                  {expired ? (
                    <Body tone="danger">{t('teamwork.equipment.queue.idempotencyExpiredHint')}</Body>
                  ) : draft.outcomeUnknown ? (
                    <Body tone="warning">{t('teamwork.equipment.queue.outcomeUnknownHint')}</Body>
                  ) : null}
                  {draft.lastErrorMessage ? (
                    <Body tone="danger">{draft.lastErrorMessage}</Body>
                  ) : null}
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.equipment.queue.editBtn')}
                      disabled={draft.syncStatus === 'syncing' || draft.outcomeUnknown}
                      onPress={() => openEditQueuedCheckoutModal(draft)}
                    />
                    <SecondaryButton
                      label={t('teamwork.equipment.queue.discardBtn')}
                      disabled={draft.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueueItem('checkout', draft.id, title)}
                    />
                  </View>
                </View>
              );
            })}

            {queuedReturns.map((ret) => {
              const expired = isEquipmentQueueIdempotencyExpired(ret);
              const title = t('teamwork.equipment.queue.returnItemTitle', {
                number: ret.checkoutNumber || ret.checkoutId,
                asset: ret.assetName,
              });
              return (
                <View
                  key={ret.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                      {title}
                    </Text>
                    <Badge
                      label={t(`teamwork.equipment.queue.status.${ret.syncStatus}`)}
                      tone={ret.syncStatus === 'failed' ? 'danger' : 'warn'}
                    />
                  </View>
                  {expired ? (
                    <Body tone="danger">{t('teamwork.equipment.queue.idempotencyExpiredHint')}</Body>
                  ) : ret.outcomeUnknown ? (
                    <Body tone="warning">{t('teamwork.equipment.queue.outcomeUnknownHint')}</Body>
                  ) : null}
                  {ret.lastErrorMessage ? <Body tone="danger">{ret.lastErrorMessage}</Body> : null}
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.equipment.queue.discardBtn')}
                      disabled={ret.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueueItem('return', ret.id, title)}
                    />
                  </View>
                </View>
              );
            })}

            {queuedPhotos.map((photo) => {
              const title = t('teamwork.equipment.queue.photoItemTitle', {
                kind: t(equipmentPhotoKindLabelKey(photo.kind)),
                name: photo.filename,
              });
              return (
                <View
                  key={photo.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                      {title}
                    </Text>
                    <Badge
                      label={t(`teamwork.equipment.queue.status.${photo.syncStatus}`)}
                      tone={photo.syncStatus === 'failed' ? 'danger' : 'warn'}
                    />
                  </View>
                  {photo.lastErrorMessage ? (
                    <Body tone="danger">{photo.lastErrorMessage}</Body>
                  ) : null}
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.equipment.queue.discardBtn')}
                      disabled={photo.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueueItem('photo', photo.id, title)}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Click-Only @Vy Equipment Advisor */}
        <EquipmentAdvisorCard
          client={client}
          projectId={projectId}
          scopeKey={scopeKey}
          selectedCheckoutId={selectedCheckoutId}
          selectedAssetId={selectedAssetId}
          canUse={canUseAdvisor}
          canManage={effectiveCanManage}
          isArchived={isArchived}
          isTemplate={isTemplate}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          locale={locale}
          gmName={gmName}
          crypto={crypto}
          idempotencyStore={idempotencyStore}
          sharePort={sharePort}
          isScopeStillActive={canStillApply}
          onNeedsMfa={() => setNeedsMfa(true)}
          onKernelError={(err) => onKernelErrorRef.current?.(err)}
          onReload={() => {
            void loadCheckouts();
            void loadAssets();
          }}
        />

        {/* Tab Selector */}
        <View style={styles.actionsRow}>
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.equipment.tab.checkouts', { count: String(checkouts.length) })}
            selected={activeTab === 'checkouts'}
            onPress={() => setActiveTab('checkouts')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={t('teamwork.equipment.tab.catalog', { count: String(assets.length) })}
            selected={activeTab === 'catalog'}
            onPress={() => setActiveTab('catalog')}
          />
        </View>

        {/* TAB 1: CHECK-OUTS */}
        {activeTab === 'checkouts' ? (
          selectedCheckoutId ? (
            /* Check-Out Detail View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SecondaryButton
                  label={t('teamwork.equipment.checkouts.backToList')}
                  onPress={() => {
                    setSelectedCheckoutId(null);
                    setSelectedCheckoutDetail(null);
                  }}
                />
                <SecondaryButton
                  label={t('teamwork.equipment.refresh')}
                  disabled={isOfflineOrReadOnly || loadingCheckoutDetail}
                  onPress={() => void loadCheckoutDetail(selectedCheckoutId)}
                />
              </View>

              {loadingCheckoutDetail && !selectedCheckoutDetail ? (
                <View style={styles.row}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('teamwork.equipment.loadingDetail')}</Body>
                </View>
              ) : null}

              {checkoutDetailError ? (
                <Banner tone="danger">
                  <Body tone="danger">{checkoutDetailError}</Body>
                </Banner>
              ) : null}

              {selectedCheckoutDetail ? (() => {
                const c = selectedCheckoutDetail.checkout;
                const canEditThis = canEditEquipmentCheckout(c, gateOpts);
                const canReturnThis = canReturnEquipmentCheckout(c, gateOpts);
                const canCancelThis = canCancelEquipmentCheckout(c, gateOpts);
                const canUploadHere = canUploadEquipmentPhoto(
                  c,
                  selectedCheckoutDetail.photos.length,
                  gateOpts,
                );
                const canDeletePhotoHere = canDeleteEquipmentPhoto(c, {
                  ...gateOpts,
                  canManageCatalog: effectiveCanManageCatalog,
                });
                const formattedRate = formatEquipmentMoneyDisplay(
                  c.dailyRentalRate,
                  c.currency,
                  locale,
                );
                const formattedTotal = formatEquipmentMoneyDisplay(
                  c.rentalTotal,
                  c.currency,
                  locale,
                );

                return (
                  <View style={{ gap: 12 }}>
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <SectionHeading>{t('teamwork.equipment.checkouts.detailHeading')}</SectionHeading>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${c.checkoutNumber}] ${c.assetCode} · ${c.assetName}`}
                      </Text>

                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(equipmentCheckoutStatusLabelKey(c.status))}
                          tone={equipmentCheckoutStatusTone(c.status, c.overdue)}
                        />
                        {c.overdue ? (
                          <Badge
                            label={t('teamwork.equipment.checkouts.overdueBadge')}
                            tone="danger"
                          />
                        ) : null}
                        {c.expenseId ? (
                          <Badge
                            label={t('teamwork.equipment.checkouts.expenseRecordedBadge')}
                            tone="success"
                          />
                        ) : null}
                        <Badge
                          label={t(equipmentCategoryLabelKey(c.assetCategory))}
                          tone="info"
                        />
                        <Badge
                          label={t(equipmentOwnershipLabelKey(c.assetOwnershipKind))}
                          tone="info"
                        />
                      </View>

                      {c.custodianName || c.custodianMemberName ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.equipment.checkouts.custodianMeta', {
                            name: c.custodianName || c.custodianMemberName || '',
                          })}
                        </Text>
                      ) : null}
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('teamwork.equipment.checkouts.checkedOutMeta', {
                          time: formatDateTimeShort(c.checkedOutAt, locale),
                        })}
                      </Text>
                      {c.expectedReturnDate ? (
                        <Text
                          style={[
                            styles.meta,
                            { color: c.overdue ? palette.danger : palette.muted },
                          ]}
                        >
                          {t('teamwork.equipment.checkouts.expectedReturnMeta', {
                            date: formatDateShort(c.expectedReturnDate, locale),
                          })}
                        </Text>
                      ) : null}
                      {c.returnedAt ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.checkouts.returnedAtMeta', {
                            time: formatDateTimeShort(c.returnedAt, locale),
                          })}
                        </Text>
                      ) : null}

                      <View style={styles.actionsRow}>
                        <Badge
                          label={t('teamwork.equipment.checkouts.checkoutConditionLabel', {
                            value: t(equipmentConditionLabelKey(c.checkoutCondition)),
                          })}
                          tone={equipmentConditionTone(c.checkoutCondition)}
                        />
                        {c.returnCondition ? (
                          <Badge
                            label={t('teamwork.equipment.checkouts.returnConditionLabel', {
                              value: t(equipmentConditionLabelKey(c.returnCondition)),
                            })}
                            tone={equipmentConditionTone(c.returnCondition)}
                          />
                        ) : null}
                      </View>

                      {formattedRate ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.equipment.checkouts.rateMeta', { rate: formattedRate })}
                        </Text>
                      ) : null}
                      {formattedTotal ? (
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.equipment.checkouts.rentalMeta', {
                            days: String(c.rentalDays),
                            total: formattedTotal,
                          })}
                        </Text>
                      ) : c.rentalDays > 0 ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.checkouts.rentalDaysOnly', {
                            days: String(c.rentalDays),
                          })}
                        </Text>
                      ) : null}

                      {c.checkoutNote ? (
                        <View style={{ gap: 2 }}>
                          <Text style={fieldLabelStyle}>
                            {t('teamwork.equipment.checkouts.checkoutNoteLabel')}
                          </Text>
                          <Body>{c.checkoutNote}</Body>
                        </View>
                      ) : null}

                      {c.returnNote ? (
                        <View style={{ gap: 2 }}>
                          <Text style={fieldLabelStyle}>
                            {t('teamwork.equipment.checkouts.returnNoteLabel')}
                          </Text>
                          <Body>{c.returnNote}</Body>
                        </View>
                      ) : null}

                      {canEditThis || canReturnThis || canCancelThis ? (
                        <View style={styles.actionsRow}>
                          {canReturnThis ? (
                            <PrimaryButton
                              label={t('teamwork.equipment.action.returnCheckout')}
                              onPress={() => openReturnModal(c)}
                            />
                          ) : null}
                          {canEditThis ? (
                            <SecondaryButton
                              label={t('teamwork.equipment.action.editCheckout')}
                              disabled={isOfflineOrReadOnly}
                              onPress={() => openEditCheckoutModal(c)}
                            />
                          ) : null}
                          {canCancelThis ? (
                            <DangerButton
                              label={t('teamwork.equipment.action.cancelCheckout')}
                              disabled={isOfflineOrReadOnly}
                              onPress={() => openCancelModal(c)}
                            />
                          ) : null}
                        </View>
                      ) : null}
                    </View>

                    {/* Condition Photos Card */}
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <SectionHeading>
                        {t('teamwork.equipment.photos.heading', {
                          count: String(selectedCheckoutDetail.photos.length),
                          max: String(EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
                        })}
                      </SectionHeading>

                      <View style={styles.actionsRow}>
                        <ChoiceChip
                          label={t('teamwork.equipment.filter.all')}
                          selected={photoKindFilter === 'all'}
                          onPress={() => setPhotoKindFilter('all')}
                        />
                        {EQUIPMENT_PHOTO_KINDS.map((kind) => (
                          <ChoiceChip
                            key={kind}
                            label={t(equipmentPhotoKindLabelKey(kind))}
                            selected={photoKindFilter === kind}
                            onPress={() => setPhotoKindFilter(kind)}
                          />
                        ))}
                      </View>

                      {canUploadHere ? (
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
                            {t('teamwork.equipment.photos.kindLabel')}
                          </Text>
                          <View style={styles.actionsRow}>
                            {EQUIPMENT_PHOTO_KINDS.map((kind) => (
                              <ChoiceChip
                                key={kind}
                                label={t(equipmentPhotoKindLabelKey(kind))}
                                selected={uploadPhotoKind === kind}
                                disabled={processingPhoto}
                                onPress={() => setUploadPhotoKind(kind)}
                              />
                            ))}
                          </View>
                          <Text style={fieldLabelStyle}>
                            {t('teamwork.equipment.photos.captionLabel')}
                          </Text>
                          <TextInput
                            accessibilityLabel={t('teamwork.equipment.photos.captionLabel')}
                            style={[
                              styles.input,
                              {
                                color: palette.text,
                                borderColor: palette.border,
                                backgroundColor: palette.surface,
                                minHeight: 48,
                              },
                            ]}
                            value={uploadPhotoCaption}
                            onChangeText={setUploadPhotoCaption}
                            placeholder={t('teamwork.equipment.photos.captionPlaceholder')}
                            placeholderTextColor={palette.muted}
                            maxLength={EQUIPMENT_PHOTO_CAPTION_MAX}
                            editable={!processingPhoto}
                          />
                          <View style={styles.actionsRow}>
                            <PrimaryButton
                              label={
                                processingPhoto
                                  ? t('teamwork.equipment.photos.uploading')
                                  : t('teamwork.equipment.photos.cameraBtn')
                              }
                              busy={processingPhoto}
                              disabled={processingPhoto}
                              onPress={() => void handleAddCheckoutPhoto('camera')}
                            />
                            <SecondaryButton
                              label={t('teamwork.equipment.photos.libraryBtn')}
                              disabled={processingPhoto}
                              onPress={() => void handleAddCheckoutPhoto('library')}
                            />
                          </View>
                        </View>
                      ) : null}

                      {visiblePhotos.length === 0 ? (
                        <Body tone="muted">{t('teamwork.equipment.photos.empty')}</Body>
                      ) : (
                        visiblePhotos.map((photo) => {
                          const preview = photoPreviews[photo.id];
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
                                  label={t(equipmentPhotoKindLabelKey(photo.kind))}
                                  tone={equipmentPhotoKindTone(photo.kind)}
                                />
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {`${formatBytesShort(photo.byteSize)} · ${formatDateTimeShort(photo.createdAt, locale)}`}
                                </Text>
                              </View>
                              {photo.caption ? <Body>{photo.caption}</Body> : null}

                              {preview?.status === 'loaded' && preview.dataUri ? (
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t(
                                    'teamwork.equipment.photos.openFullscreenA11y',
                                    { name: photo.filename || photo.id },
                                  )}
                                  onPress={() => setFullscreenPhoto(photo)}
                                  style={{ minHeight: 48 }}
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
                                <View style={styles.actionsRow}>
                                  <Body tone="danger">
                                    {t('teamwork.equipment.photos.previewFailed')}
                                  </Body>
                                  <SecondaryButton
                                    label={t('teamwork.equipment.photos.retryPreview')}
                                    disabled={isOfflineOrReadOnly}
                                    onPress={() => {
                                      setPhotoPreviews((prev) => {
                                        const next = { ...prev };
                                        delete next[photo.id];
                                        return next;
                                      });
                                      setPreviewRetryNonce((n) => n + 1);
                                      void loadPhotoPreview(photo);
                                    }}
                                  />
                                </View>
                              ) : preview?.status === 'loading' ? (
                                <View style={styles.row}>
                                  <ActivityIndicator color={palette.primary} />
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {t('teamwork.equipment.photos.loadingPreview')}
                                  </Text>
                                </View>
                              ) : (
                                <SecondaryButton
                                  label={t('teamwork.equipment.photos.loadPreviewBtn')}
                                  disabled={isOfflineOrReadOnly}
                                  onPress={() => void loadPhotoPreview(photo)}
                                />
                              )}

                              {canDeletePhotoHere ? (
                                <SecondaryButton
                                  label={t('teamwork.equipment.photos.deleteBtn')}
                                  busy={busyKeys.has(`photo:delete:${photo.id}`)}
                                  disabled={
                                    isOfflineOrReadOnly || busyKeys.has(`photo:delete:${photo.id}`)
                                  }
                                  onPress={() => confirmDeletePhoto(photo)}
                                />
                              ) : null}
                            </View>
                          );
                        })
                      )}
                    </View>
                  </View>
                );
              })() : null}
            </View>
          ) : (
            /* Check-Outs List View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SectionHeading>
                  {t('teamwork.equipment.checkouts.heading', {
                    count: String(checkouts.length),
                  })}
                </SectionHeading>
                {canCreateCheckout ? (
                  <PrimaryButton
                    label={t('teamwork.equipment.action.newCheckout')}
                    onPress={() => openCreateCheckoutModal()}
                  />
                ) : null}
              </View>

              {/* Status & Overdue Filters */}
              <View style={styles.actionsRow}>
                {EQUIPMENT_CHECKOUT_STATUS_FILTERS.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={
                      st === 'all'
                        ? t('teamwork.equipment.filter.all')
                        : t(equipmentCheckoutStatusLabelKey(st))
                    }
                    selected={checkoutStatusFilter === st}
                    onPress={() => setCheckoutStatusFilter(st)}
                  />
                ))}
                <ChoiceChip
                  label={t('teamwork.equipment.filter.overdueOnly')}
                  selected={overdueOnly}
                  onPress={() => setOverdueOnly((v) => !v)}
                />
              </View>

              {/* Search Input */}
              <View style={styles.row}>
                <TextInput
                  style={[
                    styles.input,
                    {
                      flex: 1,
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={checkoutSearchInput}
                  onChangeText={setCheckoutSearchInput}
                  placeholder={t('teamwork.equipment.searchCheckoutsPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('teamwork.equipment.searchCheckoutsA11y')}
                  maxLength={EQUIPMENT_SEARCH_MAX}
                />
                {checkoutSearchInput ? (
                  <SecondaryButton
                    label={t('teamwork.equipment.searchClear')}
                    onPress={() => setCheckoutSearchInput('')}
                  />
                ) : null}
              </View>

              {checkoutsError ? (
                <Banner tone="danger">
                  <Body tone="danger">{checkoutsError}</Body>
                </Banner>
              ) : null}

              {loadingCheckouts && checkouts.length === 0 ? (
                <View style={styles.row}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('teamwork.equipment.loading')}</Body>
                </View>
              ) : checkouts.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <SectionHeading>
                    {checkoutStatusFilter !== 'all' || overdueOnly || debouncedCheckoutSearch
                      ? t('teamwork.equipment.checkouts.emptyFilter')
                      : t('teamwork.equipment.checkouts.emptyTitle')}
                  </SectionHeading>
                  {checkoutStatusFilter === 'all' && !overdueOnly && !debouncedCheckoutSearch ? (
                    <Body tone="muted">{t('teamwork.equipment.checkouts.emptyBody')}</Body>
                  ) : null}
                </View>
              ) : (
                checkouts.map((c) => {
                  const formattedTotal = formatEquipmentMoneyDisplay(
                    c.rentalTotal,
                    c.currency,
                    locale,
                  );
                  const formattedRate = formatEquipmentMoneyDisplay(
                    c.dailyRentalRate,
                    c.currency,
                    locale,
                  );
                  return (
                    <Pressable
                      key={c.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('teamwork.equipment.checkouts.selectA11y', {
                        number: c.checkoutNumber,
                        name: c.assetName,
                      })}
                      onPress={() => setSelectedCheckoutId(c.id)}
                      style={[
                        styles.card,
                        {
                          backgroundColor: palette.surface,
                          borderColor: c.overdue ? palette.danger : palette.border,
                          minHeight: 48,
                        },
                      ]}
                    >
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${c.checkoutNumber}] ${c.assetCode} · ${c.assetName}`}
                      </Text>
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(equipmentCheckoutStatusLabelKey(c.status))}
                          tone={equipmentCheckoutStatusTone(c.status, c.overdue)}
                        />
                        {c.overdue ? (
                          <Badge
                            label={t('teamwork.equipment.checkouts.overdueBadge')}
                            tone="danger"
                          />
                        ) : null}
                        {c.expenseId ? (
                          <Badge
                            label={t('teamwork.equipment.checkouts.expenseRecordedBadge')}
                            tone="success"
                          />
                        ) : null}
                        <Badge
                          label={t('teamwork.equipment.checkouts.photosMeta', {
                            count: String(c.photoCount),
                          })}
                          tone="info"
                        />
                      </View>
                      {c.custodianName || c.custodianMemberName ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.equipment.checkouts.custodianMeta', {
                            name: c.custodianName || c.custodianMemberName || '',
                          })}
                        </Text>
                      ) : null}
                      {c.expectedReturnDate ? (
                        <Text
                          style={[
                            styles.meta,
                            { color: c.overdue ? palette.danger : palette.muted },
                          ]}
                        >
                          {t('teamwork.equipment.checkouts.expectedReturnMeta', {
                            date: formatDateShort(c.expectedReturnDate, locale),
                          })}
                        </Text>
                      ) : null}
                      {formattedTotal ? (
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.equipment.checkouts.rentalMeta', {
                            days: String(c.rentalDays),
                            total: formattedTotal,
                          })}
                        </Text>
                      ) : formattedRate ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.checkouts.rateMeta', { rate: formattedRate })}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              )}

              {canLoadMoreCheckouts ? (
                <SecondaryButton
                  label={
                    loadingMoreCheckouts
                      ? t('teamwork.equipment.loadingMore')
                      : t('teamwork.equipment.loadMoreCheckouts')
                  }
                  busy={loadingMoreCheckouts}
                  disabled={loadingMoreCheckouts}
                  onPress={() => {
                    const nextLimit = Math.min(
                      EQUIPMENT_CHECKOUT_LIST_LIMIT_MAX,
                      checkoutLimit + EQUIPMENT_CHECKOUT_LIST_STEP,
                    );
                    setCheckoutLimit(nextLimit);
                    void loadCheckouts({ isLoadMore: true, limitOverride: nextLimit });
                  }}
                />
              ) : null}
            </View>
          )
        ) : (
          /* TAB 2: ORGANIZATION CATALOG */
          selectedAssetId ? (
            /* Asset Detail View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SecondaryButton
                  label={t('teamwork.equipment.catalog.backToList')}
                  onPress={() => {
                    setSelectedAssetId(null);
                    setSelectedAssetDetail(null);
                  }}
                />
                <SecondaryButton
                  label={t('teamwork.equipment.refresh')}
                  disabled={isOfflineOrReadOnly || loadingAssetDetail}
                  onPress={() => void loadAssetDetail(selectedAssetId)}
                />
              </View>

              {loadingAssetDetail && !selectedAssetDetail ? (
                <View style={styles.row}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('teamwork.equipment.loadingDetail')}</Body>
                </View>
              ) : null}

              {assetDetailError ? (
                <Banner tone="danger">
                  <Body tone="danger">{assetDetailError}</Body>
                </Banner>
              ) : null}

              {selectedAssetDetail ? (() => {
                const a = selectedAssetDetail.asset;
                const formattedRate = formatEquipmentMoneyDisplay(
                  a.dailyRentalRate,
                  a.currency,
                  locale,
                );
                const canDeleteThisAsset = canDeleteEquipmentAsset(a, {
                  canManageCatalog: effectiveCanManageCatalog,
                  hasCheckoutHistory: selectedAssetDetail.recentCheckouts.length > 0,
                });

                return (
                  <View style={{ gap: 12 }}>
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <SectionHeading>{t('teamwork.equipment.catalog.detailHeading')}</SectionHeading>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${a.code}] ${a.name}`}
                      </Text>

                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(equipmentAssetStatusLabelKey(a.status))}
                          tone={equipmentAssetStatusTone(a.status)}
                        />
                        <Badge
                          label={t(equipmentCategoryLabelKey(a.category))}
                          tone="info"
                        />
                        <Badge
                          label={t(equipmentOwnershipLabelKey(a.ownershipKind))}
                          tone="info"
                        />
                      </View>

                      {a.serialNumber ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.catalog.serialMeta', { serial: a.serialNumber })}
                        </Text>
                      ) : null}
                      {a.vendorName ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.catalog.vendorMeta', { vendor: a.vendorName })}
                        </Text>
                      ) : null}
                      {formattedRate ? (
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.equipment.checkouts.rateMeta', { rate: formattedRate })}
                        </Text>
                      ) : null}
                      {a.activeCheckout ? (
                        <Banner tone={a.activeCheckout.overdue ? 'danger' : 'info'}>
                          <Body tone={a.activeCheckout.overdue ? 'danger' : 'normal'}>
                            {t('teamwork.equipment.catalog.activeCheckoutMeta', {
                              project: a.activeCheckout.projectName ?? a.activeCheckout.projectId,
                              number: a.activeCheckout.checkoutNumber,
                            })}
                          </Body>
                        </Banner>
                      ) : null}
                      {a.notes ? (
                        <View style={{ gap: 2 }}>
                          <Text style={fieldLabelStyle}>
                            {t('teamwork.equipment.catalog.notesLabel')}
                          </Text>
                          <Body>{a.notes}</Body>
                        </View>
                      ) : null}

                      <View style={styles.actionsRow}>
                        {a.status === 'available' && canCreateCheckout ? (
                          <PrimaryButton
                            label={t('teamwork.equipment.action.checkoutAsset')}
                            onPress={() => openCreateCheckoutModal(a)}
                          />
                        ) : null}
                        {effectiveCanManageCatalog ? (
                          <SecondaryButton
                            label={t('teamwork.equipment.action.editAsset')}
                            disabled={isOfflineOrReadOnly}
                            onPress={() => openEditAssetModal(a)}
                          />
                        ) : null}
                        {effectiveCanManageCatalog && canDeleteThisAsset ? (
                          <DangerButton
                            label={t('teamwork.equipment.action.deleteAsset')}
                            busy={busyKeys.has(`asset:delete:${a.id}`)}
                            disabled={
                              isOfflineOrReadOnly || busyKeys.has(`asset:delete:${a.id}`)
                            }
                            onPress={() => confirmDeleteAsset(a)}
                          />
                        ) : null}
                      </View>
                      {effectiveCanManageCatalog && !canDeleteThisAsset ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.equipment.catalog.deleteLockedHint')}
                        </Text>
                      ) : null}
                    </View>

                    {/* Recent Checkouts History */}
                    <View
                      style={[
                        styles.card,
                        { backgroundColor: palette.surface, borderColor: palette.border },
                      ]}
                    >
                      <SectionHeading>
                        {t('teamwork.equipment.catalog.recentCheckoutsHeading', {
                          count: String(selectedAssetDetail.recentCheckouts.length),
                        })}
                      </SectionHeading>
                      {selectedAssetDetail.recentCheckouts.length === 0 ? (
                        <Body tone="muted">
                          {t('teamwork.equipment.catalog.recentCheckoutsEmpty')}
                        </Body>
                      ) : (
                        selectedAssetDetail.recentCheckouts.map((rc) => (
                          <View
                            key={rc.id}
                            style={[
                              styles.card,
                              {
                                backgroundColor: palette.background,
                                borderColor: palette.border,
                                padding: 12,
                              },
                            ]}
                          >
                            <View style={styles.row}>
                              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                                {`[${rc.checkoutNumber}] ${rc.projectName ?? rc.projectId}`}
                              </Text>
                              <Badge
                                label={t(equipmentCheckoutStatusLabelKey(rc.status))}
                                tone={equipmentCheckoutStatusTone(rc.status, rc.overdue)}
                              />
                            </View>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.equipment.checkouts.checkedOutMeta', {
                                time: formatDateTimeShort(rc.checkedOutAt, locale),
                              })}
                            </Text>
                          </View>
                        ))
                      )}
                    </View>
                  </View>
                );
              })() : null}
            </View>
          ) : (
            /* Catalog List View */
            <View style={{ gap: 12 }}>
              <View style={styles.row}>
                <SectionHeading>
                  {t('teamwork.equipment.catalog.heading', { count: String(assets.length) })}
                </SectionHeading>
                {effectiveCanManageCatalog ? (
                  <PrimaryButton
                    label={t('teamwork.equipment.action.newAsset')}
                    disabled={isOfflineOrReadOnly}
                    onPress={openCreateAssetModal}
                  />
                ) : null}
              </View>

              {!effectiveCanManageCatalog ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.equipment.catalog.adminOnlyHint')}
                </Text>
              ) : null}

              {/* Catalog Filters */}
              <View style={styles.actionsRow}>
                {EQUIPMENT_ASSET_STATUS_FILTERS.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={
                      st === 'all'
                        ? t('teamwork.equipment.filter.all')
                        : t(equipmentAssetStatusLabelKey(st))
                    }
                    selected={assetStatusFilter === st}
                    onPress={() => setAssetStatusFilter(st)}
                  />
                ))}
              </View>

              <View style={styles.actionsRow}>
                {EQUIPMENT_ASSET_OWNERSHIP_FILTERS.map((own) => (
                  <ChoiceChip
                    key={own}
                    label={
                      own === 'all'
                        ? t('teamwork.equipment.filter.all')
                        : t(equipmentOwnershipLabelKey(own))
                    }
                    selected={assetOwnershipFilter === own}
                    onPress={() => setAssetOwnershipFilter(own)}
                  />
                ))}
              </View>

              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_ASSET_CATEGORY_FILTERS.map((cat) => (
                    <ChoiceChip
                      key={cat}
                      label={
                        cat === 'all'
                          ? t('teamwork.equipment.filter.all')
                          : t(equipmentCategoryLabelKey(cat))
                      }
                      selected={assetCategoryFilter === cat}
                      onPress={() => setAssetCategoryFilter(cat)}
                    />
                  ))}
                </View>
              </ScrollView>

              {/* Search Assets */}
              <View style={styles.row}>
                <TextInput
                  style={[
                    styles.input,
                    {
                      flex: 1,
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetSearchInput}
                  onChangeText={setAssetSearchInput}
                  placeholder={t('teamwork.equipment.searchAssetsPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('teamwork.equipment.searchAssetsA11y')}
                  maxLength={EQUIPMENT_SEARCH_MAX}
                />
                {assetSearchInput ? (
                  <SecondaryButton
                    label={t('teamwork.equipment.searchClear')}
                    onPress={() => setAssetSearchInput('')}
                  />
                ) : null}
              </View>

              {assetsError ? (
                <Banner tone="danger">
                  <Body tone="danger">{assetsError}</Body>
                </Banner>
              ) : null}

              {loadingAssets && assets.length === 0 ? (
                <View style={styles.row}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('teamwork.equipment.loading')}</Body>
                </View>
              ) : assets.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <SectionHeading>
                    {assetStatusFilter !== 'all' ||
                    assetCategoryFilter !== 'all' ||
                    assetOwnershipFilter !== 'all' ||
                    debouncedAssetSearch
                      ? t('teamwork.equipment.catalog.emptyFilter')
                      : t('teamwork.equipment.catalog.emptyTitle')}
                  </SectionHeading>
                  {assetStatusFilter === 'all' &&
                  assetCategoryFilter === 'all' &&
                  assetOwnershipFilter === 'all' &&
                  !debouncedAssetSearch ? (
                    <Body tone="muted">{t('teamwork.equipment.catalog.emptyBody')}</Body>
                  ) : null}
                </View>
              ) : (
                assets.map((a) => {
                  const formattedRate = formatEquipmentMoneyDisplay(
                    a.dailyRentalRate,
                    a.currency,
                    locale,
                  );
                  return (
                    <Pressable
                      key={a.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('teamwork.equipment.catalog.selectA11y', {
                        code: a.code,
                        name: a.name,
                      })}
                      onPress={() => setSelectedAssetId(a.id)}
                      style={[
                        styles.card,
                        {
                          backgroundColor: palette.surface,
                          borderColor: palette.border,
                          minHeight: 48,
                        },
                      ]}
                    >
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {`[${a.code}] ${a.name}`}
                      </Text>
                      <View style={styles.actionsRow}>
                        <Badge
                          label={t(equipmentAssetStatusLabelKey(a.status))}
                          tone={equipmentAssetStatusTone(a.status)}
                        />
                        <Badge label={t(equipmentCategoryLabelKey(a.category))} tone="info" />
                        <Badge
                          label={t(equipmentOwnershipLabelKey(a.ownershipKind))}
                          tone="info"
                        />
                      </View>
                      {a.activeCheckout ? (
                        <Text
                          style={[
                            styles.meta,
                            { color: a.activeCheckout.overdue ? palette.danger : palette.muted },
                          ]}
                        >
                          {t('teamwork.equipment.catalog.activeCheckoutMeta', {
                            project: a.activeCheckout.projectName ?? a.activeCheckout.projectId,
                            number: a.activeCheckout.checkoutNumber,
                          })}
                        </Text>
                      ) : null}
                      {formattedRate ? (
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.equipment.checkouts.rateMeta', { rate: formattedRate })}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })
              )}

              {canLoadMoreAssets ? (
                <SecondaryButton
                  label={
                    loadingMoreAssets
                      ? t('teamwork.equipment.loadingMore')
                      : t('teamwork.equipment.loadMoreAssets')
                  }
                  busy={loadingMoreAssets}
                  disabled={loadingMoreAssets}
                  onPress={() => {
                    const nextLimit = Math.min(
                      EQUIPMENT_ASSET_LIST_LIMIT_MAX,
                      assetLimit + EQUIPMENT_ASSET_LIST_STEP,
                    );
                    setAssetLimit(nextLimit);
                    void loadAssets({ isLoadMore: true, limitOverride: nextLimit });
                  }}
                />
              ) : null}
            </View>
          )
        )}
      </ScrollView>

      {/* MODAL 1: CREATE / EDIT / EDIT-QUEUED CHECK-OUT */}
      <Modal
        visible={checkoutFormOpen}
        animationType="slide"
        onRequestClose={closeCheckoutFormModal}
      >
        <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <View style={styles.row}>
                <SectionHeading>
                  {checkoutFormMode === 'edit'
                    ? t('teamwork.equipment.checkoutForm.editTitle')
                    : checkoutFormMode === 'edit-queued'
                      ? t('teamwork.equipment.checkoutForm.editQueuedTitle')
                      : t('teamwork.equipment.checkoutForm.createTitle')}
                </SectionHeading>
                <SecondaryButton
                  label={t('teamwork.equipment.action.cancel')}
                  onPress={closeCheckoutFormModal}
                />
              </View>

              {checkoutFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{checkoutFormError}</Body>
                  {checkoutFormStale && editingCheckoutId ? (
                    <SecondaryButton
                      label={t('teamwork.equipment.action.reloadLatest')}
                      onPress={() => {
                        closeCheckoutFormModal();
                        void loadCheckoutDetail(editingCheckoutId);
                      }}
                    />
                  ) : null}
                </Banner>
              ) : null}

              {checkoutFormMode === 'create' ? (
                <View style={{ gap: 6 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.equipment.checkoutForm.assetLabel')}
                  </Text>
                  {availableAssets.length === 0 ? (
                    <Body tone="muted">
                      {t('teamwork.equipment.checkoutForm.noAvailableAssets')}
                    </Body>
                  ) : (
                    <View style={styles.actionsRow}>
                      {availableAssets.map((a) => (
                        <ChoiceChip
                          key={a.id}
                          label={`[${a.code}] ${a.name}`}
                          selected={formAssetId === a.id}
                          onPress={() => handleSelectAssetForCheckout(a)}
                        />
                      ))}
                    </View>
                  )}
                </View>
              ) : null}

              {checkoutFormMode !== 'edit' ? (
                <View style={{ gap: 4 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.equipment.checkoutForm.numberLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('teamwork.equipment.checkoutForm.numberLabel')}
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        minHeight: 48,
                      },
                    ]}
                    value={formCheckoutNumber}
                    onChangeText={setFormCheckoutNumber}
                    placeholder={t('teamwork.equipment.checkoutForm.numberPlaceholder')}
                    placeholderTextColor={palette.muted}
                    maxLength={EQUIPMENT_CHECKOUT_NUMBER_MAX}
                  />
                </View>
              ) : null}

              {members.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.equipment.checkoutForm.memberLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.equipment.checkoutForm.noMember')}
                      selected={formCustodianMemberId === null}
                      onPress={() => setFormCustodianMemberId(null)}
                    />
                    {members.map((m) => (
                      <ChoiceChip
                        key={m.userId}
                        label={m.displayName}
                        selected={formCustodianMemberId === m.userId}
                        onPress={() => {
                          setFormCustodianMemberId(m.userId);
                          if (!formCustodianName.trim()) setFormCustodianName(m.displayName);
                        }}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.custodianLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.checkoutForm.custodianLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={formCustodianName}
                  onChangeText={setFormCustodianName}
                  placeholder={t('teamwork.equipment.checkoutForm.custodianPlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.expectedReturnLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.checkoutForm.expectedReturnLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={formExpectedReturnDate}
                  onChangeText={setFormExpectedReturnDate}
                  placeholder="2026-12-31"
                  placeholderTextColor={palette.muted}
                  maxLength={10}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.conditionLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_CONDITIONS.map((cond) => (
                    <ChoiceChip
                      key={cond}
                      label={t(equipmentConditionLabelKey(cond))}
                      selected={formCheckoutCondition === cond}
                      onPress={() => setFormCheckoutCondition(cond)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.rateLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.checkoutForm.rateLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={formDailyRentalRate}
                  onChangeText={setFormDailyRentalRate}
                  keyboardType="decimal-pad"
                  placeholder="0"
                  placeholderTextColor={palette.muted}
                  maxLength={20}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.currencyLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_CURRENCIES.map((cur) => (
                    <ChoiceChip
                      key={cur}
                      label={cur}
                      selected={formCurrency === cur}
                      onPress={() => setFormCurrency(cur)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.noteLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.checkoutForm.noteLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 72,
                    },
                  ]}
                  value={formCheckoutNote}
                  onChangeText={setFormCheckoutNote}
                  placeholder={t('teamwork.equipment.checkoutForm.notePlaceholder')}
                  placeholderTextColor={palette.muted}
                  multiline
                  maxLength={EQUIPMENT_CHECKOUT_NOTE_MAX}
                />
              </View>

              {checkoutFormMode === 'create' ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.border },
                  ]}
                >
                  <Text style={fieldLabelStyle}>
                    {t('teamwork.equipment.checkoutForm.draftPhotosHeading', {
                      count: String(draftPhotos.length),
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.equipment.checkoutForm.draftPhotosHint')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {EQUIPMENT_PHOTO_KINDS.map((kind) => (
                      <ChoiceChip
                        key={kind}
                        label={t(equipmentPhotoKindLabelKey(kind))}
                        selected={draftPhotoKind === kind}
                        onPress={() => setDraftPhotoKind(kind)}
                      />
                    ))}
                  </View>
                  <TextInput
                    accessibilityLabel={t('teamwork.equipment.photos.captionLabel')}
                    style={[
                      styles.input,
                      {
                        color: palette.text,
                        borderColor: palette.border,
                        backgroundColor: palette.background,
                        minHeight: 48,
                      },
                    ]}
                    value={draftPhotoCaption}
                    onChangeText={setDraftPhotoCaption}
                    placeholder={t('teamwork.equipment.photos.captionPlaceholder')}
                    placeholderTextColor={palette.muted}
                    maxLength={EQUIPMENT_PHOTO_CAPTION_MAX}
                  />
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.equipment.photos.cameraBtn')}
                      onPress={() => void handleAddModalDraftPhoto('checkout', 'camera')}
                    />
                    <SecondaryButton
                      label={t('teamwork.equipment.photos.libraryBtn')}
                      onPress={() => void handleAddModalDraftPhoto('checkout', 'library')}
                    />
                  </View>
                  {draftPhotos.map((p) => (
                    <View key={p.localId} style={styles.row}>
                      <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
                        {`[${t(equipmentPhotoKindLabelKey(p.kind))}] ${p.asset.filename}`}
                      </Text>
                      <SecondaryButton
                        label={t('teamwork.equipment.checkoutForm.removeDraftPhoto')}
                        onPress={() =>
                          setDraftPhotos((prev) => prev.filter((x) => x.localId !== p.localId))
                        }
                      />
                    </View>
                  ))}
                </View>
              ) : null}

              <View style={styles.actionsRow}>
                {checkoutFormMode === 'create' ? (
                  <>
                    {!isOfflineOrReadOnly ? (
                      <PrimaryButton
                        label={t('teamwork.equipment.action.createOnline')}
                        busy={busyKeys.has('checkout:create')}
                        disabled={busyKeys.has('checkout:create')}
                        onPress={() => void submitCheckoutForm('online')}
                      />
                    ) : null}
                    {queueScope ? (
                      <SecondaryButton
                        label={t('teamwork.equipment.action.saveOffline')}
                        disabled={busyKeys.has('checkout:create')}
                        onPress={() => void submitCheckoutForm('offline')}
                      />
                    ) : null}
                  </>
                ) : (
                  <PrimaryButton
                    label={t('teamwork.equipment.action.save')}
                    busy={
                      editingCheckoutId ? busyKeys.has(`checkout:edit:${editingCheckoutId}`) : false
                    }
                    disabled={
                      editingCheckoutId ? busyKeys.has(`checkout:edit:${editingCheckoutId}`) : false
                    }
                    onPress={() => void submitCheckoutForm('online')}
                  />
                )}
              </View>
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* MODAL 2: RETURN / REPORT LOST OR DAMAGED */}
      <Modal
        visible={returnModalOpen}
        animationType="slide"
        onRequestClose={() => setReturnModalOpen(false)}
      >
        <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <View style={styles.row}>
                <SectionHeading>{t('teamwork.equipment.returnForm.title')}</SectionHeading>
                <SecondaryButton
                  label={t('teamwork.equipment.action.cancel')}
                  onPress={() => setReturnModalOpen(false)}
                />
              </View>

              {returnCheckoutTarget ? (
                <Body tone="muted">
                  {`[${returnCheckoutTarget.checkoutNumber}] ${returnCheckoutTarget.assetCode} · ${returnCheckoutTarget.assetName}`}
                </Body>
              ) : null}

              {returnModalError ? (
                <Banner tone="danger">
                  <Body tone="danger">{returnModalError}</Body>
                  {returnModalStale && returnCheckoutTarget ? (
                    <SecondaryButton
                      label={t('teamwork.equipment.action.reloadLatest')}
                      onPress={() => {
                        setReturnModalOpen(false);
                        void loadCheckoutDetail(returnCheckoutTarget.id);
                      }}
                    />
                  ) : null}
                </Banner>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.returnForm.outcomeLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_RETURN_OUTCOMES.map((out) => (
                    <ChoiceChip
                      key={out}
                      label={t(`teamwork.equipment.outcome.${out}`)}
                      selected={returnOutcome === out}
                      onPress={() => handleReturnOutcomeOrConditionChange(out, returnCondition)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.returnForm.conditionLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_CONDITIONS.map((cond) => (
                    <ChoiceChip
                      key={cond}
                      label={t(equipmentConditionLabelKey(cond))}
                      selected={returnCondition === cond}
                      onPress={() => handleReturnOutcomeOrConditionChange(returnOutcome, cond)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.returnForm.rentalDaysLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.returnForm.rentalDaysLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={returnRentalDaysInput}
                  onChangeText={setReturnRentalDaysInput}
                  keyboardType="number-pad"
                  maxLength={5}
                />
                {returnRentalPreview && returnCheckoutTarget ? (
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.equipment.returnForm.rentalPreview', {
                      amount:
                        formatEquipmentMoneyDisplay(
                          returnRentalPreview.displayValue,
                          returnCheckoutTarget.currency,
                          locale,
                        ) ?? returnRentalPreview.displayValue,
                    })}
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.returnForm.nextStatusLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_ASSET_UPDATABLE_STATUSES.map((st) => {
                    const allowed = isPostReturnAssetStatusAllowed(st, {
                      outcome: returnOutcome,
                      returnCondition,
                      canManageCatalog: effectiveCanManageCatalog,
                    });
                    return (
                      <ChoiceChip
                        key={st}
                        label={t(equipmentAssetStatusLabelKey(st))}
                        selected={returnNextAssetStatus === st}
                        disabled={!allowed}
                        onPress={() => setReturnNextAssetStatus(st)}
                      />
                    );
                  })}
                </View>
                {!effectiveCanManageCatalog ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.equipment.returnForm.adminStatusHint')}
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.returnForm.noteLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.returnForm.noteLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 72,
                    },
                  ]}
                  value={returnNote}
                  onChangeText={setReturnNote}
                  placeholder={t('teamwork.equipment.returnForm.notePlaceholder')}
                  placeholderTextColor={palette.muted}
                  multiline
                  maxLength={EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX}
                />
              </View>

              {/* Opt-in Record Rental Expense Gate (UNCHECKED BY DEFAULT) */}
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <CheckboxRow
                  label={t('teamwork.equipment.returnForm.recordExpenseLabel')}
                  checked={returnExpenseGate.allowed && returnRecordExpense}
                  disabled={!returnExpenseGate.allowed}
                  onToggle={() => {
                    if (!returnExpenseGate.allowed) return;
                    setReturnRecordExpense((prev) => {
                      const next = !prev;
                      if (!next) setReturnExpenseBillable(false);
                      return next;
                    });
                  }}
                />
                {!returnExpenseGate.allowed && renderExpenseDisabledReasonText() ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {renderExpenseDisabledReasonText()}
                  </Text>
                ) : null}
                {returnExpenseGate.allowed && returnRecordExpense ? (
                  <CheckboxRow
                    label={t('teamwork.equipment.returnForm.expenseBillableLabel')}
                    checked={returnExpenseBillable}
                    onToggle={() => setReturnExpenseBillable((prev) => !prev)}
                  />
                ) : null}
              </View>

              {/* Optional Return / Damage Photos */}
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.checkoutForm.draftPhotosHeading', {
                    count: String(returnDraftPhotos.length),
                  })}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.photos.captionLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={returnPhotoCaption}
                  onChangeText={setReturnPhotoCaption}
                  placeholder={t('teamwork.equipment.photos.captionPlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={EQUIPMENT_PHOTO_CAPTION_MAX}
                />
                <View style={styles.actionsRow}>
                  <SecondaryButton
                    label={t('teamwork.equipment.photos.cameraBtn')}
                    onPress={() => void handleAddModalDraftPhoto('return', 'camera')}
                  />
                  <SecondaryButton
                    label={t('teamwork.equipment.photos.libraryBtn')}
                    onPress={() => void handleAddModalDraftPhoto('return', 'library')}
                  />
                </View>
                {returnDraftPhotos.map((p) => (
                  <View key={p.localId} style={styles.row}>
                    <Text style={[styles.meta, { color: palette.text, flex: 1 }]}>
                      {`[${t(equipmentPhotoKindLabelKey(p.kind))}] ${p.asset.filename}`}
                    </Text>
                    <SecondaryButton
                      label={t('teamwork.equipment.checkoutForm.removeDraftPhoto')}
                      onPress={() =>
                        setReturnDraftPhotos((prev) =>
                          prev.filter((x) => x.localId !== p.localId),
                        )
                      }
                    />
                  </View>
                ))}
              </View>

              <View style={styles.actionsRow}>
                {!isOfflineOrReadOnly ? (
                  <PrimaryButton
                    label={t('teamwork.equipment.returnForm.confirmOnline')}
                    busy={
                      returnCheckoutTarget
                        ? busyKeys.has(`checkout:return:${returnCheckoutTarget.id}`)
                        : false
                    }
                    disabled={
                      returnCheckoutTarget
                        ? busyKeys.has(`checkout:return:${returnCheckoutTarget.id}`)
                        : false
                    }
                    onPress={() => void submitReturnCheckout('online')}
                  />
                ) : null}
                {queueScope ? (
                  <SecondaryButton
                    label={t('teamwork.equipment.returnForm.confirmOffline')}
                    disabled={
                      returnCheckoutTarget
                        ? busyKeys.has(`checkout:return:${returnCheckoutTarget.id}`)
                        : false
                    }
                    onPress={() => void submitReturnCheckout('offline')}
                  />
                ) : null}
              </View>
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* MODAL 3: CANCEL CHECK-OUT */}
      <Modal
        visible={cancelModalOpen}
        animationType="slide"
        onRequestClose={() => setCancelModalOpen(false)}
      >
        <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.row}>
              <SectionHeading>
                {t('teamwork.equipment.cancelForm.title', {
                  number: cancelCheckoutTarget?.checkoutNumber ?? '',
                })}
              </SectionHeading>
              <SecondaryButton
                label={t('teamwork.equipment.action.cancel')}
                onPress={() => setCancelModalOpen(false)}
              />
            </View>
            <Body tone="muted">{t('teamwork.equipment.cancelForm.body')}</Body>
            {cancelModalError ? (
              <Banner tone="danger">
                <Body tone="danger">{cancelModalError}</Body>
                {cancelModalStale && cancelCheckoutTarget ? (
                  <SecondaryButton
                    label={t('teamwork.equipment.action.reloadLatest')}
                    onPress={() => {
                      setCancelModalOpen(false);
                      void loadCheckoutDetail(cancelCheckoutTarget.id);
                    }}
                  />
                ) : null}
              </Banner>
            ) : null}
            <Text style={fieldLabelStyle}>{t('teamwork.equipment.cancelForm.reasonLabel')}</Text>
            <TextInput
              accessibilityLabel={t('teamwork.equipment.cancelForm.reasonLabel')}
              style={[
                styles.input,
                {
                  color: palette.text,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  minHeight: 72,
                },
              ]}
              value={cancelReason}
              onChangeText={setCancelReason}
              placeholder={t('teamwork.equipment.cancelForm.reasonPlaceholder')}
              placeholderTextColor={palette.muted}
              multiline
              maxLength={EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX}
            />
            <DangerButton
              label={t('teamwork.equipment.cancelForm.confirm')}
              busy={
                cancelCheckoutTarget
                  ? busyKeys.has(`checkout:cancel:${cancelCheckoutTarget.id}`)
                  : false
              }
              disabled={
                isOfflineOrReadOnly ||
                (cancelCheckoutTarget
                  ? busyKeys.has(`checkout:cancel:${cancelCheckoutTarget.id}`)
                  : false)
              }
              onPress={() => void submitCancelCheckout()}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>

      {/* MODAL 4: CREATE / EDIT EQUIPMENT ASSET (ADMIN ONLY) */}
      <Modal
        visible={assetFormOpen}
        animationType="slide"
        onRequestClose={() => setAssetFormOpen(false)}
      >
        <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
          <KeyboardAvoidingView
            style={{ flex: 1 }}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <ScrollView contentContainerStyle={styles.scrollContent}>
              <View style={styles.row}>
                <SectionHeading>
                  {assetFormMode === 'edit'
                    ? t('teamwork.equipment.assetForm.editTitle')
                    : t('teamwork.equipment.assetForm.createTitle')}
                </SectionHeading>
                <SecondaryButton
                  label={t('teamwork.equipment.action.cancel')}
                  onPress={() => setAssetFormOpen(false)}
                />
              </View>

              {assetFormError ? (
                <Banner tone="danger">
                  <Body tone="danger">{assetFormError}</Body>
                  {assetFormStale && editingAssetId ? (
                    <SecondaryButton
                      label={t('teamwork.equipment.action.reloadLatest')}
                      onPress={() => {
                        setAssetFormOpen(false);
                        void loadAssetDetail(editingAssetId);
                      }}
                    />
                  ) : null}
                </Banner>
              ) : null}

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.equipment.assetForm.codeLabel')}</Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.codeLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetCodeInput}
                  onChangeText={setAssetCodeInput}
                  placeholder={t('teamwork.equipment.assetForm.codePlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={EQUIPMENT_ASSET_CODE_MAX}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.equipment.assetForm.nameLabel')}</Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.nameLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetNameInput}
                  onChangeText={setAssetNameInput}
                  placeholder={t('teamwork.equipment.assetForm.namePlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={EQUIPMENT_ASSET_NAME_MAX}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.categoryLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_ASSET_CATEGORIES.map((cat) => (
                    <ChoiceChip
                      key={cat}
                      label={t(equipmentCategoryLabelKey(cat))}
                      selected={assetCategoryInput === cat}
                      onPress={() => setAssetCategoryInput(cat)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.ownershipLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_ASSET_OWNERSHIP_KINDS.map((own) => (
                    <ChoiceChip
                      key={own}
                      label={t(equipmentOwnershipLabelKey(own))}
                      selected={assetOwnershipInput === own}
                      onPress={() => setAssetOwnershipInput(own)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.statusLabel')}
                </Text>
                {assetFormMode === 'edit' &&
                !canEditEquipmentAssetStatus({ status: editingAssetOriginalStatus }) ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.equipment.assetForm.statusCheckedOutHint')}
                  </Text>
                ) : (
                  <View style={styles.actionsRow}>
                    {EQUIPMENT_ASSET_UPDATABLE_STATUSES.map((st) => (
                      <ChoiceChip
                        key={st}
                        label={t(equipmentAssetStatusLabelKey(st))}
                        selected={assetStatusInput === st}
                        onPress={() => setAssetStatusInput(st)}
                      />
                    ))}
                  </View>
                )}
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.equipment.assetForm.rateLabel')}</Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.rateLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetRateInput}
                  onChangeText={setAssetRateInput}
                  keyboardType="decimal-pad"
                  maxLength={20}
                />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.currencyLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {EQUIPMENT_CURRENCIES.map((cur) => (
                    <ChoiceChip
                      key={cur}
                      label={cur}
                      selected={assetCurrencyInput === cur}
                      onPress={() => setAssetCurrencyInput(cur)}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.serialLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.serialLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetSerialInput}
                  onChangeText={setAssetSerialInput}
                  maxLength={EQUIPMENT_ASSET_SERIAL_MAX}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>
                  {t('teamwork.equipment.assetForm.vendorLabel')}
                </Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.vendorLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 48,
                    },
                  ]}
                  value={assetVendorInput}
                  onChangeText={setAssetVendorInput}
                  maxLength={EQUIPMENT_ASSET_VENDOR_NAME_MAX}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={fieldLabelStyle}>{t('teamwork.equipment.assetForm.notesLabel')}</Text>
                <TextInput
                  accessibilityLabel={t('teamwork.equipment.assetForm.notesLabel')}
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      minHeight: 72,
                    },
                  ]}
                  value={assetNotesInput}
                  onChangeText={setAssetNotesInput}
                  multiline
                  maxLength={EQUIPMENT_ASSET_NOTES_MAX}
                />
              </View>

              <PrimaryButton
                label={t('teamwork.equipment.action.save')}
                busy={
                  assetFormMode === 'edit' && editingAssetId
                    ? busyKeys.has(`asset:edit:${editingAssetId}`)
                    : busyKeys.has('asset:create')
                }
                disabled={
                  isOfflineOrReadOnly ||
                  (assetFormMode === 'edit' && editingAssetId
                    ? busyKeys.has(`asset:edit:${editingAssetId}`)
                    : busyKeys.has('asset:create'))
                }
                onPress={() => void submitAssetForm()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* MODAL 5: FULLSCREEN AUTHENTICATED PHOTO PREVIEW */}
      <Modal
        visible={fullscreenPhoto !== null}
        animationType="fade"
        onRequestClose={() => setFullscreenPhoto(null)}
      >
        <SafeAreaView style={[styles.screen, { backgroundColor: palette.background }]}>
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <View style={styles.row}>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                {fullscreenPhoto?.filename ?? ''}
              </Text>
              <SecondaryButton
                label={t('teamwork.equipment.photos.closeFullscreen')}
                onPress={() => setFullscreenPhoto(null)}
              />
            </View>
            {fullscreenPhoto && photoPreviews[fullscreenPhoto.id]?.dataUri ? (
              <Image
                source={{ uri: photoPreviews[fullscreenPhoto.id]!.dataUri }}
                style={{ flex: 1, width: '100%', borderRadius: 8 }}
                resizeMode="contain"
              />
            ) : (
              <ActivityIndicator color={palette.primary} />
            )}
            {fullscreenPhoto?.caption ? <Body>{fullscreenPhoto.caption}</Body> : null}
          </View>
        </SafeAreaView>
      </Modal>
    </SafeAreaView>
  );
}
