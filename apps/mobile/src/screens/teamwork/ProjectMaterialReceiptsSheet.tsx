// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Site Material Delivery Receipts, BOQ Consumption Variance,
// Persistent Offline Field Queue, and Click-Only @{gm} Audit Advisor Sheet
// (Wave 42A Slice 1, issue #12625).
// Pure scaled-BigInt decimal math (zero JS floats), project/filter request fencing,
// optimistic concurrency (`expectedUpdatedAt`) with explicit "Reload latest",
// synchronous local cache lock on `decide`, zero post-delete `get` refetch,
// persistent encrypted offline queue with stable client idempotency keys,
// non-manager read-only mode, and click-only @{gm} advisor.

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
import { t, teamworkMaterialsQueue } from '../../runtime.ts';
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
import { MaterialReceiptsAdvisorCard } from './MaterialReceiptsAdvisorCard.tsx';
import {
  MATERIAL_RECEIPT_DEFAULT_LIMIT,
  MATERIAL_RECEIPT_EDITABLE_STATUSES,
  MATERIAL_RECEIPT_MATERIAL_NAME_MAX,
  MATERIAL_RECEIPT_NOTES_MAX,
  MATERIAL_RECEIPT_NUMBER_MAX,
  MATERIAL_RECEIPT_SEARCH_MAX,
  MATERIAL_RECEIPT_STATUS_FILTERS,
  MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX,
  MATERIAL_RECEIPT_SUPPLIER_NAME_MAX,
  MATERIAL_RECEIPT_UNIT_MAX,
  MAX_OFFLINE_MATERIAL_RECEIPTS,
  applyDecidedReceiptToList,
  canDecideMaterialReceipt,
  canDeleteMaterialReceipt,
  canEditMaterialReceipt,
  canLoadMoreMaterialReceipts,
  canMutateMaterialReceipts,
  canRecordExpenseOnMaterialApproval,
  computeBoqUtilizationBarPct,
  computeMaterialReceiptBatchPreview,
  createDecideMaterialReceiptSnapshot,
  createMaterialReceiptsActionLock,
  createMaterialReceiptsRequestFence,
  createProjectMaterialReceiptOnServer,
  decideProjectMaterialReceiptOnServer,
  deleteProjectMaterialReceiptOnServer,
  flushMaterialReceiptsQueue,
  formatMaterialQuantityTrimmed,
  getProjectMaterialReceiptOnServer,
  isBoqNearBudget,
  isBoqVarianceNegative,
  isMaterialReceiptBudgetLineArchived,
  isMaterialReceiptLocked,
  isMaterialQueueIdempotencyExpired,
  isPositiveDecimalAmount,
  isQueuedMaterialReceiptAutoRetryEligible,
  isValidLocalDateString,
  listProjectMaterialReceiptsOnServer,
  loadMaterialBoqLinesOnServer,
  loadMaterialSiteLogsOnServer,
  materialReceiptStatusLabelKey,
  materialReceiptStatusTone,
  removeDeletedReceiptFromList,
  resolveMaterialReceiptProjectCurrency,
  sharedMaterialReceiptsIdempotencyStore,
  shouldReinitDecideMaterialReceiptSnapshot,
  shouldRetainMaterialIdempotencyKeyAfterError,
  toMaterialInputAmountString,
  toMaterialInputQuantityString,
  updateProjectMaterialReceiptOnServer,
  type DecideMaterialReceiptPinnedSnapshot,
  type EnqueueMaterialReceiptInput,
  type MaterialReceiptBatchLineDraft,
  type MaterialReceiptBoqPickerLine,
  type MaterialReceiptCurrency,
  type MaterialReceiptDetailApiResult,
  type MaterialReceiptEditableStatus,
  type MaterialReceiptItem,
  type MaterialReceiptListCursor,
  type MaterialReceiptSiteLogPickerItem,
  type MaterialReceiptStatusFilter,
  type MaterialReceiptSummary,
  type MaterialReceiptsQueueScope,
  type MaterialsActionOutcome,
  type MaterialsClient,
  type QueuedMaterialReceiptItem,
  type TeamworkMaterialReceiptsQueue,
} from './materials-model.ts';
import type { CachedProjectStatus } from './projects-cache.ts';

export interface ProjectMaterialReceiptsTarget {
  projectId: string;
  projectName: string;
  projectStatus: CachedProjectStatus;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectMaterialReceiptsSheetProps {
  client: MaterialsClient;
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
  materialsQueue?: TeamworkMaterialReceiptsQueue;
  sharePort?: SharePort;
  isScopeStillActive?: () => boolean;
  onRetryConnection?: () => void;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function makeBlankLineDraft(id: string): MaterialReceiptBatchLineDraft {
  return {
    id,
    materialName: '',
    unit: '',
    quantity: '',
    unitCost: '',
  };
}

export function ProjectMaterialReceiptsSheet(props: ProjectMaterialReceiptsSheetProps) {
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
    idempotencyStore = sharedMaterialReceiptsIdempotencyStore,
    materialsQueue = teamworkMaterialsQueue,
    sharePort,
    isScopeStillActive,
    onRetryConnection,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const scopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}`;
  const idemScopeKey = `${scopeKey}|${projectId}`;
  const queueScope: MaterialReceiptsQueueScope | null = useMemo(() => {
    if (!serverUrl || !orgId || !userId) return null;
    return {
      serverUrl,
      orgId,
      orgSlug,
      userId,
    };
  }, [serverUrl, orgId, orgSlug, userId]);

  const isArchived = projectStatus === 'archived';
  const [loadedProjectCurrency, setLoadedProjectCurrency] = useState<string | null>(null);
  const effectiveProjectCurrencyInput = projectCurrency ?? loadedProjectCurrency;
  const resolvedProjectCurrency = resolveMaterialReceiptProjectCurrency(
    effectiveProjectCurrencyInput,
  );
  const effectiveCurrency: MaterialReceiptCurrency = resolvedProjectCurrency ?? 'VND';
  const isProjectCurrencyKnown = resolvedProjectCurrency !== null;

  // List, filter, search, pagination, summary, and detail state
  const [statusFilter, setStatusFilter] = useState<MaterialReceiptStatusFilter>('all');
  const [boqFilterId, setBoqFilterId] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [items, setItems] = useState<MaterialReceiptItem[]>([]);
  const [nextCursor, setNextCursor] = useState<MaterialReceiptListCursor | null>(null);
  const [summary, setSummary] = useState<MaterialReceiptSummary | null>(null);
  const [serverCanManage, setServerCanManage] = useState<boolean>(canManage);
  const [accessRestricted, setAccessRestricted] = useState<boolean>(!canManage);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<MaterialReceiptDetailApiResult | null>(null);

  const [loadingList, setLoadingList] = useState<boolean>(!isOfflineOrReadOnly && canManage);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Offline field queue state
  const [queuedItems, setQueuedItems] = useState<QueuedMaterialReceiptItem[]>([]);
  const [syncingQueue, setSyncingQueue] = useState<boolean>(false);
  const queueFlushCooldownUntilRef = useRef<number>(0);
  const queuedIdsRef = useRef<Set<string>>(new Set());
  const suppressingExternalReloadRef = useRef<boolean>(false);

  // Picker data (BOQ lines + Daily Site Logs)
  const [boqLines, setBoqLines] = useState<MaterialReceiptBoqPickerLine[]>([]);
  const [siteLogs, setSiteLogs] = useState<MaterialReceiptSiteLogPickerItem[]>([]);
  const [datedSiteLogs, setDatedSiteLogs] = useState<MaterialReceiptSiteLogPickerItem[]>([]);

  // Multi-line Create / Single Edit / Queued Draft Edit Modal State
  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState<'create' | 'edit' | 'edit-queued'>('create');
  const [editingReceiptId, setEditingReceiptId] = useState<string | null>(null);
  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const [editExpectedUpdatedAt, setEditExpectedUpdatedAt] = useState('');
  const [editSnapshotUpdatedAt, setEditSnapshotUpdatedAt] = useState('');
  const [editWaitingReload, setEditWaitingReload] = useState(false);
  const [formDeliveryDate, setFormDeliveryDate] = useState(todayIso);
  const [formReceiptNumber, setFormReceiptNumber] = useState('');
  const [formStatus, setFormStatus] = useState<MaterialReceiptEditableStatus>('submitted');
  const [formCurrencyChoice, setFormCurrencyChoice] = useState<MaterialReceiptCurrency>('VND');
  const [formSupplierName, setFormSupplierName] = useState('');
  const [formSupplierContact, setFormSupplierContact] = useState('');
  const [formBudgetLineId, setFormBudgetLineId] = useState<string | null>(null);
  const [formSiteLogId, setFormSiteLogId] = useState<string | null>(null);
  const [formNotes, setFormNotes] = useState('');
  const [formLines, setFormLines] = useState<MaterialReceiptBatchLineDraft[]>(() => [
    makeBlankLineDraft('line-1'),
  ]);
  const [formError, setFormError] = useState<string | null>(null);
  const [formStaleConflict, setFormStaleConflict] = useState(false);

  // Decide Receipt Modal State (pinned optimistic concurrency snapshot)
  const [decideOpen, setDecideOpen] = useState(false);
  const [decideTargetId, setDecideTargetId] = useState<string | null>(null);
  const [decideSnapshot, setDecideSnapshot] = useState<DecideMaterialReceiptPinnedSnapshot | null>(
    null,
  );
  const [decideWaitingReload, setDecideWaitingReload] = useState(false);
  const [decideError, setDecideError] = useState<string | null>(null);
  const [decideStaleConflict, setDecideStaleConflict] = useState(false);

  const mountedRef = useRef(true);
  const listFenceRef = useRef(createMaterialReceiptsRequestFence());
  const detailFenceRef = useRef(createMaterialReceiptsRequestFence());
  const pickerFenceRef = useRef(createMaterialReceiptsRequestFence());
  const actionLockRef = useRef(createMaterialReceiptsActionLock());
  const lineSeqRef = useRef(2);
  const prevOfflineRef = useRef<boolean>(isOfflineOrReadOnly);

  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;

  const isManagerRole = canManage && !accessRestricted;
  const effectiveCanManage = isManagerRole && serverCanManage;
  const canMutate = canMutateMaterialReceipts(effectiveCanManage, projectStatus);

  const isSessionScopeActive = useCallback(
    () => isScopeStillActiveRef.current?.() ?? true,
    [],
  );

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
    const listFence = listFenceRef.current;
    const detailFence = detailFenceRef.current;
    const pickerFence = pickerFenceRef.current;
    return () => {
      mountedRef.current = false;
      listFence.invalidate();
      detailFence.invalidate();
      pickerFence.invalidate();
    };
  }, []);

  // Debounce search query
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === '') {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 200);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setServerCanManage(canManage);
    setAccessRestricted(!canManage);
  }, [canManage]);

  // Reset all project-scoped state when projectId or scopeKey changes (request fencing)
  useEffect(() => {
    listFenceRef.current.invalidate();
    detailFenceRef.current.invalidate();
    pickerFenceRef.current.invalidate();
    setStatusFilter('all');
    setBoqFilterId(null);
    setSearchInput('');
    setDebouncedSearch('');
    setItems([]);
    setNextCursor(null);
    setSummary(null);
    setAccessRestricted(!canManage);
    setSelectedId(null);
    setSelectedDetail(null);
    setLoadingList(false);
    setRefreshing(false);
    setLoadingMore(false);
    setLoadingDetail(false);
    setListError(null);
    setDetailError(null);
    setFeedback(null);
    setNeedsMfa(false);
    setFormOpen(false);
    setDecideOpen(false);
    setDecideSnapshot(null);
    setLoadedProjectCurrency(null);
    setBoqLines([]);
    setSiteLogs([]);
    setDatedSiteLogs([]);
    queuedIdsRef.current = new Set();
  }, [projectId, scopeKey]);

  // Load persisted offline queue items for this project (always load user's own drafts so
  // archived projects or demoted members can still see and discard stuck device drafts).
  const refreshQueuedItems = useCallback(async () => {
    if (!queueScope) {
      queuedIdsRef.current = new Set();
      if (canStillApply()) setQueuedItems([]);
      return;
    }
    const projectQueue = await materialsQueue.loadProject(queueScope, projectId);
    if (!canStillApply()) return;
    queuedIdsRef.current = new Set(projectQueue.map((i) => i.id));
    setQueuedItems(projectQueue);
  }, [queueScope, materialsQueue, projectId, canStillApply]);

  useEffect(() => {
    void refreshQueuedItems();
  }, [refreshQueuedItems, refreshToken]);

  const mapErrorToText = useCallback(
    (outcome: Extract<MaterialsActionOutcome<unknown>, { ok: false }>): string => {
      if (outcome.kind === 'mfa') return t('stepUp.kernel');
      if (outcome.kind === 'offline') {
        return t('teamwork.materials.offlineWriteBlocked', { gm: gmName });
      }
      if (outcome.kind === 'forbidden') return t('teamwork.materials.restrictedBanner');
      if (outcome.kind === 'stale') return t('teamwork.materials.error.staleReceipt');
      if (outcome.kind === 'locked') return t('teamwork.materials.error.receiptLocked');
      if (outcome.kind === 'boq-archived') return t('teamwork.materials.error.boqArchived');
      return outcome.message?.trim() || t('teamwork.materials.error.generic');
    },
    [gmName],
  );

  // Load list + summary
  const loadList = useCallback(
    async (opts?: { isRefresh?: boolean }) => {
      if (!canManage) {
        if (canStillApply()) {
          setAccessRestricted(true);
          setServerCanManage(false);
          setLoadingList(false);
          setRefreshing(false);
        }
        return;
      }
      if (isOfflineOrReadOnly) {
        if (canStillApply()) {
          setLoadingList(false);
          setRefreshing(false);
        }
        return;
      }
      const filterScope = `${scopeKey}|${statusFilter}|${boqFilterId ?? ''}|${debouncedSearch}`;
      const token = listFenceRef.current.next(filterScope, projectId);
      setLoadingMore(false);
      if (opts?.isRefresh) {
        setRefreshing(true);
      } else {
        setLoadingList(true);
      }
      setListError(null);

      try {
        const outcome = await listProjectMaterialReceiptsOnServer({
          client,
          projectId,
          ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
          ...(boqFilterId ? { budgetLineId: boqFilterId } : {}),
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          limit: MATERIAL_RECEIPT_DEFAULT_LIMIT,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !listFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setNeedsMfa(true);
            setListError(t('stepUp.kernel'));
          } else if (outcome.kind === 'forbidden') {
            setAccessRestricted(true);
            setServerCanManage(false);
            setListError(null);
          } else {
            setListError(mapErrorToText(outcome));
          }
          return;
        }
        setNeedsMfa(false);
        setAccessRestricted(false);
        setItems(outcome.value.items);
        setNextCursor(outcome.value.nextCursor);
        setSummary(outcome.value.summary);
        setServerCanManage(outcome.value.canManage);
        if (outcome.value.summary.currency) {
          setLoadedProjectCurrency(outcome.value.summary.currency);
        }
      } finally {
        if (canStillApply() && listFenceRef.current.isCurrent(token)) {
          setLoadingList(false);
          setRefreshing(false);
        }
      }
    },
    [
      canManage,
      isOfflineOrReadOnly,
      scopeKey,
      statusFilter,
      boqFilterId,
      debouncedSearch,
      projectId,
      client,
      canStillApply,
      mapErrorToText,
    ],
  );

  useEffect(() => {
    void loadList();
  }, [loadList, refreshToken]);

  // Load picker options (BOQ budget lines + Daily Site Logs) only when mutations are allowed
  const loadPickers = useCallback(async () => {
    if (isOfflineOrReadOnly || !canMutate) return;
    const token = pickerFenceRef.current.next(`${scopeKey}|pickers`, projectId);
    const [boqRes, logsRes] = await Promise.all([
      loadMaterialBoqLinesOnServer({ client, projectId }),
      loadMaterialSiteLogsOnServer({ client, projectId }),
    ]);
    if (!canStillApply() || !pickerFenceRef.current.isCurrent(token)) return;
    setBoqLines(boqRes.lines);
    if (boqRes.projectCurrency) {
      setLoadedProjectCurrency(boqRes.projectCurrency);
    }
    setSiteLogs(logsRes);
  }, [isOfflineOrReadOnly, canMutate, scopeKey, projectId, client, canStillApply]);

  useEffect(() => {
    void loadPickers();
  }, [loadPickers, refreshToken]);

  // Load Daily Site Logs matching deliveryDate while form is open
  useEffect(() => {
    if (!formOpen || !canMutate || isOfflineOrReadOnly || !isValidLocalDateString(formDeliveryDate)) {
      setDatedSiteLogs([]);
      return;
    }
    let cancelled = false;
    void loadMaterialSiteLogsOnServer({
      client,
      projectId,
      fromDate: formDeliveryDate.trim(),
      toDate: formDeliveryDate.trim(),
    }).then((logs) => {
      if (!cancelled && canStillApply()) {
        setDatedSiteLogs(logs);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [formOpen, canMutate, isOfflineOrReadOnly, formDeliveryDate, client, projectId, canStillApply]);

  const mergedSiteLogs = useMemo(() => {
    const out: MaterialReceiptSiteLogPickerItem[] = [];
    const seen = new Set<string>();
    const linked = selectedDetail?.siteLog ?? null;
    if (linked) {
      seen.add(linked.id);
      out.push({
        id: linked.id,
        logDate: linked.logDate,
        title: linked.title,
        photoCount: linked.photoCount,
      });
    }
    for (const log of datedSiteLogs) {
      if (!seen.has(log.id)) {
        seen.add(log.id);
        out.push(log);
      }
    }
    for (const log of siteLogs) {
      if (!seen.has(log.id)) {
        seen.add(log.id);
        out.push(log);
      }
    }
    return out;
  }, [selectedDetail?.siteLog, datedSiteLogs, siteLogs]);

  // Load selected receipt detail
  const loadDetail = useCallback(
    async (receiptId: string) => {
      if (isOfflineOrReadOnly) return;
      const token = detailFenceRef.current.next(`${scopeKey}|detail:${receiptId}`, projectId);
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const outcome = await getProjectMaterialReceiptOnServer({
          client,
          projectId,
          receiptId,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply() || !detailFenceRef.current.isCurrent(token)) return;
        if (!outcome.ok) {
          if (outcome.kind === 'mfa') {
            setNeedsMfa(true);
            setDetailError(t('stepUp.kernel'));
          } else {
            setDetailError(mapErrorToText(outcome));
          }
          return;
        }
        setSelectedDetail(outcome.value);
        setServerCanManage(outcome.value.canManage);
        // Keep list item in sync with freshest detail snapshot
        setItems((prev) => applyDecidedReceiptToList(prev, outcome.value.receipt));
      } finally {
        if (canStillApply() && detailFenceRef.current.isCurrent(token)) {
          setLoadingDetail(false);
        }
      }
    },
    [isOfflineOrReadOnly, scopeKey, projectId, client, canStillApply, mapErrorToText],
  );

  // Sync edit form when "Reload latest" brings a fresh updatedAt
  useEffect(() => {
    if (!formOpen || formMode !== 'edit' || !editWaitingReload || !editingReceiptId) return;
    const latest =
      selectedDetail?.receipt.id === editingReceiptId
        ? selectedDetail.receipt
        : items.find((i) => i.id === editingReceiptId) ?? null;
    if (!latest || latest.updatedAt === editSnapshotUpdatedAt) return;

    setEditWaitingReload(false);
    if (isMaterialReceiptLocked(latest)) {
      setFormOpen(false);
      setFeedback({ tone: 'warn', text: t('teamwork.materials.error.receiptLocked') });
      return;
    }
    setEditExpectedUpdatedAt(latest.updatedAt);
    setEditSnapshotUpdatedAt(latest.updatedAt);
    setFormDeliveryDate(latest.deliveryDate);
    setFormReceiptNumber(latest.receiptNumber);
    setFormStatus(latest.status === 'draft' ? 'draft' : 'submitted');
    setFormCurrencyChoice(latest.currency);
    setFormSupplierName(latest.supplierName);
    setFormSupplierContact(latest.supplierContact);
    setFormBudgetLineId(latest.budgetLineId);
    setFormSiteLogId(latest.siteLogId);
    setFormNotes(latest.notes);
    setFormLines([
      {
        id: 'edit-line',
        materialName: latest.materialName,
        unit: latest.unit,
        quantity: toMaterialInputQuantityString(latest.quantity),
        unitCost: toMaterialInputAmountString(latest.unitCost, latest.currency),
      },
    ]);
    setFormError(null);
    setFormStaleConflict(false);
  }, [
    formOpen,
    formMode,
    editWaitingReload,
    editingReceiptId,
    editSnapshotUpdatedAt,
    selectedDetail,
    items,
  ]);

  // Decide modal pinned snapshot initialization / reload
  const decideReceipt: MaterialReceiptItem | null = useMemo(() => {
    if (!decideTargetId) return null;
    if (selectedDetail?.receipt.id === decideTargetId) return selectedDetail.receipt;
    return items.find((i) => i.id === decideTargetId) ?? null;
  }, [decideTargetId, selectedDetail, items]);

  useEffect(() => {
    const action = shouldReinitDecideMaterialReceiptSnapshot({
      open: decideOpen,
      currentSnapshot: decideSnapshot,
      receipt: decideReceipt,
      waitingReload: decideWaitingReload,
    });
    if (action === 'close-already-decided') {
      setDecideOpen(false);
      setDecideWaitingReload(false);
      setDecideSnapshot(null);
      setFeedback({ tone: 'warn', text: t('teamwork.materials.error.receiptLocked') });
      return;
    }
    if (action === 'init' && decideReceipt) {
      setDecideSnapshot(
        createDecideMaterialReceiptSnapshot({
          receipt: decideReceipt,
          budgetLines: boqLines,
          todayIso,
        }),
      );
      setDecideWaitingReload(false);
      setDecideError(null);
      setDecideStaleConflict(false);
    }
  }, [decideOpen, decideSnapshot, decideReceipt, decideWaitingReload, boqLines, todayIso]);

  // Flush offline field queue cleanly (manual tap or reconnect)
  const handleFlushQueue = useCallback(
    async (opts?: { forceRetry?: boolean; silentIfEmpty?: boolean }) => {
      if (!queueScope || !canMutate || isOfflineOrReadOnly) return;
      const lockKey = `queue:flush:${projectId}`;
      if (!actionLockRef.current.tryAcquire(lockKey)) return;
      syncBusyKeys();
      setSyncingQueue(true);
      suppressingExternalReloadRef.current = true;
      try {
        const res = await flushMaterialReceiptsQueue({
          queue: materialsQueue,
          scope: queueScope,
          projectId,
          client,
          forceRetry: opts?.forceRetry ?? true,
          isScopeStillActive: isSessionScopeActive,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (!canStillApply()) return;
        const projectRemaining = res.items.filter((i) => i.projectId === projectId);
        queuedIdsRef.current = new Set(projectRemaining.map((i) => i.id));
        setQueuedItems(projectRemaining);
        if (res.lastSummary) {
          setSummary(res.lastSummary);
        }
        if (res.syncedCount > 0) {
          queueFlushCooldownUntilRef.current = 0;
          void loadList({ isRefresh: true });
          setFeedback({
            tone: res.remainingCount > 0 ? 'warn' : 'info',
            text:
              res.remainingCount > 0
                ? t('teamwork.materials.queue.syncPartial', {
                    synced: String(res.syncedCount),
                    remaining: String(res.remainingCount),
                  })
                : t('teamwork.materials.queue.syncDone', {
                    synced: String(res.syncedCount),
                  }),
          });
        } else if (
          res.stoppedReason === 'busy' ||
          (res.stoppedReason === 'done' && res.remainingCount > 0)
        ) {
          // Back off briefly before auto-flush retries when a concurrent flush holds the lock
          // or a claim write could not persist, preventing a tight effect loop.
          queueFlushCooldownUntilRef.current = Date.now() + 2_000;
        } else if (res.stoppedReason === 'offline' && !opts?.silentIfEmpty) {
          setFeedback({ tone: 'warn', text: t('teamwork.materials.queue.syncStillOffline') });
        } else if (res.stoppedReason === 'mfa') {
          setNeedsMfa(true);
          setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
        }
      } finally {
        suppressingExternalReloadRef.current = false;
        actionLockRef.current.release(lockKey);
        syncBusyKeys();
        if (canStillApply()) setSyncingQueue(false);
      }
    },
    [
      queueScope,
      canMutate,
      isOfflineOrReadOnly,
      projectId,
      syncBusyKeys,
      materialsQueue,
      client,
      isSessionScopeActive,
      canStillApply,
      loadList,
    ],
  );

  // Hold a queue-level edit lease whenever editing a queued offline draft so neither workspace
  // reconnect/AppState flushes nor forced flushes can ship the stale payload mid-edit.
  const leasedEditIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!formOpen || formMode !== 'edit-queued' || !editingQueuedId) {
      if (leasedEditIdRef.current) {
        materialsQueue.endEdit(leasedEditIdRef.current);
        leasedEditIdRef.current = null;
      }
      return;
    }
    leasedEditIdRef.current = editingQueuedId;
    materialsQueue.beginEdit(editingQueuedId);
    return () => {
      materialsQueue.endEdit(editingQueuedId);
      if (leasedEditIdRef.current === editingQueuedId) {
        leasedEditIdRef.current = null;
      }
    };
  }, [formOpen, formMode, editingQueuedId, materialsQueue]);

  useEffect(() => {
    return () => {
      if (leasedEditIdRef.current) {
        materialsQueue.endEdit(leasedEditIdRef.current);
        leasedEditIdRef.current = null;
      }
    };
  }, [materialsQueue]);

  // Subscribe to external queue mutations (e.g., workspace-level reconnect or MFA flush) so the
  // sheet never stays stuck on "syncing" and reloads server receipts when external sync finishes.
  useEffect(() => {
    if (!queueScope) return;
    let active = true;
    let seq = 0;
    const unsub = materialsQueue.subscribe(() => {
      seq += 1;
      const token = seq;
      void materialsQueue.loadProject(queueScope, projectId).then((projectQueue) => {
        if (!active || token !== seq || !canStillApply()) return;
        const prevIds = queuedIdsRef.current;
        const nextIds = new Set(projectQueue.map((item) => item.id));
        const hadExternalCompletion =
          !suppressingExternalReloadRef.current &&
          Array.from(prevIds).some((id) => !nextIds.has(id));
        queuedIdsRef.current = nextIds;
        setQueuedItems(projectQueue);
        if (hadExternalCompletion && !isOfflineOrReadOnly) {
          void loadList({ isRefresh: true });
        }
      });
    });
    return () => {
      active = false;
      unsub();
    };
  }, [queueScope, materialsQueue, projectId, canStillApply, isOfflineOrReadOnly, loadList]);

  // Auto-flush offline queue on reconnect, on online mount with pending drafts, and on backoff timer.
  // Never auto-flush while the create/edit modal is open (avoids racing with inline submit or draft edits).
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if (
      isOfflineOrReadOnly ||
      !canMutate ||
      syncingQueue ||
      queuedItems.length === 0 ||
      formOpen
    ) {
      return;
    }

    const nowMs = Date.now();
    const eligibleNow = queuedItems.some(
      (item) =>
        isQueuedMaterialReceiptAutoRetryEligible(item) &&
        (item.nextRetryAt === null || item.nextRetryAt <= nowMs),
    );
    if (eligibleNow || (wasOffline && queuedItems.some((item) => item.retryable))) {
      const cooldownRemaining = queueFlushCooldownUntilRef.current - nowMs;
      if (cooldownRemaining > 0 && !wasOffline) {
        const cooldownTimer = setTimeout(() => {
          if (canStillApply()) {
            void handleFlushQueue({ forceRetry: false, silentIfEmpty: true });
          }
        }, Math.min(cooldownRemaining + 50, 10_000));
        return () => clearTimeout(cooldownTimer);
      }
      void handleFlushQueue({ forceRetry: false, silentIfEmpty: true });
      return;
    }

    // Schedule an automatic retry when the earliest backoff window expires.
    let earliestRetryAt: number | null = null;
    for (const item of queuedItems) {
      if (
        isQueuedMaterialReceiptAutoRetryEligible(item) &&
        item.nextRetryAt !== null &&
        item.nextRetryAt > nowMs
      ) {
        if (earliestRetryAt === null || item.nextRetryAt < earliestRetryAt) {
          earliestRetryAt = item.nextRetryAt;
        }
      }
    }
    if (earliestRetryAt === null) return;
    const delayMs = Math.max(250, Math.min(earliestRetryAt - nowMs + 50, 300_000));
    const timer = setTimeout(() => {
      if (canStillApply()) {
        void handleFlushQueue({ forceRetry: false, silentIfEmpty: true });
      }
    }, delayMs);
    return () => clearTimeout(timer);
  }, [
    isOfflineOrReadOnly,
    queuedItems,
    canMutate,
    syncingQueue,
    formOpen,
    handleFlushQueue,
    canStillApply,
  ]);

  // Pagination ("Load more")
  const handleLoadMore = async () => {
    if (
      !nextCursor ||
      !canLoadMoreMaterialReceipts({
        hasNextCursor: nextCursor !== null,
        loadingMore,
        loadingList,
        refreshing,
        isOfflineOrReadOnly,
      })
    ) {
      return;
    }
    const filterScope = `${scopeKey}|${statusFilter}|${boqFilterId ?? ''}|${debouncedSearch}`;
    const token = listFenceRef.current.next(filterScope, projectId);
    setLoadingMore(true);
    try {
      const outcome = await listProjectMaterialReceiptsOnServer({
        client,
        projectId,
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(boqFilterId ? { budgetLineId: boqFilterId } : {}),
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
        limit: MATERIAL_RECEIPT_DEFAULT_LIMIT,
        cursor: nextCursor,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (!canStillApply() || !listFenceRef.current.isCurrent(token)) return;
      if (!outcome.ok) {
        setFeedback({ tone: 'danger', text: t('teamwork.materials.error.loadMoreFailed') });
        return;
      }
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        return [...prev, ...outcome.value.items.filter((i) => !seen.has(i.id))];
      });
      setNextCursor(outcome.value.nextCursor);
      setSummary(outcome.value.summary);
    } finally {
      if (canStillApply() && listFenceRef.current.isCurrent(token)) {
        setLoadingMore(false);
      }
    }
  };

  // Open Create / Edit / Edit-Queued Modal
  const openCreateModal = () => {
    if (!canMutate) return;
    setFormMode('create');
    setEditingReceiptId(null);
    setEditingQueuedId(null);
    setEditExpectedUpdatedAt('');
    setEditSnapshotUpdatedAt('');
    setEditWaitingReload(false);
    setFormDeliveryDate(todayIso);
    setFormReceiptNumber('');
    setFormStatus('submitted');
    setFormCurrencyChoice(effectiveCurrency);
    setFormSupplierName('');
    setFormSupplierContact('');
    setFormBudgetLineId(boqFilterId);
    setFormSiteLogId(null);
    setFormNotes('');
    lineSeqRef.current += 1;
    setFormLines([makeBlankLineDraft(`line-${lineSeqRef.current}`)]);
    setFormError(null);
    setFormStaleConflict(false);
    setFormOpen(true);
  };

  const openEditReceiptModal = (receipt: MaterialReceiptItem) => {
    if (!canEditMaterialReceipt(receipt, canMutate) || isOfflineOrReadOnly) return;
    setFormMode('edit');
    setEditingReceiptId(receipt.id);
    setEditingQueuedId(null);
    setEditExpectedUpdatedAt(receipt.updatedAt);
    setEditSnapshotUpdatedAt(receipt.updatedAt);
    setEditWaitingReload(false);
    setFormDeliveryDate(receipt.deliveryDate);
    setFormReceiptNumber(receipt.receiptNumber);
    setFormStatus(receipt.status === 'draft' ? 'draft' : 'submitted');
    setFormCurrencyChoice(receipt.currency);
    setFormSupplierName(receipt.supplierName);
    setFormSupplierContact(receipt.supplierContact);
    setFormBudgetLineId(receipt.budgetLineId);
    setFormSiteLogId(receipt.siteLogId);
    setFormNotes(receipt.notes);
    setFormLines([
      {
        id: 'edit-line',
        materialName: receipt.materialName,
        unit: receipt.unit,
        quantity: toMaterialInputQuantityString(receipt.quantity),
        unitCost: toMaterialInputAmountString(receipt.unitCost, receipt.currency),
      },
    ]);
    setFormError(null);
    setFormStaleConflict(false);
    setFormOpen(true);
  };

  const openEditQueuedModal = (queued: QueuedMaterialReceiptItem) => {
    if (!canMutate || queued.syncStatus === 'syncing' || queued.outcomeUnknown) return;
    if (leasedEditIdRef.current && leasedEditIdRef.current !== queued.id) {
      materialsQueue.endEdit(leasedEditIdRef.current);
    }
    leasedEditIdRef.current = queued.id;
    materialsQueue.beginEdit(queued.id);
    setFormMode('edit-queued');
    setEditingReceiptId(null);
    setEditingQueuedId(queued.id);
    setEditExpectedUpdatedAt('');
    setEditSnapshotUpdatedAt('');
    setEditWaitingReload(false);
    setFormDeliveryDate(queued.deliveryDate);
    setFormReceiptNumber(queued.receiptNumber);
    setFormStatus(queued.status);
    setFormCurrencyChoice(queued.currency);
    setFormSupplierName(queued.supplierName);
    setFormSupplierContact(queued.supplierContact);
    setFormBudgetLineId(queued.budgetLineId);
    setFormSiteLogId(queued.siteLogId);
    setFormNotes(queued.notes);
    setFormLines([
      {
        id: 'queued-line',
        materialName: queued.materialName,
        unit: queued.unit,
        quantity: toMaterialInputQuantityString(queued.quantity),
        unitCost: toMaterialInputAmountString(queued.unitCost, queued.currency),
      },
    ]);
    setFormError(null);
    setFormStaleConflict(false);
    setFormOpen(true);
  };

  const formCurrency: MaterialReceiptCurrency =
    formMode === 'create' && isProjectCurrencyKnown
      ? effectiveCurrency
      : formCurrencyChoice;

  const showCurrencyPickerInForm =
    formMode === 'edit-queued' || (formMode === 'create' && !isProjectCurrencyKnown);

  const batchPreview = useMemo(
    () =>
      computeMaterialReceiptBatchPreview({
        lines: formLines,
        currency: formCurrency,
        locale,
      }),
    [formLines, formCurrency, locale],
  );

  const handleSaveForm = async () => {
    if (!canMutate) return;
    setFormError(null);
    setFormStaleConflict(false);

    if (!isValidLocalDateString(formDeliveryDate)) {
      setFormError(t('teamwork.materials.error.dateInvalid'));
      return;
    }

    for (let idx = 0; idx < formLines.length; idx += 1) {
      const line = formLines[idx]!;
      const num = String(idx + 1);
      if (!line.materialName.trim()) {
        setFormError(t('teamwork.materials.error.materialNameRequired', { num }));
        return;
      }
      if (!line.unit.trim()) {
        setFormError(t('teamwork.materials.error.unitRequired', { num }));
        return;
      }
      const linePrev = batchPreview.linePreviews[idx];
      if (!linePrev || !linePrev.ok) {
        if (linePrev && !linePrev.ok && linePrev.reason === 'invalidUnitCost') {
          setFormError(t('teamwork.materials.error.unitCostInvalid', { num }));
        } else if (linePrev && !linePrev.ok && linePrev.reason === 'totalOverflow') {
          setFormError(t('teamwork.materials.error.totalOverflow', { num }));
        } else {
          setFormError(t('teamwork.materials.error.quantityInvalid', { num }));
        }
        return;
      }
    }

    const lockKey = `form:save:${formMode}:${editingReceiptId ?? editingQueuedId ?? 'new'}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const selectedBoq = boqLines.find((b) => b.id === formBudgetLineId) ?? null;
    const selectedLog = mergedSiteLogs.find((l) => l.id === formSiteLogId) ?? null;
    const boqLabel = selectedBoq ? `[${selectedBoq.code}] ${selectedBoq.name}` : null;
    const logLabel = selectedLog ? `${selectedLog.logDate} · ${selectedLog.title}` : null;

    try {
      // Case 1: Editing a queued offline draft
      if (formMode === 'edit-queued' && editingQueuedId && queueScope) {
        const line = formLines[0]!;
        const linePrev = batchPreview.linePreviews[0]!;
        if (!linePrev.ok) return;
        const startEpoch = materialsQueue.epoch();
        const res = await materialsQueue.updateDraft(
          queueScope,
          editingQueuedId,
          {
            budgetLineId: formBudgetLineId,
            budgetLineLabel: boqLabel,
            siteLogId: formSiteLogId,
            siteLogLabel: logLabel,
            receiptNumber: formReceiptNumber.trim(),
            materialName: line.materialName.trim(),
            unit: line.unit.trim(),
            quantity: linePrev.quantity,
            unitCost: linePrev.unitCost,
            currency: formCurrency,
            supplierName: formSupplierName.trim(),
            supplierContact: formSupplierContact.trim(),
            deliveryDate: formDeliveryDate.trim(),
            status: formStatus,
            notes: formNotes.trim(),
          },
          { crypto },
          { expectedEpoch: startEpoch, isScopeStillActive: canStillApply },
        );
        if (!canStillApply()) return;
        if (!res.ok) {
          setFormError(
            res.reason === 'outcome_unknown'
              ? t('teamwork.materials.queue.outcomeUnknownHint')
              : res.reason === 'not_found' || res.reason === 'in_flight'
                ? t('teamwork.materials.queue.draftAlreadySyncingOrSynced')
                : res.reason === 'too_large'
                  ? t('teamwork.materials.queue.tooLarge')
                  : t('teamwork.materials.error.generic'),
          );
          return;
        }
        setQueuedItems(res.items.filter((i) => i.projectId === projectId));
        setFormOpen(false);
        setFeedback({ tone: 'info', text: t('teamwork.materials.queue.draftUpdated') });
        return;
      }

      // Case 2: Creating new receipt(s)
      if (formMode === 'create') {
        const buildEnqueueInputs = (): EnqueueMaterialReceiptInput[] => {
          const out: EnqueueMaterialReceiptInput[] = [];
          for (let i = 0; i < formLines.length; i += 1) {
            const line = formLines[i]!;
            const prev = batchPreview.linePreviews[i]!;
            if (!prev.ok) continue;
            out.push({
              projectId,
              projectName,
              budgetLineId: formBudgetLineId,
              budgetLineLabel: boqLabel,
              siteLogId: formSiteLogId,
              siteLogLabel: logLabel,
              receiptNumber: formReceiptNumber.trim(),
              materialName: line.materialName.trim(),
              unit: line.unit.trim(),
              quantity: prev.quantity,
              unitCost: prev.unitCost,
              currency: formCurrency,
              supplierName: formSupplierName.trim(),
              supplierContact: formSupplierContact.trim(),
              deliveryDate: formDeliveryDate.trim(),
              status: formStatus,
              notes: formNotes.trim(),
            });
          }
          return out;
        };

        const mapEnqueueError = (reason: string): string => {
          if (reason === 'queue_full') {
            return t('teamwork.materials.queue.queueFull', {
              max: String(MAX_OFFLINE_MATERIAL_RECEIPTS),
            });
          }
          if (reason === 'too_large') {
            return t('teamwork.materials.queue.tooLarge');
          }
          return t('teamwork.materials.error.generic');
        };

        // Durable queue-first save when queueScope is available:
        // Persist all lines with stable idempotency keys BEFORE making any network call so
        // auto-lock, unmount, or mid-batch network drops can never lose unsent lines 2..n.
        if (queueScope) {
          const startEpoch = materialsQueue.epoch();
          const enqueued = await materialsQueue.enqueueBatch(
            queueScope,
            buildEnqueueInputs(),
            { crypto },
            { expectedEpoch: startEpoch, isScopeStillActive: isSessionScopeActive },
          );
          if (!enqueued.ok) {
            if (!canStillApply()) return;
            setFormError(mapEnqueueError(enqueued.reason));
            return;
          }

          if (canStillApply()) {
            setQueuedItems(enqueued.items.filter((i) => i.projectId === projectId));
          }

          if (isOfflineOrReadOnly) {
            if (!canStillApply()) return;
            setFormOpen(false);
            setFeedback({
              tone: 'info',
              text: t('teamwork.materials.queue.savedOffline', {
                count: String(enqueued.added.length),
              }),
            });
            return;
          }

          // Flush immediately while online; each line is removed as soon as the server confirms it.
          suppressingExternalReloadRef.current = true;
          let flushRes;
          try {
            flushRes = await flushMaterialReceiptsQueue({
              queue: materialsQueue,
              scope: queueScope,
              projectId,
              client,
              forceRetry: true,
              isScopeStillActive: isSessionScopeActive,
              onKernelError: (err) => onKernelErrorRef.current?.(err),
            });
          } finally {
            suppressingExternalReloadRef.current = false;
          }
          if (!canStillApply()) return;

          const projectRemaining = flushRes.items.filter((i) => i.projectId === projectId);
          queuedIdsRef.current = new Set(projectRemaining.map((i) => i.id));
          setQueuedItems(projectRemaining);
          if (flushRes.lastSummary) {
            setSummary(flushRes.lastSummary);
          }

          const addedIds = new Set(enqueued.added.map((entry) => entry.id));
          const remainingAdded = projectRemaining.filter((entry) => addedIds.has(entry.id));
          const syncedAddedCount = enqueued.added.length - remainingAdded.length;

          if (flushRes.syncedCount > 0) {
            queueFlushCooldownUntilRef.current = 0;
            if (flushRes.syncedReceipts.length === 1 && enqueued.added.length === 1) {
              const createdReceipt = flushRes.syncedReceipts[0]!;
              setItems((prev) => [
                createdReceipt,
                ...prev.filter((i) => i.id !== createdReceipt.id),
              ]);
            }
            void loadList({ isRefresh: true });
          }

          setFormOpen(false);

          if (remainingAdded.length === 0) {
            setFeedback({
              tone: 'info',
              text:
                enqueued.added.length > 1
                  ? t('teamwork.materials.feedback.createdBatch', {
                      count: String(enqueued.added.length),
                    })
                  : t('teamwork.materials.feedback.created'),
            });
          } else if (flushRes.stoppedReason === 'busy') {
            queueFlushCooldownUntilRef.current = Date.now() + 2_000;
            setFeedback({
              tone: 'info',
              text: t('teamwork.materials.queue.savedOffline', {
                count: String(remainingAdded.length),
              }),
            });
          } else if (flushRes.stoppedReason === 'mfa') {
            setNeedsMfa(true);
            setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
          } else if (flushRes.stoppedReason === 'offline') {
            setFeedback({
              tone: 'warn',
              text: t('teamwork.materials.queue.networkFallbackSaved', {
                count: String(remainingAdded.length),
              }),
            });
          } else if (syncedAddedCount > 0) {
            setFeedback({
              tone: 'warn',
              text: t('teamwork.materials.queue.syncPartial', {
                synced: String(syncedAddedCount),
                remaining: String(remainingAdded.length),
              }),
            });
          } else {
            const firstErrMsg = remainingAdded[0]?.lastErrorMessage?.trim();
            setFeedback({
              tone: 'danger',
              text: firstErrMsg || t('teamwork.materials.error.generic'),
            });
          }
          return;
        }

        // Offline without a hydrated queueScope cannot persist safely.
        if (isOfflineOrReadOnly) {
          setFormError(t('teamwork.materials.error.generic'));
          return;
        }

        // Fallback direct online path when queueScope is unavailable (e.g. unhydrated orgId).
        let createdCount = 0;
        let lastReceipt: MaterialReceiptItem | null = null;
        let lastSummary: MaterialReceiptSummary | null = null;
        const committedLineIds = new Set<string>();

        for (let i = 0; i < formLines.length; i += 1) {
          const line = formLines[i]!;
          const prev = batchPreview.linePreviews[i]!;
          if (!prev.ok) continue;

          const fingerprint = JSON.stringify({
            projectId,
            deliveryDate: formDeliveryDate.trim(),
            receiptNumber: formReceiptNumber.trim(),
            budgetLineId: formBudgetLineId,
            siteLogId: formSiteLogId,
            supplierName: formSupplierName.trim(),
            supplierContact: formSupplierContact.trim(),
            status: formStatus,
            notes: formNotes.trim(),
            currency: formCurrency,
            materialName: line.materialName.trim(),
            unit: line.unit.trim(),
            quantity: prev.quantity,
            unitCost: prev.unitCost,
          });
          const slotKey = `create:${line.id}`;
          const idemKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, fingerprint, crypto);

          const outcome = await createProjectMaterialReceiptOnServer({
            client,
            crypto,
            projectId,
            budgetLineId: formBudgetLineId,
            siteLogId: formSiteLogId,
            receiptNumber: formReceiptNumber.trim(),
            materialName: line.materialName.trim(),
            unit: line.unit.trim(),
            quantity: prev.quantity,
            unitCost: prev.unitCost,
            currency: formCurrency,
            supplierName: formSupplierName.trim(),
            supplierContact: formSupplierContact.trim(),
            deliveryDate: formDeliveryDate.trim(),
            status: formStatus,
            notes: formNotes.trim(),
            idempotencyKey: idemKey,
            isOffline: false,
            onKernelError: (err) => onKernelErrorRef.current?.(err),
          });

          if (!outcome.ok) {
            if (!canStillApply()) return;
            if (committedLineIds.size > 0) {
              setFormLines((prevLines) => prevLines.filter((item) => !committedLineIds.has(item.id)));
            }
            if (!shouldRetainMaterialIdempotencyKeyAfterError(outcome.kind, outcome.code)) {
              idempotencyStore.clear(idemScopeKey, slotKey);
            }
            if (outcome.kind === 'mfa') setNeedsMfa(true);
            setFormError(mapErrorToText(outcome));
            if (createdCount > 0) {
              void loadList({ isRefresh: true });
            }
            return;
          }

          if (!canStillApply()) return;

          idempotencyStore.clear(idemScopeKey, slotKey);
          committedLineIds.add(line.id);
          createdCount += 1;
          lastReceipt = outcome.value.receipt;
          lastSummary = outcome.value.summary;
        }

        if (lastSummary) setSummary(lastSummary);
        if (lastReceipt && createdCount === 1) {
          setItems((prev) => [lastReceipt, ...prev.filter((i) => i.id !== lastReceipt.id)]);
        }
        setFormOpen(false);
        setFeedback({
          tone: 'info',
          text:
            createdCount > 1
              ? t('teamwork.materials.feedback.createdBatch', { count: String(createdCount) })
              : t('teamwork.materials.feedback.created'),
        });
        void loadList({ isRefresh: true });
        return;
      }

      // Case 3: Editing existing server receipt (with expectedUpdatedAt concurrency check)
      if (formMode === 'edit' && editingReceiptId) {
        const line = formLines[0]!;
        const prev = batchPreview.linePreviews[0]!;
        if (!prev.ok) return;
        const existingReceipt =
          selectedDetail?.receipt.id === editingReceiptId
            ? selectedDetail.receipt
            : items.find((i) => i.id === editingReceiptId) ?? null;

        const budgetLineChanged = existingReceipt
          ? formBudgetLineId !== existingReceipt.budgetLineId
          : true;
        const siteLogChanged = existingReceipt
          ? formSiteLogId !== existingReceipt.siteLogId
          : true;

        const expectedAt = editExpectedUpdatedAt || existingReceipt?.updatedAt || '';
        const editFingerprint = JSON.stringify({
          receiptId: editingReceiptId,
          expectedUpdatedAt: expectedAt,
          budgetLineId: budgetLineChanged ? formBudgetLineId : undefined,
          siteLogId: siteLogChanged ? formSiteLogId : undefined,
          receiptNumber: formReceiptNumber.trim(),
          materialName: line.materialName.trim(),
          unit: line.unit.trim(),
          quantity: prev.quantity,
          unitCost: prev.unitCost,
          supplierName: formSupplierName.trim(),
          supplierContact: formSupplierContact.trim(),
          deliveryDate: formDeliveryDate.trim(),
          status: formStatus,
          notes: formNotes.trim(),
        });
        const editSlotKey = `update:${editingReceiptId}`;
        const editIdemKey = idempotencyStore.getOrCreate(
          idemScopeKey,
          editSlotKey,
          editFingerprint,
          crypto,
        );

        const outcome = await updateProjectMaterialReceiptOnServer({
          client,
          crypto,
          projectId,
          receiptId: editingReceiptId,
          expectedUpdatedAt: expectedAt,
          ...(budgetLineChanged ? { budgetLineId: formBudgetLineId } : {}),
          ...(siteLogChanged ? { siteLogId: formSiteLogId } : {}),
          receiptNumber: formReceiptNumber.trim(),
          materialName: line.materialName.trim(),
          unit: line.unit.trim(),
          quantity: prev.quantity,
          unitCost: prev.unitCost,
          supplierName: formSupplierName.trim(),
          supplierContact: formSupplierContact.trim(),
          deliveryDate: formDeliveryDate.trim(),
          status: formStatus,
          notes: formNotes.trim(),
          idempotencyKey: editIdemKey,
          isOffline: isOfflineOrReadOnly,
          onKernelError: (err) => onKernelErrorRef.current?.(err),
        });
        if (
          outcome.ok ||
          !shouldRetainMaterialIdempotencyKeyAfterError(outcome.kind, outcome.code)
        ) {
          idempotencyStore.clear(idemScopeKey, editSlotKey);
        }
        if (!canStillApply()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'stale' || outcome.kind === 'locked') {
            setFormStaleConflict(true);
          }
          if (outcome.kind === 'mfa') setNeedsMfa(true);
          setFormError(mapErrorToText(outcome));
          return;
        }
        // Invalidate any in-flight list query so stale responses cannot restore old amounts/summary,
        // apply the edited receipt locally right away, then refresh both list and detail cleanly.
        listFenceRef.current.invalidate();
        setLoadingList(false);
        setRefreshing(false);
        setLoadingMore(false);
        setItems((prevItems) =>
          applyDecidedReceiptToList(prevItems, outcome.value.receipt, statusFilter),
        );
        setSummary(outcome.value.summary);
        if (selectedDetail?.receipt.id === outcome.value.receipt.id) {
          setSelectedDetail({
            ...selectedDetail,
            receipt: outcome.value.receipt,
          });
        }
        setFormOpen(false);
        setFeedback({ tone: 'info', text: t('teamwork.materials.feedback.updated') });
        void loadList({ isRefresh: true });
        void loadDetail(outcome.value.receipt.id);
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  // Decide Receipt (Approve / Reject) with synchronous local cache lock
  const executeDecide = async () => {
    if (!decideSnapshot || !decideReceipt || !canMutate) return;
    const lockKey = `receipt:decide:${decideSnapshot.receiptId}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();
    setDecideError(null);
    setDecideStaleConflict(false);

    const guard = canRecordExpenseOnMaterialApproval(decideReceipt, boqLines);
    const effectiveRecordExpense =
      decideSnapshot.decision === 'approve' && guard.allowed && decideSnapshot.recordExpense;
    const fingerprint = JSON.stringify({
      receiptId: decideSnapshot.receiptId,
      expectedUpdatedAt: decideSnapshot.expectedUpdatedAt,
      decision: decideSnapshot.decision,
      recordExpense: effectiveRecordExpense,
      billable: effectiveRecordExpense && decideSnapshot.billable,
      incurredOn: decideSnapshot.incurredOn,
      notes: decideSnapshot.notes.trim(),
    });
    const slotKey = `decide:${decideSnapshot.receiptId}`;
    const idemKey = idempotencyStore.getOrCreate(idemScopeKey, slotKey, fingerprint, crypto);

    try {
      const outcome = await decideProjectMaterialReceiptOnServer({
        client,
        crypto,
        projectId,
        receiptId: decideSnapshot.receiptId,
        expectedUpdatedAt: decideSnapshot.expectedUpdatedAt,
        decision: decideSnapshot.decision,
        recordExpense: effectiveRecordExpense,
        billable: effectiveRecordExpense && decideSnapshot.billable,
        ...(effectiveRecordExpense && isValidLocalDateString(decideSnapshot.incurredOn)
          ? { incurredOn: decideSnapshot.incurredOn }
          : {}),
        notes: decideSnapshot.notes.trim(),
        idempotencyKey: idemKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainMaterialIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, slotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'stale' || outcome.kind === 'locked') {
          setDecideStaleConflict(true);
        }
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setDecideError(mapErrorToText(outcome));
        return;
      }

      // Invalidate any in-flight list and detail queries so stale responses cannot overwrite the
      // decided receipt or restore Edit/Approve/Delete buttons, apply local cache lock, then refresh.
      listFenceRef.current.invalidate();
      detailFenceRef.current.invalidate();
      setLoadingList(false);
      setRefreshing(false);
      setLoadingMore(false);
      setLoadingDetail(false);
      const lockedReceipt = outcome.value.receipt;
      setItems((prev) => applyDecidedReceiptToList(prev, lockedReceipt, statusFilter));
      setSummary(outcome.value.summary);
      setSelectedDetail((prev) =>
        prev && prev.receipt.id === lockedReceipt.id
          ? { ...prev, receipt: lockedReceipt }
          : prev,
      );
      setDecideOpen(false);
      setDecideSnapshot(null);
      setFeedback({
        tone: 'info',
        text:
          lockedReceipt.status === 'rejected'
            ? t('teamwork.materials.feedback.rejected')
            : outcome.value.expenseId
              ? t('teamwork.materials.feedback.approvedWithExpense')
              : t('teamwork.materials.feedback.approved'),
      });
      void loadList({ isRefresh: true });
      if (selectedId === lockedReceipt.id) {
        void loadDetail(lockedReceipt.id);
      }
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmDecideSubmit = () => {
    if (!decideSnapshot || !decideReceipt) return;
    if (
      decideSnapshot.decision === 'approve' &&
      decideSnapshot.recordExpense &&
      decideSnapshot.incurredOn.trim() &&
      !isValidLocalDateString(decideSnapshot.incurredOn)
    ) {
      setDecideError(t('teamwork.materials.error.dateInvalid'));
      return;
    }
    Alert.alert(
      t('teamwork.materials.decide.confirmAlertTitle'),
      decideSnapshot.decision === 'approve'
        ? t('teamwork.materials.decide.confirmAlertApproveBody', {
            name: decideReceipt.materialName,
            total: formatMoney(decideReceipt.totalAmount, decideReceipt.currency, locale),
          })
        : t('teamwork.materials.decide.confirmAlertRejectBody', {
            name: decideReceipt.materialName,
          }),
      [
        { text: t('teamwork.materials.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.materials.decide.confirmAlertProceed'),
          style: decideSnapshot.decision === 'reject' ? 'destructive' : 'default',
          onPress: () => void executeDecide(),
        },
      ],
    );
  };

  // Delete receipt (NEVER refetches deleted receipt via `get`)
  const executeDeleteReceipt = async (receipt: MaterialReceiptItem) => {
    if (!canDeleteMaterialReceipt(receipt, canMutate) || isOfflineOrReadOnly) return;
    const lockKey = `receipt:delete:${receipt.id}`;
    if (!actionLockRef.current.tryAcquire(lockKey)) return;
    syncBusyKeys();

    const delSlotKey = `delete:${receipt.id}`;
    const delIdemKey = idempotencyStore.getOrCreate(
      idemScopeKey,
      delSlotKey,
      JSON.stringify({ receiptId: receipt.id, expectedUpdatedAt: receipt.updatedAt }),
      crypto,
    );

    try {
      const outcome = await deleteProjectMaterialReceiptOnServer({
        client,
        crypto,
        projectId,
        receiptId: receipt.id,
        expectedUpdatedAt: receipt.updatedAt,
        idempotencyKey: delIdemKey,
        isOffline: isOfflineOrReadOnly,
        onKernelError: (err) => onKernelErrorRef.current?.(err),
      });
      if (
        outcome.ok ||
        !shouldRetainMaterialIdempotencyKeyAfterError(outcome.kind, outcome.code)
      ) {
        idempotencyStore.clear(idemScopeKey, delSlotKey);
      }
      if (!canStillApply()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'mfa') setNeedsMfa(true);
        setFeedback({ tone: 'danger', text: mapErrorToText(outcome) });
        if (outcome.kind === 'stale' || outcome.kind === 'locked') {
          void loadDetail(receipt.id);
          void loadList({ isRefresh: true });
        }
        return;
      }
      // Invalidate in-flight list/detail queries so stale responses cannot resurrect the deleted
      // receipt, remove synchronously without calling get(), then start a clean list refresh.
      listFenceRef.current.invalidate();
      detailFenceRef.current.invalidate();
      setLoadingList(false);
      setRefreshing(false);
      setLoadingMore(false);
      setItems((prev) => removeDeletedReceiptFromList(prev, receipt.id));
      setSummary(outcome.value.summary);
      if (selectedId === receipt.id) {
        setSelectedId(null);
        setSelectedDetail(null);
      }
      setFeedback({ tone: 'info', text: t('teamwork.materials.feedback.deleted') });
      void loadList({ isRefresh: true });
    } finally {
      actionLockRef.current.release(lockKey);
      syncBusyKeys();
    }
  };

  const confirmDeleteReceipt = (receipt: MaterialReceiptItem) => {
    Alert.alert(
      t('teamwork.materials.delete.title'),
      t('teamwork.materials.delete.body', { name: receipt.materialName }),
      [
        { text: t('teamwork.materials.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.materials.delete.confirm'),
          style: 'destructive',
          onPress: () => void executeDeleteReceipt(receipt),
        },
      ],
    );
  };

  const confirmDiscardQueued = (item: QueuedMaterialReceiptItem) => {
    if (!queueScope) return;
    Alert.alert(
      t('teamwork.materials.queue.discardTitle'),
      t('teamwork.materials.queue.discardBody', { name: item.materialName }),
      [
        { text: t('teamwork.materials.action.cancel'), style: 'cancel' },
        {
          text: t('teamwork.materials.queue.discardConfirm'),
          style: 'destructive',
          onPress: () => {
            const startEpoch = materialsQueue.epoch();
            suppressingExternalReloadRef.current = true;
            void materialsQueue
              .remove(queueScope, item.id, {
                expectedEpoch: startEpoch,
                isScopeStillActive: canStillApply,
              })
              .then((res) => {
                if (!canStillApply()) return;
                if (!res.ok) {
                  setFeedback({
                    tone: 'danger',
                    text: t('teamwork.materials.error.generic'),
                  });
                  return;
                }
                const nextProjectItems = res.items.filter((r) => r.projectId === projectId);
                queuedIdsRef.current = new Set(nextProjectItems.map((r) => r.id));
                setQueuedItems(nextProjectItems);
                setFeedback({ tone: 'info', text: t('teamwork.materials.queue.draftDiscarded') });
              })
              .finally(() => {
                suppressingExternalReloadRef.current = false;
              });
          },
        },
      ],
    );
  };

  const selectedBoqFilterLine = useMemo(() => {
    if (!boqFilterId) return null;
    const fromSummary = summary?.boqBreakdown.find((b) => b.budgetLineId === boqFilterId);
    if (fromSummary) return { code: fromSummary.code, name: fromSummary.name };
    const fromPicker = boqLines.find((b) => b.id === boqFilterId);
    return fromPicker ? { code: fromPicker.code, name: fromPicker.name } : null;
  }, [boqFilterId, summary, boqLines]);

  const activeReceiptForDetail: MaterialReceiptItem | null = useMemo(() => {
    if (!selectedId) return null;
    if (selectedDetail?.receipt.id === selectedId) return selectedDetail.receipt;
    return items.find((i) => i.id === selectedId) ?? null;
  }, [selectedId, selectedDetail, items]);

  const isFormSaving = Array.from(busyKeys).some((k) => k.startsWith('form:save:'));
  const isDeciding = decideSnapshot
    ? busyKeys.has(`receipt:decide:${decideSnapshot.receiptId}`)
    : false;

  const renderProgressBar = (pct: number, over: boolean, near: boolean) => (
    <View
      style={{
        height: 6,
        borderRadius: 3,
        backgroundColor: palette.border,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          height: 6,
          width: `${pct}%`,
          backgroundColor: over ? palette.danger : near ? palette.warning : palette.primary,
        }}
      />
    </View>
  );

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        style={styles.scrollContainer}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              if (isOfflineOrReadOnly) {
                onRetryConnection?.();
                return;
              }
              void loadList({ isRefresh: true });
              void loadPickers();
              if (selectedId) {
                void loadDetail(selectedId);
              }
              if (queuedItems.length > 0 && canMutate) {
                void handleFlushQueue({ forceRetry: true, silentIfEmpty: true });
              }
            }}
            tintColor={palette.primary}
          />
        }
      >
        {/* Top bar */}
        <View style={styles.row}>
          <SecondaryButton label={t('teamwork.materials.back')} onPress={onBack} />
          <View style={styles.actionsRow}>
            {queuedItems.length > 0 ? (
              <Badge
                label={t('teamwork.materials.queue.badge', {
                  count: String(queuedItems.length),
                })}
                tone="warn"
              />
            ) : null}
            {!isOfflineOrReadOnly ? (
              <SecondaryButton
                label={t('teamwork.materials.refresh')}
                disabled={refreshing || loadingList}
                onPress={() => {
                  void loadList({ isRefresh: true });
                  void loadPickers();
                  if (selectedId) {
                    void loadDetail(selectedId);
                  }
                }}
              />
            ) : null}
          </View>
        </View>

        <Title>{t('teamwork.materials.title')}</Title>
        <Body tone="muted">{projectName}</Body>

        {/* Status / RBAC / Offline / Currency Banners */}
        {!isManagerRole && !accessRestricted ? (
          <Banner tone="info">
            <Body tone="muted">
              {t('teamwork.materials.readOnlyMemberBanner', { gm: gmName })}
            </Body>
          </Banner>
        ) : null}

        {accessRestricted ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.materials.restrictedBanner')}</Body>
          </Banner>
        ) : null}

        {isArchived ? (
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.materials.archivedBanner')}</Body>
          </Banner>
        ) : null}

        {isOfflineOrReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">
              {canMutate
                ? t('teamwork.materials.offlineBanner')
                : t('teamwork.materials.offlineBannerReadOnly')}
            </Body>
            {onRetryConnection ? (
              <SecondaryButton
                label={t('teamwork.materials.retryConnection')}
                onPress={onRetryConnection}
              />
            ) : null}
          </Banner>
        ) : null}

        {resolvedProjectCurrency === null && effectiveProjectCurrencyInput ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('teamwork.materials.unsupportedCurrencyBanner', {
                currency: effectiveProjectCurrencyInput,
              })}
            </Body>
          </Banner>
        ) : null}

        {needsMfa ? (
          <Banner tone="danger">
            <Body tone="danger">{t('stepUp.kernel')}</Body>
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

        {/* Manager primary action: Create receipt (works both online & offline via queue) */}
        {canMutate && (isProjectCurrencyKnown || !effectiveProjectCurrencyInput) ? (
          <PrimaryButton
            label={t('teamwork.materials.action.newReceipt')}
            onPress={openCreateModal}
          />
        ) : null}

        {/* Persistent Offline Field Queue Section (always visible for own drafts so users can discard even if archived/demoted) */}
        {queuedItems.length > 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.warning },
            ]}
          >
            <View style={styles.row}>
              <SectionHeading>
                {t('teamwork.materials.queue.heading', { count: String(queuedItems.length) })}
              </SectionHeading>
              <Badge
                label={t('teamwork.materials.queue.badge', { count: String(queuedItems.length) })}
                tone="warn"
              />
            </View>
            <Body tone="muted">{t('teamwork.materials.queue.subtitle')}</Body>

            <PrimaryButton
              label={
                syncingQueue
                  ? t('teamwork.materials.queue.syncing')
                  : t('teamwork.materials.queue.syncNow', { count: String(queuedItems.length) })
              }
              busy={syncingQueue}
              disabled={
                syncingQueue ||
                isOfflineOrReadOnly ||
                !canMutate ||
                !queuedItems.some((item) => !isMaterialQueueIdempotencyExpired(item))
              }
              onPress={() => void handleFlushQueue({ forceRetry: true })}
            />

            <View style={{ gap: 8 }}>
              {queuedItems.map((queued) => (
                <View
                  key={queued.id}
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {queued.materialName}
                    </Text>
                    <Badge
                      label={t(
                        queued.syncStatus === 'failed'
                          ? 'teamwork.materials.queue.status.failed'
                          : queued.syncStatus === 'syncing'
                            ? 'teamwork.materials.queue.status.syncing'
                            : 'teamwork.materials.queue.status.pending',
                      )}
                      tone={queued.syncStatus === 'failed' ? 'danger' : 'warn'}
                    />
                  </View>

                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {`${t('teamwork.materials.card.qtyLine', {
                      qty: formatMaterialQuantityTrimmed(queued.quantity),
                      unit: queued.unit,
                      unitCost: formatMoney(queued.unitCost, queued.currency, locale),
                    })} = ${formatMoney(queued.totalAmount, queued.currency, locale)}`}
                  </Text>

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.materials.card.deliveryDate', {
                      date: formatDateShort(queued.deliveryDate, locale),
                    })}
                    {queued.supplierName ? ` · ${queued.supplierName}` : ''}
                  </Text>

                  {queued.attempts > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.materials.queue.attemptsMeta', {
                        attempts: String(queued.attempts),
                      })}
                      {queued.lastErrorMessage ? ` · ${queued.lastErrorMessage}` : ''}
                    </Text>
                  ) : null}

                  {queued.lastErrorCode === 'IDEMPOTENCY_EXPIRED' ||
                  isMaterialQueueIdempotencyExpired(queued) ? (
                    <Text style={[styles.meta, { color: palette.danger }]}>
                      {t('teamwork.materials.queue.idempotencyExpiredHint')}
                    </Text>
                  ) : queued.outcomeUnknown ? (
                    <Text style={[styles.meta, { color: palette.warning }]}>
                      {t('teamwork.materials.queue.outcomeUnknownHint')}
                    </Text>
                  ) : null}

                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('teamwork.materials.queue.editBtn')}
                      disabled={
                        syncingQueue ||
                        !canMutate ||
                        queued.syncStatus === 'syncing' ||
                        queued.outcomeUnknown
                      }
                      onPress={() => openEditQueuedModal(queued)}
                    />
                    <DangerButton
                      label={t('teamwork.materials.queue.discardBtn')}
                      disabled={syncingQueue || queued.syncStatus === 'syncing'}
                      onPress={() => confirmDiscardQueued(queued)}
                    />
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {/* Detail View vs List + KPIs View */}
        {selectedId && activeReceiptForDetail ? (
          <View style={{ gap: 12 }}>
            <View style={styles.row}>
              <SecondaryButton
                label={t('teamwork.materials.detail.backToList')}
                onPress={() => {
                  detailFenceRef.current.invalidate();
                  setSelectedId(null);
                  setSelectedDetail(null);
                  setDetailError(null);
                }}
              />
            </View>

            {loadingDetail ? <ActivityIndicator color={palette.primary} /> : null}
            {detailError ? (
              <Banner tone="danger">
                <Body tone="danger">{detailError}</Body>
              </Banner>
            ) : null}

            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <View style={styles.row}>
                <SectionHeading>{activeReceiptForDetail.materialName}</SectionHeading>
                <Badge
                  label={t(materialReceiptStatusLabelKey(activeReceiptForDetail.status))}
                  tone={materialReceiptStatusTone(activeReceiptForDetail.status)}
                />
              </View>

              <View style={styles.actionsRow}>
                {isMaterialReceiptLocked(activeReceiptForDetail) ? (
                  <Badge label={t('teamwork.materials.card.lockedBadge')} tone="info" />
                ) : null}
                {activeReceiptForDetail.expenseId ? (
                  <Badge label={t('teamwork.materials.card.expenseRecorded')} tone="success" />
                ) : null}
                {isMaterialReceiptBudgetLineArchived(activeReceiptForDetail, boqLines) &&
                activeReceiptForDetail.budgetLineCode ? (
                  <Badge
                    label={t('teamwork.materials.detail.boqArchivedWarning', {
                      code: activeReceiptForDetail.budgetLineCode,
                    })}
                    tone="danger"
                  />
                ) : null}
              </View>

              <Text style={[styles.amount, { color: palette.primary }]}>
                {t('teamwork.materials.detail.totalAmount', {
                  amount: formatMoney(
                    activeReceiptForDetail.totalAmount,
                    activeReceiptForDetail.currency,
                    locale,
                  ),
                })}
              </Text>

              <Text style={[styles.body, { color: palette.text }]}>
                {t('teamwork.materials.detail.quantity', {
                  qty: formatMaterialQuantityTrimmed(activeReceiptForDetail.quantity),
                  unit: activeReceiptForDetail.unit,
                })}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.detail.unitCost', {
                  amount: formatMoney(
                    activeReceiptForDetail.unitCost,
                    activeReceiptForDetail.currency,
                    locale,
                  ),
                })}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.materials.detail.deliveryDate', {
                  date: formatDateShort(activeReceiptForDetail.deliveryDate, locale),
                })}
              </Text>
              {activeReceiptForDetail.receiptNumber ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.card.receiptNumber', {
                    num: activeReceiptForDetail.receiptNumber,
                  })}
                </Text>
              ) : null}
              {activeReceiptForDetail.supplierName ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.detail.supplierName', {
                    name: activeReceiptForDetail.supplierName,
                  })}
                </Text>
              ) : null}
              {activeReceiptForDetail.supplierContact ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.detail.supplierContact', {
                    contact: activeReceiptForDetail.supplierContact,
                  })}
                </Text>
              ) : null}

              {activeReceiptForDetail.budgetLineCode ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('teamwork.materials.detail.boqLinked', {
                    code: activeReceiptForDetail.budgetLineCode,
                    name: activeReceiptForDetail.budgetLineName ?? '',
                  })}
                </Text>
              ) : (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.card.boqUnallocated')}
                </Text>
              )}

              {activeReceiptForDetail.siteLogId && activeReceiptForDetail.siteLogTitle ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.background, borderColor: palette.border, padding: 12 },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.materials.detail.siteLogTitle', {
                      title: activeReceiptForDetail.siteLogTitle,
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.materials.detail.siteLogMeta', {
                      date: activeReceiptForDetail.siteLogDate
                        ? formatDateShort(activeReceiptForDetail.siteLogDate, locale)
                        : '',
                      photos: String(activeReceiptForDetail.siteLogPhotoCount),
                    })}
                  </Text>
                </View>
              ) : (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.card.siteLogNoLink')}
                </Text>
              )}

              {activeReceiptForDetail.notes ? (
                <View style={{ gap: 2 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.materials.detail.notesLabel')}
                  </Text>
                  <Body tone="muted">{activeReceiptForDetail.notes}</Body>
                </View>
              ) : null}

              {activeReceiptForDetail.decidedAt ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.detail.decidedBy', {
                    name: activeReceiptForDetail.decidedByName ?? '-',
                    time: formatDateTimeShort(activeReceiptForDetail.decidedAt, locale),
                  })}
                </Text>
              ) : null}

              {isMaterialReceiptLocked(activeReceiptForDetail) ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.detail.lockedHint')}
                </Text>
              ) : canMutate ? (
                <View style={styles.actionsRow}>
                  {canDecideMaterialReceipt(activeReceiptForDetail, canMutate) ? (
                    <PrimaryButton
                      label={t('teamwork.materials.action.decideReceipt')}
                      disabled={isOfflineOrReadOnly}
                      onPress={() => {
                        setDecideTargetId(activeReceiptForDetail.id);
                        setDecideSnapshot(
                          createDecideMaterialReceiptSnapshot({
                            receipt: activeReceiptForDetail,
                            budgetLines: boqLines,
                            todayIso,
                          }),
                        );
                        setDecideWaitingReload(false);
                        setDecideError(null);
                        setDecideStaleConflict(false);
                        setDecideOpen(true);
                      }}
                    />
                  ) : null}
                  {canEditMaterialReceipt(activeReceiptForDetail, canMutate) ? (
                    <SecondaryButton
                      label={t('teamwork.materials.action.editReceipt')}
                      disabled={isOfflineOrReadOnly}
                      onPress={() => openEditReceiptModal(activeReceiptForDetail)}
                    />
                  ) : null}
                  {canDeleteMaterialReceipt(activeReceiptForDetail, canMutate) ? (
                    <DangerButton
                      label={t('teamwork.materials.action.deleteReceipt')}
                      disabled={
                        isOfflineOrReadOnly ||
                        busyKeys.has(`receipt:delete:${activeReceiptForDetail.id}`)
                      }
                      busy={busyKeys.has(`receipt:delete:${activeReceiptForDetail.id}`)}
                      onPress={() => confirmDeleteReceipt(activeReceiptForDetail)}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        ) : !accessRestricted ? (
          <View style={{ gap: 12 }}>
            {/* KPI Summary */}
            {summary ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <SectionHeading>{t('teamwork.materials.kpi.heading')}</SectionHeading>

                <View style={styles.row}>
                  <View style={{ flex: 1, minWidth: 140 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.materials.kpi.approvedSpend')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.success }]}>
                      {formatMoney(summary.approvedSpend, summary.currency, locale)}
                    </Text>
                  </View>
                  <View style={{ flex: 1, minWidth: 140 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.materials.kpi.pendingSpend')}
                    </Text>
                    <Text style={[styles.amount, { color: palette.warning }]}>
                      {formatMoney(summary.pendingSpend, summary.currency, locale)}
                    </Text>
                  </View>
                </View>

                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('teamwork.materials.kpi.receiptCounts', {
                    total: String(summary.receiptCount),
                    draft: String(summary.draftCount),
                    submitted: String(summary.submittedCount),
                    approved: String(summary.approvedCount),
                    rejected: String(summary.rejectedCount),
                  })}
                </Text>

                {isPositiveDecimalAmount(summary.unallocatedApprovedSpend) ||
                isPositiveDecimalAmount(summary.unallocatedPendingSpend) ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.materials.kpi.unallocatedSpend', {
                      approved: formatMoney(
                        summary.unallocatedApprovedSpend,
                        summary.currency,
                        locale,
                      ),
                      pending: formatMoney(
                        summary.unallocatedPendingSpend,
                        summary.currency,
                        locale,
                      ),
                    })}
                  </Text>
                ) : null}

                {summary.overrunBoqLineCount > 0 ? (
                  <Badge
                    label={t('teamwork.materials.kpi.overrunCount', {
                      count: String(summary.overrunBoqLineCount),
                    })}
                    tone="danger"
                  />
                ) : null}
              </View>
            ) : null}

            {/* BOQ Consumption Variance Cards */}
            {summary && summary.boqBreakdown.length > 0 ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <SectionHeading>
                  {t('teamwork.materials.boq.heading', {
                    count: String(summary.boqBreakdown.length),
                  })}
                </SectionHeading>
                <View style={{ gap: 8 }}>
                  {summary.boqBreakdown.map((boq) => {
                    const pct = computeBoqUtilizationBarPct(boq.utilizationPercent);
                    const near = isBoqNearBudget(boq.utilizationPercent, boq.overrun);
                    const varianceNeg = isBoqVarianceNegative(boq.varianceAmount);
                    const isSelectedFilter = boqFilterId === boq.budgetLineId;
                    return (
                      <Pressable
                        key={boq.budgetLineId}
                        accessibilityRole="button"
                        accessibilityLabel={t('teamwork.materials.boq.filterA11y', {
                          code: boq.code,
                          name: boq.name,
                        })}
                        onPress={() =>
                          setBoqFilterId((prev) =>
                            prev === boq.budgetLineId ? null : boq.budgetLineId,
                          )
                        }
                        style={[
                          styles.card,
                          {
                            minHeight: 48,
                            padding: 12,
                            backgroundColor: palette.background,
                            borderColor: isSelectedFilter
                              ? palette.primary
                              : boq.overrun
                                ? palette.danger
                                : palette.border,
                          },
                        ]}
                      >
                        <View style={styles.row}>
                          <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                            {`[${boq.code}] ${boq.name}`}
                          </Text>
                          {boq.overrun ? (
                            <Badge
                              label={t('teamwork.materials.boq.badgeOverBudget')}
                              tone="danger"
                            />
                          ) : near ? (
                            <Badge
                              label={t('teamwork.materials.boq.badgeNearBudget')}
                              tone="warn"
                            />
                          ) : (
                            <Badge
                              label={t('teamwork.materials.boq.badgeHealthy')}
                              tone="success"
                            />
                          )}
                        </View>

                        {boq.status === 'archived' ? (
                          <Badge
                            label={t('teamwork.materials.boq.badgeArchived')}
                            tone="danger"
                          />
                        ) : null}

                        {renderProgressBar(pct, boq.overrun, near)}

                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.materials.boq.utilization', { pct: boq.utilizationPercent })}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {`${t('teamwork.materials.boq.planned', {
                            amount: formatMoney(boq.revisedAmount, summary.currency, locale),
                          })} · ${t('teamwork.materials.boq.approved', {
                            amount: formatMoney(boq.approvedSpend, summary.currency, locale),
                          })}`}
                        </Text>
                        <Text
                          style={[
                            styles.meta,
                            { color: varianceNeg ? palette.danger : palette.muted },
                          ]}
                        >
                          {`${t('teamwork.materials.boq.pending', {
                            amount: formatMoney(boq.pendingSpend, summary.currency, locale),
                          })} · ${t('teamwork.materials.boq.variance', {
                            amount: formatMoney(boq.varianceAmount, summary.currency, locale),
                          })}`}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* Filters & Search */}
            <View style={{ gap: 8 }}>
              <View style={styles.actionsRow}>
                {MATERIAL_RECEIPT_STATUS_FILTERS.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={
                      st === 'all'
                        ? t('teamwork.materials.filter.all')
                        : t(materialReceiptStatusLabelKey(st))
                    }
                    selected={statusFilter === st}
                    onPress={() => setStatusFilter(st)}
                  />
                ))}
              </View>

              {selectedBoqFilterLine ? (
                <View style={styles.row}>
                  <Badge
                    label={t('teamwork.materials.boq.filterActive', {
                      code: selectedBoqFilterLine.code,
                    })}
                    tone="info"
                  />
                  <SecondaryButton
                    label={t('teamwork.materials.boq.clearFilter')}
                    onPress={() => setBoqFilterId(null)}
                  />
                </View>
              ) : null}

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
                  placeholder={t('teamwork.materials.searchPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('teamwork.materials.searchA11y')}
                  maxLength={MATERIAL_RECEIPT_SEARCH_MAX}
                />
                {searchInput.length > 0 ? (
                  <SecondaryButton
                    label={t('teamwork.materials.searchClear')}
                    onPress={() => setSearchInput('')}
                  />
                ) : null}
              </View>
            </View>

            {/* Receipts List */}
            {listError ? (
              <Banner tone="danger">
                <Body tone="danger">{listError}</Body>
                {!isOfflineOrReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.materials.refresh')}
                    onPress={() => void loadList()}
                  />
                ) : null}
              </Banner>
            ) : null}

            {loadingList && items.length === 0 ? (
              <View style={{ alignItems: 'center', paddingVertical: 24, gap: 8 }}>
                <ActivityIndicator color={palette.primary} />
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.materials.loading')}
                </Text>
              </View>
            ) : items.length === 0 ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('teamwork.materials.emptyTitle')}
                </Text>
                <Body tone="muted">
                  {statusFilter !== 'all' || boqFilterId || debouncedSearch
                    ? t('teamwork.materials.emptyFilter')
                    : t('teamwork.materials.emptyBody')}
                </Body>
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                <SectionHeading>
                  {t('teamwork.materials.listHeading', { count: String(items.length) })}
                </SectionHeading>
                {items.map((receipt) => (
                  <Pressable
                    key={receipt.id}
                    accessibilityRole="button"
                    accessibilityLabel={t('teamwork.materials.card.selectA11y', {
                      name: receipt.materialName,
                    })}
                    onPress={() => {
                      setSelectedId(receipt.id);
                      setSelectedDetail(null);
                      void loadDetail(receipt.id);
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
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                        {receipt.materialName}
                      </Text>
                      <Badge
                        label={t(materialReceiptStatusLabelKey(receipt.status))}
                        tone={materialReceiptStatusTone(receipt.status)}
                      />
                    </View>

                    <Text style={[styles.amount, { color: palette.primary }]}>
                      {formatMoney(receipt.totalAmount, receipt.currency, locale)}
                    </Text>

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.materials.card.qtyLine', {
                        qty: formatMaterialQuantityTrimmed(receipt.quantity),
                        unit: receipt.unit,
                        unitCost: formatMoney(receipt.unitCost, receipt.currency, locale),
                      })}
                    </Text>

                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('teamwork.materials.card.deliveryDate', {
                          date: formatDateShort(receipt.deliveryDate, locale),
                        })}
                      </Text>
                      {receipt.supplierName ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.materials.card.supplier', { name: receipt.supplierName })}
                        </Text>
                      ) : null}
                    </View>

                    <View style={styles.actionsRow}>
                      {receipt.receiptNumber ? (
                        <Badge label={receipt.receiptNumber} tone="info" />
                      ) : null}
                      {receipt.budgetLineCode ? (
                        <Badge
                          label={t('teamwork.materials.card.boqLine', {
                            code: receipt.budgetLineCode,
                            name: receipt.budgetLineName ?? '',
                          })}
                          tone={receipt.budgetLineStatus === 'archived' ? 'danger' : 'info'}
                        />
                      ) : (
                        <Badge label={t('teamwork.materials.card.boqUnallocated')} tone="warn" />
                      )}
                      {receipt.siteLogId && receipt.siteLogDate ? (
                        <Badge
                          label={t('teamwork.materials.card.siteLogBadge', {
                            date: formatDateShort(receipt.siteLogDate, locale),
                            photos: String(receipt.siteLogPhotoCount),
                          })}
                          tone="info"
                        />
                      ) : null}
                      {receipt.expenseId ? (
                        <Badge
                          label={t('teamwork.materials.card.expenseRecorded')}
                          tone="success"
                        />
                      ) : null}
                      {isMaterialReceiptLocked(receipt) ? (
                        <Badge label={t('teamwork.materials.card.lockedBadge')} tone="info" />
                      ) : null}
                    </View>
                  </Pressable>
                ))}

                {nextCursor ? (
                  <SecondaryButton
                    label={
                      loadingMore
                        ? t('teamwork.materials.loadingMore')
                        : t('teamwork.materials.loadMore')
                    }
                    busy={loadingMore}
                    disabled={loadingMore || isOfflineOrReadOnly}
                    onPress={() => void handleLoadMore()}
                  />
                ) : null}
              </View>
            )}
          </View>
        ) : null}

        {/* Click-Only Metered @Vy Material Audit Advisor (renders only for managers) */}
        <MaterialReceiptsAdvisorCard
          client={client}
          projectId={projectId}
          scopeKey={scopeKey}
          selectedDetail={selectedDetail}
          canManage={isManagerRole}
          isArchived={isArchived}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          locale={locale}
          gmName={gmName}
          crypto={crypto}
          idempotencyStore={idempotencyStore}
          sharePort={sharePort}
          isScopeStillActive={canStillApply}
          onNeedsMfa={() => setNeedsMfa(true)}
          onKernelError={onKernelError}
          onReload={() => {
            void loadList({ isRefresh: true });
            if (selectedId) void loadDetail(selectedId);
          }}
        />
      </ScrollView>

      {/* Multi-line Create / Single Edit / Queued Draft Edit Modal */}
      <Modal
        visible={formOpen}
        animationType="slide"
        onRequestClose={() => {
          if (!isFormSaving) setFormOpen(false);
        }}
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
                <Title>
                  {formMode === 'edit'
                    ? t('teamwork.materials.form.editTitle')
                    : formMode === 'edit-queued'
                      ? t('teamwork.materials.form.editQueuedTitle')
                      : t('teamwork.materials.form.createTitle')}
                </Title>
                <SecondaryButton
                  label={t('teamwork.materials.action.cancel')}
                  disabled={isFormSaving}
                  onPress={() => setFormOpen(false)}
                />
              </View>

              {formStaleConflict ? (
                <Banner tone="danger">
                  <Body tone="danger">{formError ?? t('teamwork.materials.error.staleReceipt')}</Body>
                  <SecondaryButton
                    label={t('teamwork.materials.action.reloadLatest')}
                    onPress={() => {
                      setEditWaitingReload(true);
                      if (editingReceiptId) void loadDetail(editingReceiptId);
                      void loadList({ isRefresh: true });
                    }}
                  />
                </Banner>
              ) : formError ? (
                <Banner tone="danger">
                  <Body tone="danger">{formError}</Body>
                </Banner>
              ) : null}

              <SectionHeading>{t('teamwork.materials.form.headerSection')}</SectionHeading>

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.deliveryDateLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, backgroundColor: palette.surface },
                ]}
                value={formDeliveryDate}
                onChangeText={setFormDeliveryDate}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={palette.muted}
                accessibilityLabel={t('teamwork.materials.form.deliveryDateLabel')}
              />

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.receiptNumberLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, backgroundColor: palette.surface },
                ]}
                value={formReceiptNumber}
                onChangeText={setFormReceiptNumber}
                placeholder={t('teamwork.materials.form.receiptNumberPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MATERIAL_RECEIPT_NUMBER_MAX}
                accessibilityLabel={t('teamwork.materials.form.receiptNumberLabel')}
              />

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.statusLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {MATERIAL_RECEIPT_EDITABLE_STATUSES.map((st) => (
                  <ChoiceChip
                    key={st}
                    label={t(materialReceiptStatusLabelKey(st))}
                    selected={formStatus === st}
                    onPress={() => setFormStatus(st)}
                  />
                ))}
              </View>

              {showCurrencyPickerInForm ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('teamwork.materials.form.currencyLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {(['VND', 'USD'] as const).map((cur) => (
                      <ChoiceChip
                        key={cur}
                        label={cur}
                        selected={formCurrency === cur}
                        onPress={() => setFormCurrencyChoice(cur)}
                      />
                    ))}
                  </View>
                </View>
              ) : null}

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.supplierNameLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, backgroundColor: palette.surface },
                ]}
                value={formSupplierName}
                onChangeText={setFormSupplierName}
                placeholder={t('teamwork.materials.form.supplierNamePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MATERIAL_RECEIPT_SUPPLIER_NAME_MAX}
                accessibilityLabel={t('teamwork.materials.form.supplierNameLabel')}
              />

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.supplierContactLabel')}
              </Text>
              <TextInput
                style={[
                  styles.input,
                  { color: palette.text, borderColor: palette.border, backgroundColor: palette.surface },
                ]}
                value={formSupplierContact}
                onChangeText={setFormSupplierContact}
                placeholder={t('teamwork.materials.form.supplierContactPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX}
                accessibilityLabel={t('teamwork.materials.form.supplierContactLabel')}
              />

              {/* BOQ Budget Line Picker */}
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.budgetLineLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.materials.form.noBudgetLine')}
                  selected={formBudgetLineId === null}
                  onPress={() => setFormBudgetLineId(null)}
                />
                {boqLines
                  .filter(
                    (line) => line.status !== 'archived' || formBudgetLineId === line.id,
                  )
                  .map((line) => (
                    <ChoiceChip
                      key={line.id}
                      label={
                        line.status === 'archived'
                          ? t('teamwork.materials.form.archivedBudgetLineTag', {
                              code: line.code,
                              name: line.name,
                            })
                          : `[${line.code}] ${line.name}`
                      }
                      selected={formBudgetLineId === line.id}
                      onPress={() => setFormBudgetLineId(line.id)}
                    />
                  ))}
              </View>

              {/* Daily Site Log Evidence Picker */}
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.siteLogLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.materials.form.noSiteLog')}
                  selected={formSiteLogId === null}
                  onPress={() => setFormSiteLogId(null)}
                />
                {mergedSiteLogs.slice(0, 12).map((log) => (
                  <ChoiceChip
                    key={log.id}
                    label={t('teamwork.materials.form.siteLogOption', {
                      date: formatDateShort(log.logDate, locale),
                      title: log.title,
                      photos: String(log.photoCount),
                    })}
                    selected={formSiteLogId === log.id}
                    onPress={() => setFormSiteLogId(log.id)}
                  />
                ))}
              </View>

              {/* Material Line Items */}
              <View style={styles.row}>
                <SectionHeading>
                  {t('teamwork.materials.form.linesSection', {
                    count: String(formLines.length),
                  })}
                </SectionHeading>
                {formMode === 'create' ? (
                  <SecondaryButton
                    label={t('teamwork.materials.form.addLineBtn')}
                    disabled={isFormSaving || formLines.length >= 10}
                    onPress={() => {
                      lineSeqRef.current += 1;
                      setFormLines((prev) => [
                        ...prev,
                        makeBlankLineDraft(`line-${lineSeqRef.current}`),
                      ]);
                    }}
                  />
                ) : null}
              </View>

              {formLines.map((line, index) => {
                const linePrev = batchPreview.linePreviews[index];
                const updateLine = (patch: Partial<MaterialReceiptBatchLineDraft>) => {
                  setFormLines((prev) =>
                    prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
                  );
                };
                return (
                  <View
                    key={line.id}
                    style={[
                      styles.card,
                      { backgroundColor: palette.surface, borderColor: palette.border },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '700' }]}>
                        {t('teamwork.materials.form.lineHeading', { num: String(index + 1) })}
                      </Text>
                      {formMode === 'create' && formLines.length > 1 ? (
                        <DangerButton
                          label={t('teamwork.materials.form.removeLineBtn')}
                          onPress={() =>
                            setFormLines((prev) => prev.filter((_, idx) => idx !== index))
                          }
                        />
                      ) : null}
                    </View>

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.materials.form.materialNameLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        { color: palette.text, borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                      value={line.materialName}
                      onChangeText={(text) => updateLine({ materialName: text })}
                      placeholder={t('teamwork.materials.form.materialNamePlaceholder')}
                      placeholderTextColor={palette.muted}
                      maxLength={MATERIAL_RECEIPT_MATERIAL_NAME_MAX}
                      accessibilityLabel={t('teamwork.materials.form.materialNameLabel')}
                    />

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.materials.form.unitLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        { color: palette.text, borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                      value={line.unit}
                      onChangeText={(text) => updateLine({ unit: text })}
                      placeholder={t('teamwork.materials.form.unitPlaceholder')}
                      placeholderTextColor={palette.muted}
                      maxLength={MATERIAL_RECEIPT_UNIT_MAX}
                      accessibilityLabel={t('teamwork.materials.form.unitLabel')}
                    />

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.materials.form.quantityLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        { color: palette.text, borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                      value={line.quantity}
                      onChangeText={(text) => updateLine({ quantity: text })}
                      placeholder={t('teamwork.materials.form.quantityPlaceholder')}
                      placeholderTextColor={palette.muted}
                      keyboardType="decimal-pad"
                      accessibilityLabel={t('teamwork.materials.form.quantityLabel')}
                    />

                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('teamwork.materials.form.unitCostLabel', {
                        currency: formCurrency,
                      })}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        { color: palette.text, borderColor: palette.border, backgroundColor: palette.background },
                      ]}
                      value={line.unitCost}
                      onChangeText={(text) => updateLine({ unitCost: text })}
                      placeholder={t('teamwork.materials.form.unitCostPlaceholder')}
                      placeholderTextColor={palette.muted}
                      keyboardType="decimal-pad"
                      accessibilityLabel={t('teamwork.materials.form.unitCostLabel', {
                        currency: formCurrency,
                      })}
                    />

                    {linePrev && linePrev.ok ? (
                      <Text style={[styles.meta, { color: palette.primary, fontWeight: '700' }]}>
                        {t('teamwork.materials.form.lineTotalPreview', {
                          total: formatMoney(linePrev.totalAmount, formCurrency, locale),
                        })}
                      </Text>
                    ) : null}
                  </View>
                );
              })}

              {/* Exact Batch Total Preview */}
              {batchPreview.allValid ? (
                <View
                  style={[
                    styles.card,
                    { backgroundColor: palette.surface, borderColor: palette.primary },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.materials.form.batchTotalTitle', {
                      count: String(formLines.length),
                    })}
                  </Text>
                  <Text style={[styles.amount, { color: palette.primary }]}>
                    {formatMoney(batchPreview.totalAmount, formCurrency, locale)}
                  </Text>
                  {batchPreview.isZeroTotal ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.materials.form.zeroTotalHint')}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.materials.form.notesLabel')}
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
                value={formNotes}
                onChangeText={setFormNotes}
                placeholder={t('teamwork.materials.form.notesPlaceholder')}
                placeholderTextColor={palette.muted}
                multiline
                maxLength={MATERIAL_RECEIPT_NOTES_MAX}
                accessibilityLabel={t('teamwork.materials.form.notesLabel')}
              />

              <PrimaryButton
                label={
                  formMode === 'edit' || formMode === 'edit-queued'
                    ? t('teamwork.materials.action.save')
                    : isOfflineOrReadOnly
                      ? t('teamwork.materials.action.saveOffline')
                      : t('teamwork.materials.action.createOnline')
                }
                busy={isFormSaving}
                disabled={isFormSaving}
                onPress={() => void handleSaveForm()}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* Approve / Reject Decide Modal */}
      <Modal
        visible={decideOpen}
        animationType="slide"
        onRequestClose={() => {
          if (!isDeciding) setDecideOpen(false);
        }}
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
                <Title>{t('teamwork.materials.decide.title')}</Title>
                <SecondaryButton
                  label={t('teamwork.materials.action.cancel')}
                  disabled={isDeciding}
                  onPress={() => setDecideOpen(false)}
                />
              </View>

              <Banner tone="info">
                <Body tone="muted">{t('teamwork.materials.decide.humanApprovalNotice')}</Body>
              </Banner>

              {decideStaleConflict ? (
                <Banner tone="danger">
                  <Body tone="danger">
                    {decideError ?? t('teamwork.materials.error.staleReceipt')}
                  </Body>
                  <SecondaryButton
                    label={t('teamwork.materials.action.reloadLatest')}
                    onPress={() => {
                      setDecideWaitingReload(true);
                      if (decideTargetId) void loadDetail(decideTargetId);
                      void loadList({ isRefresh: true });
                    }}
                  />
                </Banner>
              ) : decideError ? (
                <Banner tone="danger">
                  <Body tone="danger">{decideError}</Body>
                </Banner>
              ) : null}

              {decideReceipt && decideSnapshot ? (
                <View style={{ gap: 12 }}>
                  <View
                    style={[
                      styles.card,
                      { backgroundColor: palette.surface, borderColor: palette.border },
                    ]}
                  >
                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                      {decideReceipt.materialName}
                    </Text>
                    <Text style={[styles.amount, { color: palette.primary }]}>
                      {formatMoney(decideReceipt.totalAmount, decideReceipt.currency, locale)}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.materials.card.qtyLine', {
                        qty: formatMaterialQuantityTrimmed(decideReceipt.quantity),
                        unit: decideReceipt.unit,
                        unitCost: formatMoney(
                          decideReceipt.unitCost,
                          decideReceipt.currency,
                          locale,
                        ),
                      })}
                    </Text>
                  </View>

                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('teamwork.materials.decide.approveTab')}
                      selected={decideSnapshot.decision === 'approve'}
                      disabled={isDeciding}
                      onPress={() =>
                        setDecideSnapshot((prev) =>
                          prev ? { ...prev, decision: 'approve' } : prev,
                        )
                      }
                    />
                    <ChoiceChip
                      label={t('teamwork.materials.decide.rejectTab')}
                      selected={decideSnapshot.decision === 'reject'}
                      disabled={isDeciding}
                      onPress={() =>
                        setDecideSnapshot((prev) =>
                          prev ? { ...prev, decision: 'reject' } : prev,
                        )
                      }
                    />
                  </View>

                  {decideSnapshot.decision === 'approve' ? (() => {
                    const expenseGuard = canRecordExpenseOnMaterialApproval(
                      decideReceipt,
                      boqLines,
                    );
                    const effectiveRecord = expenseGuard.allowed && decideSnapshot.recordExpense;
                    return (
                      <View
                        style={[
                          styles.card,
                          { backgroundColor: palette.surface, borderColor: palette.border },
                        ]}
                      >
                        <CheckboxRow
                          label={t('teamwork.materials.decide.recordExpenseLabel')}
                          checked={effectiveRecord}
                          disabled={!expenseGuard.allowed || isDeciding}
                          onToggle={() =>
                            setDecideSnapshot((prev) =>
                              prev ? { ...prev, recordExpense: !prev.recordExpense } : prev,
                            )
                          }
                        />

                        {!expenseGuard.allowed ? (
                          <Text style={[styles.meta, { color: palette.warning }]}>
                            {expenseGuard.reason === 'archivedBudgetLine'
                              ? t('teamwork.materials.decide.recordExpenseBoqArchivedHint', {
                                  code: decideReceipt.budgetLineCode ?? '-',
                                })
                              : t('teamwork.materials.decide.recordExpenseZeroHint')}
                          </Text>
                        ) : null}

                        {effectiveRecord ? (
                          <View style={{ gap: 8 }}>
                            <Text style={[styles.meta, { color: palette.text }]}>
                              {t('teamwork.materials.decide.incurredOnLabel')}
                            </Text>
                            <TextInput
                              style={[
                                styles.input,
                                {
                                  color: palette.text,
                                  borderColor: palette.border,
                                  backgroundColor: palette.background,
                                },
                              ]}
                              value={decideSnapshot.incurredOn}
                              onChangeText={(text) =>
                                setDecideSnapshot((prev) =>
                                  prev ? { ...prev, incurredOn: text } : prev,
                                )
                              }
                              placeholder="YYYY-MM-DD"
                              placeholderTextColor={palette.muted}
                              accessibilityLabel={t('teamwork.materials.decide.incurredOnLabel')}
                            />
                            <CheckboxRow
                              label={t('teamwork.materials.decide.billableLabel')}
                              checked={decideSnapshot.billable}
                              disabled={isDeciding}
                              onToggle={() =>
                                setDecideSnapshot((prev) =>
                                  prev ? { ...prev, billable: !prev.billable } : prev,
                                )
                              }
                            />
                          </View>
                        ) : null}
                      </View>
                    );
                  })() : (
                    <Banner tone="warn">
                      <Body tone="warning">{t('teamwork.materials.decide.rejectHint')}</Body>
                    </Banner>
                  )}

                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('teamwork.materials.decide.notesLabel')}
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
                    value={decideSnapshot.notes}
                    onChangeText={(text) =>
                      setDecideSnapshot((prev) => (prev ? { ...prev, notes: text } : prev))
                    }
                    placeholder={t('teamwork.materials.decide.notesPlaceholder')}
                    placeholderTextColor={palette.muted}
                    multiline
                    maxLength={MATERIAL_RECEIPT_NOTES_MAX}
                    accessibilityLabel={t('teamwork.materials.decide.notesLabel')}
                  />

                  {decideSnapshot.decision === 'reject' ? (
                    <DangerButton
                      label={t('teamwork.materials.decide.confirmRejectBtn')}
                      busy={isDeciding}
                      disabled={isDeciding || isOfflineOrReadOnly}
                      onPress={confirmDecideSubmit}
                    />
                  ) : (
                    <PrimaryButton
                      label={t('teamwork.materials.decide.confirmApproveBtn')}
                      busy={isDeciding}
                      disabled={isDeciding || isOfflineOrReadOnly}
                      onPress={confirmDecideSubmit}
                    />
                  )}
                </View>
              ) : null}
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
    </View>
  );
}
