// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Field Ops Sheet (Wave 37B Slice 2, issue #11749):
// Segmented tabs for Subcontractor Work Orders (R1 + on-demand @Vy audit),
// Cash Advances TK 141 (R1 + idempotent settlements & Finance handoffs),
// and Warehouse / Manual Project Materials (R2 StepUpGate protected issue & return).
// Works 100% with AI off; offline mode renders scoped Keychain-cached read-only snapshot and blocks writes.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { StepUpGate } from '../../auth/step-up.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import { stepUp as runtimeStepUp, t, teamworkBoqCache, teamworkFieldOpsCache } from '../../runtime.ts';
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
  formatMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type { TeamworkBoqCache } from './boq-cache.ts';
import {
  loadBoqPickerOptions,
  purgeBoqCacheOnError,
  type BoqPickerOption,
} from './boq-model.ts';
import type {
  CachedFieldOpsCashAdvance,
  CachedFieldOpsCurrency,
  CachedFieldOpsMaterial,
  CachedFieldOpsWorkOrder,
  CachedMaterialSourceKind,
  CachedProjectFieldOpsSnapshot,
  CachedWorkOrderVatRate,
  TeamworkFieldOpsCache,
} from './field-ops-cache.ts';
import {
  FIELD_OPS_EXPENSE_CATEGORIES,
  MAX_ADVANCE_PURPOSE_LEN,
  MAX_EXPENSE_NOTE_LEN,
  MAX_EXPENSE_TITLE_LEN,
  MAX_FIELD_OPS_NOTE_LEN,
  MAX_MATERIAL_CODE_LEN,
  MAX_MATERIAL_NAME_LEN,
  MAX_MATERIAL_UNIT_LEN,
  MAX_RECIPIENT_NAME_LEN,
  MAX_VENDOR_NAME_LEN,
  MAX_WORK_ORDER_DECISION_NOTE_LEN,
  WORK_ORDER_VAT_RATES,
  acceptWorkOrderOnServer,
  auditWorkOrderSubmissionOnServer,
  buildWorkOrderMismatchConfirmationKey,
  canAcceptWorkOrderWithDetailState,
  cashAdvanceProposalStatusLabelKey,
  cashAdvanceStatusLabelKey,
  cashAdvanceStatusTone,
  checkWorkOrderAmountMismatch,
  computeWorkOrderVatAndGross,
  createCashAdvanceOnServer,
  createFieldOpsActionLock,
  createWorkOrderDetailSeqFence,
  defaultMaterialSyncStockForReturnKind,
  formatMoneyInputPrefill,
  formatQuantityCompact,
  formatQuantityInputPrefill,
  isWorkOrderDetailAtLeastAsFresh,
  issueProjectMaterialOnServer,
  loadMaterialFinanceCatalogFromServer,
  loadProjectFieldOpsFromServer,
  loadWorkOrderDetailFromServer,
  materialSourceLabelKey,
  materialStatusLabelKey,
  materialStatusTone,
  mergePartialFieldOpsSnapshot,
  multiplyQtyByUnitCost,
  proposeFinanceCashAdvanceOnServer,
  proposeFinanceCashAdvanceSettlementOnServer,
  purgeFieldOpsCacheOnError,
  reconcileSnapshotWithLoadedWorkOrderDetails,
  recordCashAdvanceReturnOnServer,
  requestWorkOrderRevisionOnServer,
  reseedWorkOrderAcceptFormFromDetail,
  resolveEffectiveWorkOrderClaimedAmount,
  resolveEffectiveWorkOrderRoundNo,
  returnProjectMaterialOnServer,
  settleCashAdvanceExpenseOnServer,
  sharedFieldOpsIdempotencyStore,
  shouldRetainIdempotencyKeyAfterError,
  syncWorkOrderDetailIntoSnapshot,
  validateMaterialUnitCostInput,
  validatePositiveMoneyInput,
  validatePositiveQuantityInput,
  workOrderPayableLabelKey,
  workOrderStatusLabelKey,
  workOrderStatusTone,
  type FieldOpsActionOutcome,
  type FieldOpsClient,
  type FieldOpsExpenseCategory,
  type FieldOpsPaymentMethod,
  type FieldOpsTab,
  type MaterialFinanceCatalogApiResult,
  type MaterialReturnKind,
  type ScopedFieldOpsIdempotencyStore,
  type WorkOrderAcceptApiResult,
  type WorkOrderAuditSubmissionApiResult,
  type WorkOrderGetApiResult,
} from './field-ops-model.ts';
import { expenseCategoryLabelKey } from './manager-approvals-model.ts';

export interface ProjectFieldOpsTarget {
  projectId: string;
  projectName: string;
  canManage: boolean;
  canWrite: boolean;
}

export interface ProjectFieldOpsSheetProps {
  client: FieldOpsClient;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  canManageFallback: boolean;
  canWriteFallback: boolean;
  locale: Locale;
  todayIso: string;
  isOfflineOrReadOnly: boolean;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  stepUp?: StepUpGate;
  crypto?: RandomBytesPort;
  cache?: TeamworkFieldOpsCache;
  boqCache?: TeamworkBoqCache;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function mapValidationCodeToText(code: string | null): string {
  switch (code) {
    case 'INVALID_AMOUNT':
      return t('teamwork.fieldOps.validation.invalidAmount');
    case 'INVALID_UNIT_COST':
      return t('teamwork.fieldOps.validation.invalidUnitCost');
    case 'INVALID_QUANTITY':
      return t('teamwork.fieldOps.validation.invalidQuantity');
    case 'QUANTITY_EXCEEDS_NET':
      return t('teamwork.fieldOps.validation.quantityExceedsNet');
    case 'INVALID_DATE':
    case 'INVALID_DUE_DATE':
      return t('teamwork.fieldOps.validation.invalidDate');
    case 'INVALID_EXCHANGE_RATE':
      return t('teamwork.fieldOps.validation.invalidExchangeRate');
    case 'INVALID_ACCOUNT':
      return t('teamwork.fieldOps.validation.invalidAccount');
    case 'STOCK_ITEM_REQUIRED':
      return t('teamwork.fieldOps.validation.selectStockItem');
    case 'INVALID_DECISION_NOTE':
      return t('teamwork.fieldOps.wo.revisionNoteRequired');
    default:
      return t('teamwork.fieldOps.validation.requiredFields');
  }
}

function formatFallbackReasonLabel(
  reason: NonNullable<WorkOrderAcceptApiResult['financeFallbackReason']>,
): string {
  switch (reason) {
    case 'missing_vendor_party':
      return t('teamwork.fieldOps.wo.fallbackReason.missingVendorParty');
    case 'non_vnd_currency':
      return t('teamwork.fieldOps.wo.fallbackReason.nonVndCurrency');
    case 'finance_inactive':
      return t('teamwork.fieldOps.wo.fallbackReason.financeInactive');
    case 'books_unsupported':
      return t('teamwork.fieldOps.wo.fallbackReason.booksUnsupported');
    default:
      return t('teamwork.fieldOps.wo.fallbackReason.other');
  }
}

export function ProjectFieldOpsSheet(props: ProjectFieldOpsSheetProps) {
  const {
    client,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    canManageFallback,
    canWriteFallback,
    locale,
    todayIso,
    isOfflineOrReadOnly,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    stepUp = runtimeStepUp,
    crypto = deviceCrypto,
    cache = teamworkFieldOpsCache,
    boqCache = teamworkBoqCache,
    idempotencyStore = sharedFieldOpsIdempotencyStore,
    isScopeStillActive,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const [activeTab, setActiveTab] = useState<FieldOpsTab>('work-orders');
  const [snapshot, setSnapshot] = useState<CachedProjectFieldOpsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [partialWarning, setPartialWarning] = useState(false);
  const [loadFailedOffline, setLoadFailedOffline] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [boqOptions, setBoqOptions] = useState<BoqPickerOption[]>([]);

  // Work Order detail + forms
  const [expandedWoId, setExpandedWoId] = useState<string | null>(null);
  const [woDetailById, setWoDetailById] = useState<
    Record<string, WorkOrderGetApiResult['workOrder']>
  >({});
  const [loadingWoDetailIds, setLoadingWoDetailIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [woDetailErrorById, setWoDetailErrorById] = useState<Record<string, boolean>>({});
  const [woAuditById, setWoAuditById] = useState<
    Record<string, WorkOrderAuditSubmissionApiResult>
  >({});
  const [woAcceptAmount, setWoAcceptAmount] = useState('');
  const [woAcceptVat, setWoAcceptVat] = useState<CachedWorkOrderVatRate>('KCT');
  const [woAcceptCreatePayable, setWoAcceptCreatePayable] = useState(true);
  const [woCreateVendorIfMissing, setWoCreateVendorIfMissing] = useState(true);
  const [woAcceptBillable, setWoAcceptBillable] = useState(false);
  const [woAcceptBudgetLineId, setWoAcceptBudgetLineId] = useState<string | null>(null);
  const [woConfirmedMismatchKey, setWoConfirmedMismatchKey] = useState<string | null>(null);
  const [woDecisionNote, setWoDecisionNote] = useState('');

  // Cash Advance forms
  const [newCaOpen, setNewCaOpen] = useState(false);
  const [caRecipient, setCaRecipient] = useState('');
  const [caAmount, setCaAmount] = useState('');
  const [caDate, setCaDate] = useState(todayIso);
  const [caDueDate, setCaDueDate] = useState('');
  const [caPurpose, setCaPurpose] = useState('');
  const [caBudgetLineId, setCaBudgetLineId] = useState<string | null>(null);
  const [caNote, setCaNote] = useState('');
  const [expandedCaId, setExpandedCaId] = useState<string | null>(null);
  const [settleCat, setSettleCat] = useState<FieldOpsExpenseCategory>('contractor');
  const [settleTitle, setSettleTitle] = useState('');
  const [settleVendor, setSettleVendor] = useState('');
  const [settleDate, setSettleDate] = useState(todayIso);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleBillable, setSettleBillable] = useState(false);
  const [settleBudgetLineId, setSettleBudgetLineId] = useState<string | null>(null);
  const [settleNote, setSettleNote] = useState('');
  const [returnDate, setReturnDate] = useState(todayIso);
  const [returnAmount, setReturnAmount] = useState('');
  const [returnNote, setReturnNote] = useState('');
  const [caPayoutAccount, setCaPayoutAccount] = useState('1111');
  const [caExpenseAccount, setCaExpenseAccount] = useState('6422');
  const [caPaymentMethod, setCaPaymentMethod] = useState<FieldOpsPaymentMethod>('cash');
  const [caFxRate, setCaFxRate] = useState('');

  // Materials forms
  const [newMatOpen, setNewMatOpen] = useState(false);
  const [matSourceKind, setMatSourceKind] = useState<CachedMaterialSourceKind>('manual');
  const [matName, setMatName] = useState('');
  const [matCode, setMatCode] = useState('');
  const [matUnit, setMatUnit] = useState('');
  const [matQty, setMatQty] = useState('');
  const [matUnitCost, setMatUnitCost] = useState('');
  const [matDate, setMatDate] = useState(todayIso);
  const [matBudgetLineId, setMatBudgetLineId] = useState<string | null>(null);
  const [matNote, setMatNote] = useState('');
  const [matFxRate, setMatFxRate] = useState('');
  const [catalogSearch, setCatalogSearch] = useState('');
  const [catalog, setCatalog] = useState<MaterialFinanceCatalogApiResult | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [selectedStockItemId, setSelectedStockItemId] = useState<string | null>(null);
  const [selectedWarehouseId, setSelectedWarehouseId] = useState<string | null>(null);
  const [expandedMatId, setExpandedMatId] = useState<string | null>(null);
  const [matReturnKind, setMatReturnKind] = useState<MaterialReturnKind>('partial_return');
  const [matReturnDate, setMatReturnDate] = useState(todayIso);
  const [matReturnQty, setMatReturnQty] = useState('');
  const [matReturnNote, setMatReturnNote] = useState('');
  const [matSyncStock, setMatSyncStock] = useState(true);

  // Refs keep callbacks and latest state stable so parent re-renders never reset drafts or trigger refetch loops.
  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;
  const isOfflineRef = useRef(isOfflineOrReadOnly);
  isOfflineRef.current = isOfflineOrReadOnly;
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const snapshotRef = useRef<CachedProjectFieldOpsSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const expandedWoIdRef = useRef<string | null>(expandedWoId);
  expandedWoIdRef.current = expandedWoId;
  const woDetailByIdRef = useRef(woDetailById);
  woDetailByIdRef.current = woDetailById;
  const fetchWorkOrderDetailRef = useRef<(wo: CachedFieldOpsWorkOrder) => Promise<void>>(
    async () => {},
  );
  const woAcceptAmountRef = useRef(woAcceptAmount);
  woAcceptAmountRef.current = woAcceptAmount;
  const woAcceptVatRef = useRef(woAcceptVat);
  woAcceptVatRef.current = woAcceptVat;
  const woAcceptCreatePayableRef = useRef(woAcceptCreatePayable);
  woAcceptCreatePayableRef.current = woAcceptCreatePayable;
  const woCreateVendorIfMissingRef = useRef(woCreateVendorIfMissing);
  woCreateVendorIfMissingRef.current = woCreateVendorIfMissing;
  const woFormDirtyRef = useRef({
    amount: false,
    vatRate: false,
    createPayable: false,
    createVendorIfMissing: false,
    budgetLineId: false,
  });
  const expandedCaIdRef = useRef<string | null>(expandedCaId);
  expandedCaIdRef.current = expandedCaId;
  const settleBudgetLineDirtyRef = useRef(false);
  const expandedMatIdRef = useRef<string | null>(expandedMatId);
  expandedMatIdRef.current = expandedMatId;

  const lockRef = useRef(createFieldOpsActionLock());
  const woAcceptIncurredOnByIdRef = useRef<Map<string, string>>(new Map());
  const loadSeqRef = useRef(0);
  const woDetailSeqFenceRef = useRef(createWorkOrderDetailSeqFence());
  const woAuditSeqByIdRef = useRef<Map<string, number>>(new Map());
  const catalogSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const prevRefreshTokenRef = useRef(refreshToken);
  const prevOfflineRef = useRef(isOfflineOrReadOnly);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canStillApply = useCallback((expectedProjectId?: string): boolean => {
    if (!mountedRef.current) return false;
    if (expectedProjectId && activeProjectIdRef.current !== expectedProjectId) return false;
    const scopeCheck = isScopeStillActiveRef.current;
    if (scopeCheck && !scopeCheck()) return false;
    return true;
  }, []);

  const syncBusySet = useCallback(() => {
    setBusyKeys(lockRef.current.lockedKeys());
  }, []);

  const dispatchKernelError = useCallback((err: unknown) => {
    onKernelErrorRef.current?.(err);
  }, []);

  // Respect live server permissions once loaded; require both canManage and canWrite (archived projects have canWrite=false).
  const canManage = snapshot
    ? snapshot.canManage && snapshot.canWrite
    : canManageFallback && canWriteFallback;
  const financeEnabled = snapshot?.financeEnabled ?? false;
  const canDirectStockWrite = snapshot?.canDirectStockWrite ?? false;
  const projectCurrency: CachedFieldOpsCurrency = snapshot?.projectCurrency ?? 'VND';
  const effectiveBookCurrency = catalog?.bookCurrency ?? snapshot?.bookCurrency ?? 'VND';
  const effectiveReadOnly = isOfflineOrReadOnly || loadFailedOffline;
  const idempotencyScopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}|${projectId}`;

  const boqLineById = useMemo(() => {
    const map = new Map<string, BoqPickerOption>();
    for (const opt of boqOptions) {
      map.set(opt.id, opt);
    }
    return map;
  }, [boqOptions]);

  const selectableBoqLines = useMemo(
    () => boqOptions.filter((opt) => opt.status !== 'archived'),
    [boqOptions],
  );

  useEffect(() => {
    if (!canDirectStockWrite && matSourceKind === 'finance_stock') {
      setMatSourceKind('manual');
    }
  }, [canDirectStockWrite, matSourceKind]);

  const loadData = useCallback(
    async (opts?: { isRefresh?: boolean; preserveFeedback?: boolean }) => {
      const targetProjectId = projectId;
      const seq = (loadSeqRef.current += 1);
      if (opts?.isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      if (!opts?.preserveFeedback) {
        setFeedback(null);
      }
      setErrorText(null);
      setNeedsMfa(false);
      setPartialWarning(false);

      // 1. Hydrate scoped read-only cache first (best-effort so Keychain errors never block live fetches).
      let cachedProj: CachedProjectFieldOpsSnapshot | null = null;
      try {
        if (userId) {
          try {
            if (orgId) {
              cachedProj = await cache.loadProject({ serverUrl, orgId, userId }, targetProjectId);
            } else {
              const allCached = await cache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
              cachedProj = allCached?.projects.find((p) => p.projectId === targetProjectId) ?? null;
            }
          } catch {
            cachedProj = null;
          }
          if (canStillApply(targetProjectId) && loadSeqRef.current === seq && cachedProj) {
            setSnapshot((prev) => prev ?? cachedProj);
          }
        }

        if (isOfflineRef.current) {
          const offlineBoq = await loadBoqPickerOptions({
            client,
            cache: boqCache,
            cacheScope: orgId && userId ? { serverUrl, orgId, userId } : null,
            verifiedSlugFallback: !orgId && userId ? { serverUrl, orgSlug, userId } : null,
            projectId: targetProjectId,
            isOffline: true,
          });
          if (canStillApply(targetProjectId) && loadSeqRef.current === seq) {
            setBoqOptions(offlineBoq);
          }
          return;
        }

        // 2. Fetch live server data (zero AI auto-spend; auditSubmission is never invoked here).
        const startEpoch = cache.epoch();
        const [res, liveBoqOptions] = await Promise.all([
          loadProjectFieldOpsFromServer({
            client,
            projectId: targetProjectId,
            projectName,
            savedAt: Date.now(),
            onKernelError: dispatchKernelError,
          }),
          loadBoqPickerOptions({
            client,
            cache: boqCache,
            cacheScope: orgId && userId ? { serverUrl, orgId, userId } : null,
            verifiedSlugFallback: !orgId && userId ? { serverUrl, orgSlug, userId } : null,
            projectId: targetProjectId,
            isOffline: false,
            onKernelError: dispatchKernelError,
          }),
        ]);

        if (!canStillApply(targetProjectId) || loadSeqRef.current !== seq) return;

        if (!res.ok) {
          const cacheScope = orgId && userId ? { serverUrl, orgId, userId } : null;
          if (
            res.kind === 'forbidden' ||
            res.kind === 'not-found' ||
            res.kind === 'auth' ||
            res.kind === 'module-disabled'
          ) {
            setSnapshot(null);
            setBoqOptions([]);
            await Promise.all([
              purgeFieldOpsCacheOnError({
                kind: res.kind,
                cache,
                scope: cacheScope,
                projectId: targetProjectId,
              }),
              purgeBoqCacheOnError({
                kind: res.kind,
                cache: boqCache,
                scope: cacheScope,
                projectId: targetProjectId,
              }),
            ]);
          } else {
            setBoqOptions(liveBoqOptions);
          }
          if (res.kind === 'mfa') {
            setNeedsMfa(true);
            setErrorText(t('teamwork.error.mfa'));
          } else if (res.kind === 'auth') {
            setErrorText(t('teamwork.error.auth'));
          } else if (res.kind === 'forbidden') {
            setErrorText(t('teamwork.error.forbidden'));
          } else if (res.kind === 'not-found') {
            setErrorText(t('teamwork.projects.notFound'));
          } else if (res.kind === 'module-disabled') {
            setErrorText(t('teamwork.projects.moduleOff'));
          } else if (res.kind === 'offline') {
            setLoadFailedOffline(true);
            setErrorText(t('teamwork.fieldOps.errorGeneric'));
          } else {
            setErrorText(t('teamwork.fieldOps.errorGeneric'));
          }
          return;
        }

        setLoadFailedOffline(false);
        setBoqOptions(liveBoqOptions);
        const baseline = snapshotRef.current ?? cachedProj;
        const mergedSnapshot = res.partial
          ? mergePartialFieldOpsSnapshot(baseline, res.value, res.sectionErrors)
          : res.value;
        const reconciledSnapshot = reconcileSnapshotWithLoadedWorkOrderDetails(
          mergedSnapshot,
          woDetailByIdRef.current,
        );
        setSnapshot(reconciledSnapshot);
        setPartialWarning(res.partial);

        // If the currently expanded work order moved forward in the list refresh, refetch its detail
        // so the submissions panel, mismatch check, and untouched accept fields stay fresh.
        const activeExpandedId = expandedWoIdRef.current;
        if (activeExpandedId && (!res.partial || !res.sectionErrors.workOrders)) {
          const refreshedWo = reconciledSnapshot.workOrders.find(
            (item) => item.id === activeExpandedId,
          );
          const loadedDetail = woDetailByIdRef.current[activeExpandedId] ?? null;
          if (
            refreshedWo &&
            (!loadedDetail || !isWorkOrderDetailAtLeastAsFresh(refreshedWo, loadedDetail))
          ) {
            void fetchWorkOrderDetailRef.current(refreshedWo);
          }
        }

        // Reseed untouched cash-advance settle BOQ picker from live server state.
        const activeExpandedCaId = expandedCaIdRef.current;
        if (
          activeExpandedCaId &&
          !settleBudgetLineDirtyRef.current &&
          (!res.partial || !res.sectionErrors.cashAdvances)
        ) {
          const refreshedCa = reconciledSnapshot.cashAdvances.find(
            (item) => item.id === activeExpandedCaId,
          );
          if (refreshedCa) {
            setSettleBudgetLineId(refreshedCa.budgetLineId ?? null);
          }
        }

        // Never overwrite the encrypted Keychain snapshot with partial/failed empty sections; best-effort write.
        if (!res.partial && orgId && userId) {
          try {
            await cache.saveProject(
              { serverUrl, orgId, orgSlug, userId },
              reconciledSnapshot,
              { expectedEpoch: startEpoch },
            );
          } catch {
            // Best-effort cache write: live server data is already on screen.
          }
        }
      } finally {
        if (canStillApply(targetProjectId) && loadSeqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      boqCache,
      cache,
      canStillApply,
      client,
      dispatchKernelError,
      orgId,
      orgSlug,
      projectId,
      projectName,
      serverUrl,
      userId,
    ],
  );

  // Scope/project change effect: reset all project-bound state, drafts, and sequence fences cleanly.
  useEffect(() => {
    woDetailSeqFenceRef.current.invalidateAll();
    woAuditSeqByIdRef.current.clear();
    catalogSeqRef.current += 1;
    woAcceptIncurredOnByIdRef.current.clear();
    setLoadFailedOffline(false);
    setSnapshot(null);
    setBoqOptions([]);
    setExpandedWoId(null);
    woDetailByIdRef.current = {};
    setWoDetailById({});
    setLoadingWoDetailIds(new Set());
    setWoDetailErrorById({});
    setWoAuditById({});
    setWoAcceptAmount('');
    setWoAcceptVat('KCT');
    setWoAcceptCreatePayable(true);
    setWoCreateVendorIfMissing(true);
    setWoAcceptBillable(false);
    setWoAcceptBudgetLineId(null);
    setWoConfirmedMismatchKey(null);
    woFormDirtyRef.current = {
      amount: false,
      vatRate: false,
      createPayable: false,
      createVendorIfMissing: false,
      budgetLineId: false,
    };
    setWoDecisionNote('');
    setNewCaOpen(false);
    setCaRecipient('');
    setCaAmount('');
    setCaDate(todayIso);
    setCaDueDate('');
    setCaPurpose('');
    setCaBudgetLineId(null);
    setCaNote('');
    setExpandedCaId(null);
    settleBudgetLineDirtyRef.current = false;
    setSettleTitle('');
    setSettleVendor('');
    setSettleAmount('');
    setSettleBudgetLineId(null);
    setSettleNote('');
    setSettleBillable(false);
    setReturnAmount('');
    setReturnNote('');
    setCaFxRate('');
    setNewMatOpen(false);
    setMatSourceKind('manual');
    setMatName('');
    setMatCode('');
    setMatUnit('');
    setMatQty('');
    setMatUnitCost('');
    setMatDate(todayIso);
    setMatBudgetLineId(null);
    setMatNote('');
    setMatFxRate('');
    setCatalogSearch('');
    setCatalog(null);
    setCatalogLoading(false);
    setSelectedStockItemId(null);
    setSelectedWarehouseId(null);
    setExpandedMatId(null);
    setMatReturnQty('');
    setMatReturnNote('');
    void loadData({ isRefresh: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, serverUrl, orgId, userId]);

  // Non-destructive refresh effect for MFA verification or offline -> online reconnect.
  useEffect(() => {
    const tokenBumped = refreshToken !== prevRefreshTokenRef.current;
    const reconnected = prevOfflineRef.current && !isOfflineOrReadOnly;
    prevRefreshTokenRef.current = refreshToken;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if (tokenBumped || reconnected) {
      void loadData({ isRefresh: true, preserveFeedback: true });
    }
  }, [refreshToken, isOfflineOrReadOnly, loadData]);

  function handleActionFailure<T>(
    outcome: Extract<FieldOpsActionOutcome<T>, { ok: false }>,
  ): void {
    if (outcome.kind === 'offline') {
      if (outcome.code === 'OFFLINE') {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      } else {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.unknownResultWarning') });
        void loadData({ isRefresh: true, preserveFeedback: true });
      }
      return;
    }
    if (outcome.kind === 'step-up-cancelled') {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.stepUpCancelled') });
      return;
    }
    if (outcome.kind === 'step-up-account-mismatch') {
      setFeedback({ tone: 'danger', text: t('teamwork.fieldOps.stepUpAccountMismatch') });
      return;
    }
    if (outcome.kind === 'step-up-failed') {
      setFeedback({ tone: 'danger', text: t('teamwork.fieldOps.stepUpFailed') });
      return;
    }
    if (outcome.kind === 'mfa') {
      setNeedsMfa(true);
      setFeedback({ tone: 'danger', text: t('stepUp.kernel') });
      return;
    }
    if (outcome.kind === 'auth') {
      setFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
      return;
    }
    if (outcome.kind === 'forbidden') {
      setFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
      return;
    }
    if (outcome.kind === 'conflict') {
      setFeedback({
        tone: 'warn',
        text: outcome.message?.trim() || t('teamwork.fieldOps.conflictFeedback'),
      });
      void loadData({ isRefresh: true, preserveFeedback: true });
      return;
    }
    if (outcome.kind === 'validation') {
      setFeedback({ tone: 'warn', text: mapValidationCodeToText(outcome.code) });
      return;
    }
    setFeedback({
      tone: 'danger',
      text: outcome.message?.trim() || t('teamwork.fieldOps.actionFailed'),
    });
  }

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

  function finalizeIdempotency<T>(slotKey: string, outcome: FieldOpsActionOutcome<T>): void {
    if (
      outcome.ok ||
      !shouldRetainIdempotencyKeyAfterError(outcome.kind, outcome.code)
    ) {
      idempotencyStore.clear(idempotencyScopeKey, slotKey);
    }
  }

  async function fetchWorkOrderDetail(wo: CachedFieldOpsWorkOrder) {
    if (effectiveReadOnly) return;
    const targetProjectId = projectId;
    const seq = woDetailSeqFenceRef.current.next(wo.id);
    setLoadingWoDetailIds((prev) => {
      if (prev.has(wo.id)) return prev;
      const next = new Set(prev);
      next.add(wo.id);
      return next;
    });
    setWoDetailErrorById((prev) => {
      if (!prev[wo.id]) return prev;
      const next = { ...prev };
      delete next[wo.id];
      return next;
    });
    const res = await loadWorkOrderDetailFromServer({
      client,
      projectId: targetProjectId,
      workOrderId: wo.id,
      isOffline: effectiveReadOnly,
      onKernelError: dispatchKernelError,
    });
    if (!canStillApply(targetProjectId) || !woDetailSeqFenceRef.current.isCurrent(wo.id, seq)) {
      return;
    }
    setLoadingWoDetailIds((prev) => {
      if (!prev.has(wo.id)) return prev;
      const next = new Set(prev);
      next.delete(wo.id);
      return next;
    });
    if (res.ok) {
      const freshDetail = res.value.workOrder;
      const currentSnapshotWo =
        snapshotRef.current?.workOrders.find((item) => item.id === wo.id) ?? wo;
      const detailIsFresh = isWorkOrderDetailAtLeastAsFresh(currentSnapshotWo, freshDetail);
      woDetailByIdRef.current = { ...woDetailByIdRef.current, [wo.id]: freshDetail };
      setWoDetailById((prev) => ({ ...prev, [wo.id]: freshDetail }));
      setSnapshot((prev) => syncWorkOrderDetailIntoSnapshot(prev, freshDetail));
      if (detailIsFresh && expandedWoIdRef.current === wo.id) {
        const nextForm = reseedWorkOrderAcceptFormFromDetail(
          {
            amount: woAcceptAmountRef.current,
            vatRate: woAcceptVatRef.current,
            createPayable: woAcceptCreatePayableRef.current,
            createVendorIfMissing: woCreateVendorIfMissingRef.current,
          },
          woFormDirtyRef.current,
          freshDetail,
          { financeEnabled: freshDetail.financeEnabled, locale },
        );
        if (!woFormDirtyRef.current.amount) setWoAcceptAmount(nextForm.amount);
        if (!woFormDirtyRef.current.vatRate) setWoAcceptVat(nextForm.vatRate);
        if (!woFormDirtyRef.current.createPayable) {
          setWoAcceptCreatePayable(nextForm.createPayable);
        }
        if (!woFormDirtyRef.current.createVendorIfMissing) {
          setWoCreateVendorIfMissing(nextForm.createVendorIfMissing);
        }
        if (!woFormDirtyRef.current.budgetLineId) {
          setWoAcceptBudgetLineId(freshDetail.budgetLineId ?? null);
        }
      }
    } else {
      setWoDetailErrorById((prev) => ({ ...prev, [wo.id]: true }));
      if (res.kind === 'offline') {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.errorGeneric') });
      } else {
        handleActionFailure(res);
      }
    }
  }
  fetchWorkOrderDetailRef.current = fetchWorkOrderDetail;

  async function handleInspectWorkOrder(wo: CachedFieldOpsWorkOrder) {
    if (expandedWoId === wo.id) {
      setExpandedWoId(null);
      return;
    }
    setExpandedWoId(wo.id);
    woFormDirtyRef.current = {
      amount: false,
      vatRate: false,
      createPayable: false,
      createVendorIfMissing: false,
      budgetLineId: false,
    };
    // Always prefill the agreed contract amount (never the untrusted vendor claimed amount).
    setWoAcceptAmount(formatMoneyInputPrefill(wo.agreedAmount, wo.currency, locale));
    setWoAcceptVat(wo.vatRate);
    setWoAcceptCreatePayable(financeEnabled && wo.currency === 'VND');
    setWoCreateVendorIfMissing(!wo.hasVendorParty);
    setWoAcceptBillable(false);
    setWoAcceptBudgetLineId(wo.budgetLineId ?? null);
    setWoConfirmedMismatchKey(null);
    setWoDecisionNote('');

    await fetchWorkOrderDetail(wo);
  }

  async function handleAuditWorkOrder(wo: CachedFieldOpsWorkOrder) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const nextSeq = (woAuditSeqByIdRef.current.get(wo.id) ?? 0) + 1;
    woAuditSeqByIdRef.current.set(wo.id, nextSeq);
    const actionKey = `wo:audit:${wo.id}`;
    await withSingleFlight(actionKey, async () => {
      const res = await auditWorkOrderSubmissionOnServer({
        client,
        projectId: targetProjectId,
        workOrderId: wo.id,
        locale,
        isOffline: effectiveReadOnly,
        onKernelError: dispatchKernelError,
      });
      if (
        !canStillApply(targetProjectId) ||
        woAuditSeqByIdRef.current.get(wo.id) !== nextSeq
      ) {
        return;
      }
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setWoAuditById((prev) => ({ ...prev, [wo.id]: res.value }));
    });
  }

  function confirmAcceptWorkOrder(wo: CachedFieldOpsWorkOrder) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const detail = woDetailById[wo.id] ?? null;
    const hasFreshDetail = detail !== null && isWorkOrderDetailAtLeastAsFresh(wo, detail);
    if (
      !canAcceptWorkOrderWithDetailState({
        isReadOnly: effectiveReadOnly,
        isLoadingDetail: loadingWoDetailIds.has(wo.id),
        hasDetailLoadError: Boolean(woDetailErrorById[wo.id]),
        hasLoadedDetail: hasFreshDetail,
      })
    ) {
      if (woDetailErrorById[wo.id]) {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.errorGeneric') });
      }
      return;
    }
    const rawNet = woAcceptAmount.trim();
    if (!rawNet) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.validation.invalidAmount') });
      return;
    }
    const amountCheck = validatePositiveMoneyInput(rawNet, wo.currency, {
      maxIntDigits: 12,
      locale,
    });
    if (!amountCheck.ok) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.validation.invalidAmount') });
      return;
    }
    const canonicalNet = amountCheck.value;
    const effectiveClaimedAmount = resolveEffectiveWorkOrderClaimedAmount(wo, detail);
    const effectiveRoundNo = resolveEffectiveWorkOrderRoundNo(wo, detail);
    const mismatch = checkWorkOrderAmountMismatch({
      agreedAmount: wo.agreedAmount,
      claimedAmount: effectiveClaimedAmount,
      acceptedAmount: canonicalNet,
    });
    const expectedMismatchKey = mismatch.hasMismatch
      ? buildWorkOrderMismatchConfirmationKey({
          workOrderId: wo.id,
          roundNo: effectiveRoundNo,
          agreedAmount: wo.agreedAmount,
          claimedAmount: effectiveClaimedAmount,
          acceptedAmount: canonicalNet,
        })
      : null;
    if (mismatch.hasMismatch && woConfirmedMismatchKey !== expectedMismatchKey) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.fieldOps.wo.amountMismatchConfirmRequired'),
      });
      return;
    }
    const preview = computeWorkOrderVatAndGross(rawNet, woAcceptVat, wo.currency, locale);
    const displayAmount = formatMoney(preview?.gross ?? canonicalNet, wo.currency, locale);
    const requestPayable = financeEnabled && woAcceptCreatePayable;
    const createVendor = requestPayable && !wo.hasVendorParty && woCreateVendorIfMissing;
    const confirmBody = mismatch.hasMismatch
      ? t('teamwork.fieldOps.wo.acceptConfirmBodyMismatch', {
          title: wo.title,
          agreed: formatMoney(wo.agreedAmount, wo.currency, locale),
          claimed: effectiveClaimedAmount
            ? formatMoney(effectiveClaimedAmount, wo.currency, locale)
            : '-',
          accepted: formatMoney(canonicalNet, wo.currency, locale),
          gross: displayAmount,
        })
      : t('teamwork.fieldOps.wo.acceptConfirmBody', { title: wo.title, amount: displayAmount });

    Alert.alert(t('teamwork.fieldOps.wo.acceptConfirmTitle'), confirmBody, [
        { text: t('teamwork.action.rescheduleClose'), style: 'cancel' },
        {
          text: t('teamwork.fieldOps.wo.acceptConfirmAction'),
          onPress: () => {
            const targetProjectId = projectId;
            const slotKey = `wo:accept:${wo.id}`;
            // Reuse original incurredOn across retries so a retry after midnight never causes IDEMPOTENCY_MISMATCH.
            const incurredOn = woAcceptIncurredOnByIdRef.current.get(wo.id) ?? todayIso;
            woAcceptIncurredOnByIdRef.current.set(wo.id, incurredOn);
            const budgetLineDirty = woFormDirtyRef.current.budgetLineId;
            const explicitBudgetLineId = budgetLineDirty ? woAcceptBudgetLineId : undefined;
            const fingerprint = JSON.stringify({
              projectId: targetProjectId,
              workOrderId: wo.id,
              canonicalNet,
              vat: woAcceptVat,
              incurredOn,
              billable: woAcceptBillable,
              budgetLineDirty,
              budgetLineId: explicitBudgetLineId ?? null,
              note: woDecisionNote.trim(),
              requestPayable,
              createVendor,
            });
            const idempotencyKey = idempotencyStore.getOrCreate(
              idempotencyScopeKey,
              slotKey,
              fingerprint,
              crypto,
            );
            void withSingleFlight(slotKey, async () => {
              const res = await acceptWorkOrderOnServer({
                client,
                stepUp,
                crypto,
                projectId: targetProjectId,
                workOrderId: wo.id,
                currency: wo.currency,
                acceptedAmount: rawNet,
                vatRate: woAcceptVat,
                incurredOn,
                billable: woAcceptBillable,
                budgetLineId: explicitBudgetLineId,
                decisionNote: woDecisionNote,
                createFinancePayableProposal: requestPayable,
                createVendorPartyIfMissing: createVendor,
                locale,
                stepUpPrompt: t('teamwork.fieldOps.wo.acceptStepUpPrompt', { title: wo.title }),
                isOffline: effectiveReadOnly,
                idempotencyKey,
                onKernelError: dispatchKernelError,
              });
              finalizeIdempotency(slotKey, res);
              if (res.ok || !shouldRetainIdempotencyKeyAfterError(res.kind, res.code)) {
                woAcceptIncurredOnByIdRef.current.delete(wo.id);
              }
              if (!canStillApply(targetProjectId)) return;
              if (!res.ok) {
                handleActionFailure(res);
                return;
              }
              const grossDisplay = formatMoney(res.value.grossTotal, wo.currency, locale);
              if (requestPayable && res.value.financeFallbackReason) {
                setFeedback({
                  tone: 'warn',
                  text: t('teamwork.fieldOps.wo.acceptedFallbackWarning', {
                    title: wo.title,
                    gross: grossDisplay,
                    reason: formatFallbackReasonLabel(res.value.financeFallbackReason),
                  }),
                });
              } else {
                setFeedback({
                  tone: 'info',
                  text: t('teamwork.fieldOps.wo.acceptedFeedback', {
                    title: wo.title,
                    gross: grossDisplay,
                  }),
                });
              }
              if (expandedWoIdRef.current === wo.id) {
                setExpandedWoId(null);
              }
              woDetailSeqFenceRef.current.invalidate(wo.id);
              setLoadingWoDetailIds((prev) => {
                if (!prev.has(wo.id)) return prev;
                const next = new Set(prev);
                next.delete(wo.id);
                return next;
              });
              setWoDetailErrorById((prev) => {
                if (!prev[wo.id]) return prev;
                const next = { ...prev };
                delete next[wo.id];
                return next;
              });
              const nextDetails = { ...woDetailByIdRef.current };
              delete nextDetails[wo.id];
              woDetailByIdRef.current = nextDetails;
              setWoDetailById((prev) => {
                if (!(wo.id in prev)) return prev;
                const next = { ...prev };
                delete next[wo.id];
                return next;
              });
              await loadData({ isRefresh: true, preserveFeedback: true });
            });
          },
        },
      ],
    );
  }

  async function handleRequestRevision(wo: CachedFieldOpsWorkOrder) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = `wo:revise:${wo.id}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      workOrderId: wo.id,
      note: woDecisionNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await requestWorkOrderRevisionOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        workOrderId: wo.id,
        decisionNote: woDecisionNote,
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.wo.revisionSentFeedback', { title: wo.title }),
      });
      if (expandedWoIdRef.current === wo.id) {
        setWoDecisionNote('');
        setExpandedWoId(null);
      }
      woDetailSeqFenceRef.current.invalidate(wo.id);
      setLoadingWoDetailIds((prev) => {
        if (!prev.has(wo.id)) return prev;
        const next = new Set(prev);
        next.delete(wo.id);
        return next;
      });
      setWoDetailErrorById((prev) => {
        if (!prev[wo.id]) return prev;
        const next = { ...prev };
        delete next[wo.id];
        return next;
      });
      const nextDetails = { ...woDetailByIdRef.current };
      delete nextDetails[wo.id];
      woDetailByIdRef.current = nextDetails;
      setWoDetailById((prev) => {
        if (!(wo.id in prev)) return prev;
        const next = { ...prev };
        delete next[wo.id];
        return next;
      });
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleCreateCashAdvance() {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = 'ca:create';
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      recipient: caRecipient.trim(),
      date: caDate.trim(),
      dueDate: caDueDate.trim(),
      amount: caAmount.trim(),
      currency: projectCurrency,
      purpose: caPurpose.trim(),
      budgetLineId: caBudgetLineId,
      note: caNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await createCashAdvanceOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        recipientName: caRecipient,
        advanceDate: caDate,
        dueDate: caDueDate || undefined,
        amount: caAmount,
        currency: projectCurrency,
        purpose: caPurpose,
        budgetLineId: caBudgetLineId,
        note: caNote,
        locale,
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.ca.createdFeedback', {
          recipient: res.value.advance.recipientName,
        }),
      });
      setCaRecipient('');
      setCaAmount('');
      setCaPurpose('');
      setCaBudgetLineId(null);
      setCaNote('');
      setCaDueDate('');
      setNewCaOpen(false);
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleSettleExpense(advance: CachedFieldOpsCashAdvance) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const budgetLineDirty = settleBudgetLineDirtyRef.current;
    const explicitBudgetLineId = budgetLineDirty ? settleBudgetLineId : undefined;
    const slotKey = `ca:settle:${advance.id}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      advanceId: advance.id,
      cat: settleCat,
      title: settleTitle.trim(),
      vendor: settleVendor.trim(),
      date: settleDate.trim(),
      amount: settleAmount.trim(),
      billable: settleBillable,
      budgetLineDirty,
      budgetLineId: explicitBudgetLineId ?? null,
      note: settleNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await settleCashAdvanceExpenseOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        advanceId: advance.id,
        currency: advance.currency,
        category: settleCat,
        title: settleTitle,
        vendorName: settleVendor,
        incurredOn: settleDate,
        amount: settleAmount,
        billable: settleBillable,
        budgetLineId: explicitBudgetLineId,
        note: settleNote,
        locale,
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.ca.settledFeedback', { recipient: advance.recipientName }),
      });
      if (expandedCaIdRef.current === advance.id) {
        settleBudgetLineDirtyRef.current = false;
        setSettleTitle('');
        setSettleVendor('');
        setSettleAmount('');
        setSettleNote('');
        setSettleBillable(false);
        setSettleBudgetLineId(res.value.advance.budgetLineId ?? null);
        setReturnAmount(
          formatMoneyInputPrefill(res.value.advance.openRemainingAmount, advance.currency, locale),
        );
      }
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleRecordCashReturn(advance: CachedFieldOpsCashAdvance) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = `ca:return:${advance.id}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      advanceId: advance.id,
      date: returnDate.trim(),
      amount: returnAmount.trim(),
      note: returnNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await recordCashAdvanceReturnOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        advanceId: advance.id,
        currency: advance.currency,
        returnedOn: returnDate,
        amount: returnAmount,
        note: returnNote,
        locale,
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.ca.returnedFeedback', { recipient: advance.recipientName }),
      });
      if (expandedCaIdRef.current === advance.id) {
        setReturnAmount('');
        setReturnNote('');
      }
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleProposeFinanceAdvance(advance: CachedFieldOpsCashAdvance) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const bookCur = advance.financeAdvanceCurrency ?? effectiveBookCurrency;
    const needsFx = advance.currency !== bookCur;
    const slotKey = `ca:proposeAdv:${advance.id}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      advanceId: advance.id,
      payoutAccount: caPayoutAccount.trim().toUpperCase(),
      fxRate: needsFx ? caFxRate.trim() : '',
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await proposeFinanceCashAdvanceOnServer({
        client,
        stepUp,
        crypto,
        projectId: targetProjectId,
        advanceId: advance.id,
        payoutAccount: caPayoutAccount,
        exchangeRate: needsFx ? caFxRate : undefined,
        locale,
        stepUpPrompt: t('teamwork.fieldOps.ca.proposeAdvancePrompt', {
          recipient: advance.recipientName,
          amount: formatMoney(advance.amount, advance.currency, locale),
        }),
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.ca.proposeAdvanceFeedback'),
      });
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleProposeFinanceSettlement(advance: CachedFieldOpsCashAdvance) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const bookCur = advance.financeAdvanceCurrency ?? effectiveBookCurrency;
    const needsFx = advance.currency !== bookCur;
    const slotKey = `ca:proposeSettle:${advance.id}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      advanceId: advance.id,
      settlementCount: advance.settlementCount,
      unbridgedReceiptCount: advance.unbridgedReceiptCount,
      settledExpenseAmount: advance.settledExpenseAmount,
      expenseAccount: caExpenseAccount.trim().toUpperCase(),
      paymentMethod: caPaymentMethod,
      fxRate: needsFx ? caFxRate.trim() : '',
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await proposeFinanceCashAdvanceSettlementOnServer({
        client,
        stepUp,
        crypto,
        projectId: targetProjectId,
        advanceId: advance.id,
        expenseAccount: caExpenseAccount,
        paymentMethod: caPaymentMethod,
        exchangeRate: needsFx ? caFxRate : undefined,
        locale,
        stepUpPrompt: t('teamwork.fieldOps.ca.proposeSettlementPrompt', {
          recipient: advance.recipientName,
        }),
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.ca.proposeSettlementFeedback'),
      });
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  const loadFinanceCatalog = useCallback(
    async (
      searchText?: string,
      warehouseId?: string | null,
      options?: { autoSelectDefault?: boolean },
    ) => {
      if (isOfflineRef.current) return;
      const targetProjectId = projectId;
      const seq = (catalogSeqRef.current += 1);
      setCatalogLoading(true);
      const res = await loadMaterialFinanceCatalogFromServer({
        client,
        projectId: targetProjectId,
        search: searchText,
        warehouseId: warehouseId ?? undefined,
        isOffline: isOfflineRef.current,
        onKernelError: dispatchKernelError,
      });
      if (!canStillApply(targetProjectId) || catalogSeqRef.current !== seq) return;
      if (res.ok) {
        const defaultWh = res.value.warehouses.find((w) => w.isDefault && w.id)?.id ?? null;
        if (warehouseId == null && defaultWh && options?.autoSelectDefault !== false) {
          setSelectedWarehouseId(defaultWh);
          const scopedRes = await loadMaterialFinanceCatalogFromServer({
            client,
            projectId: targetProjectId,
            search: searchText,
            warehouseId: defaultWh,
            isOffline: isOfflineRef.current,
            onKernelError: dispatchKernelError,
          });
          if (!canStillApply(targetProjectId) || catalogSeqRef.current !== seq) return;
          setCatalogLoading(false);
          const finalCatalog = scopedRes.ok ? scopedRes.value : res.value;
          setCatalog(finalCatalog);
          const visibleIds = new Set(finalCatalog.items.map((item) => item.id));
          setSelectedStockItemId((cur) => (cur && visibleIds.has(cur) ? cur : null));
          return;
        }
        setCatalogLoading(false);
        setCatalog(res.value);
        const visibleIds = new Set(res.value.items.map((item) => item.id));
        setSelectedStockItemId((cur) => (cur && visibleIds.has(cur) ? cur : null));
      } else {
        setCatalogLoading(false);
        setCatalog(null);
        setSelectedStockItemId(null);
      }
    },
    [canStillApply, client, dispatchKernelError, projectId],
  );

  async function handleIssueMaterial() {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    let selectedStock: MaterialFinanceCatalogApiResult['items'][number] | null = null;
    if (matSourceKind === 'finance_stock') {
      selectedStock = catalog?.items.find((item) => item.id === selectedStockItemId) ?? null;
      if (!selectedStock) {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.validation.selectStockItem') });
        return;
      }
      if (selectedStock.trackLots) {
        setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.mat.lotTrackedWebOnly') });
        return;
      }
    }
    const itemLabel = selectedStock?.name ?? (matName.trim() || 'material');
    const unitLabel = selectedStock?.unit ?? (matUnit.trim() || 'unit');
    const targetProjectId = projectId;
    const slotKey = 'mat:issue';
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      sourceKind: matSourceKind,
      issuedOn: matDate.trim(),
      quantity: matQty.trim(),
      currency: projectCurrency,
      itemCode: matSourceKind === 'manual' ? matCode.trim() : '',
      itemName: matSourceKind === 'manual' ? matName.trim() : '',
      unit: matSourceKind === 'manual' ? matUnit.trim() : '',
      unitCost: matSourceKind === 'manual' ? matUnitCost.trim() : '',
      stockId: selectedStock?.id ?? '',
      whId: matSourceKind === 'finance_stock' ? (selectedWarehouseId ?? '') : '',
      fxRate: matSourceKind === 'finance_stock' ? matFxRate.trim() : '',
      budgetLineId: matBudgetLineId,
      note: matNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );

    await withSingleFlight(slotKey, async () => {
      const res = await issueProjectMaterialOnServer({
        client,
        stepUp,
        crypto,
        projectId: targetProjectId,
        sourceKind: matSourceKind,
        issuedOn: matDate,
        quantity: matQty,
        currency: projectCurrency,
        itemCode: matSourceKind === 'manual' ? matCode : undefined,
        itemName: matSourceKind === 'manual' ? matName : undefined,
        unit: matSourceKind === 'manual' ? matUnit : undefined,
        unitCost: matSourceKind === 'manual' ? matUnitCost : undefined,
        financeStockItemId: selectedStock?.id,
        financeWarehouseId: matSourceKind === 'finance_stock' ? selectedWarehouseId : undefined,
        exchangeRate:
          matSourceKind === 'finance_stock' &&
          catalog &&
          catalog.projectCurrency !== catalog.bookCurrency
            ? matFxRate
            : undefined,
        budgetLineId: matBudgetLineId,
        note: matNote,
        locale,
        stepUpPrompt: t('teamwork.fieldOps.mat.issueStepUpPrompt', {
          qty: matQty.trim() || '0',
          unit: unitLabel,
          item: itemLabel,
        }),
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.mat.issuedFeedback', { item: res.value.issue.itemName }),
      });
      setMatName('');
      setMatCode('');
      setMatUnit('');
      setMatQty('');
      setMatUnitCost('');
      setMatBudgetLineId(null);
      setMatNote('');
      setSelectedStockItemId(null);
      setNewMatOpen(false);
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleReturnMaterial(mat: CachedFieldOpsMaterial) {
    if (effectiveReadOnly) {
      setFeedback({ tone: 'warn', text: t('teamwork.fieldOps.offlineWriteBlocked') });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = `mat:return:${mat.id}`;
    // Always pass an explicit boolean for finance_stock so the server's default (`syncFinanceStock !== false`)
    // never silently reverses a posted Finance stock move when the user did not opt in.
    const effectiveSync =
      mat.sourceKind === 'finance_stock' ? canDirectStockWrite && matSyncStock : undefined;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      issueId: mat.id,
      returnKind: matReturnKind,
      returnedOn: matReturnDate.trim(),
      quantity: matReturnKind === 'partial_return' ? matReturnQty.trim() : '',
      note: matReturnNote.trim(),
      sync: effectiveSync ?? null,
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );

    await withSingleFlight(slotKey, async () => {
      const res = await returnProjectMaterialOnServer({
        client,
        stepUp,
        crypto,
        projectId: targetProjectId,
        issueId: mat.id,
        returnKind: matReturnKind,
        returnedOn: matReturnDate,
        quantity: matReturnKind === 'partial_return' ? matReturnQty : undefined,
        maxNetQuantity: mat.netQuantity,
        returnNote: matReturnNote,
        syncFinanceStock: effectiveSync,
        locale,
        stepUpPrompt: t('teamwork.fieldOps.mat.returnStepUpPrompt', { item: mat.itemName }),
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.fieldOps.mat.returnedFeedback', { item: mat.itemName }),
      });
      if (expandedMatIdRef.current === mat.id) {
        setMatReturnQty('');
        setMatReturnNote('');
        setExpandedMatId(null);
      }
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  const manualEstimatedTotal = useMemo(() => {
    if (matSourceKind !== 'manual') return null;
    const qtyCheck = validatePositiveQuantityInput(matQty, locale);
    if (!qtyCheck.ok) return null;
    const costCheck = validateMaterialUnitCostInput(matUnitCost, locale);
    if (!costCheck.ok) return null;
    return multiplyQtyByUnitCost(qtyCheck.value, costCheck.value);
  }, [matSourceKind, matQty, matUnitCost, locale]);

  const workOrders = snapshot?.workOrders ?? [];
  const cashAdvances = snapshot?.cashAdvances ?? [];
  const materials = snapshot?.materials ?? [];

  function renderLinkedBoqBadge(budgetLineId: string | null | undefined) {
    if (!budgetLineId) return null;
    const match = boqLineById.get(budgetLineId);
    const label = match
      ? t('teamwork.boq.picker.linkedBadge', { code: match.code, name: match.name })
      : t('teamwork.boq.picker.linkedUnknown');
    return <Badge label={label} tone="info" />;
  }

  function renderBoqCostLinePicker(
    selectedId: string | null,
    onSelect: (nextId: string | null) => void,
    disabled: boolean,
  ) {
    const selectedLine = selectedId ? boqLineById.get(selectedId) : undefined;
    const pickerLines =
      selectedLine && selectedLine.status === 'archived'
        ? [selectedLine, ...selectableBoqLines]
        : selectableBoqLines;
    return (
      <View style={{ gap: 4 }}>
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.boq.picker.label')}
        </Text>
        {pickerLines.length === 0 ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.picker.empty')}
          </Text>
        ) : (
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.boq.picker.none')}
              selected={selectedId === null}
              disabled={disabled}
              onPress={() => onSelect(null)}
            />
            {pickerLines.map((line) => (
              <ChoiceChip
                key={line.id}
                label={`[${line.code}] ${line.name}`}
                selected={selectedId === line.id}
                disabled={disabled}
                onPress={() => onSelect(line.id)}
              />
            ))}
          </View>
        )}
      </View>
    );
  }

  function renderWorkOrdersTab() {
    const summary = snapshot?.workOrdersSummary;
    return (
      <View style={{ gap: 10 }}>
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.fieldOps.wo.summary', {
                open: String(summary.openCount),
                submitted: String(summary.submittedCount),
                accepted: String(summary.acceptedCount),
              })}
            </Text>
          </View>
        ) : null}

        {workOrders.length === 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.fieldOps.wo.emptyTitle')}
            </Text>
            <Body tone="muted">{t('teamwork.fieldOps.wo.emptyBody')}</Body>
          </View>
        ) : (
          workOrders.map((wo) => {
            const isExpanded = expandedWoId === wo.id;
            const detail = woDetailById[wo.id] ?? null;
            const hasFreshDetail = detail !== null && isWorkOrderDetailAtLeastAsFresh(wo, detail);
            const detailLoading = loadingWoDetailIds.has(wo.id);
            const detailLoadFailed = Boolean(woDetailErrorById[wo.id]);
            const canAcceptWithDetail = canAcceptWorkOrderWithDetailState({
              isReadOnly: effectiveReadOnly,
              isLoadingDetail: detailLoading,
              hasDetailLoadError: detailLoadFailed,
              hasLoadedDetail: hasFreshDetail,
            });
            const effectiveClaimedAmount = resolveEffectiveWorkOrderClaimedAmount(wo, detail);
            const effectiveRoundNo = resolveEffectiveWorkOrderRoundNo(wo, detail);
            const rawAudit = woAuditById[wo.id] ?? null;
            const audit = rawAudit && rawAudit.roundNo === effectiveRoundNo ? rawAudit : null;
            const auditBusy = busyKeys.has(`wo:audit:${wo.id}`);
            const acceptBusy = busyKeys.has(`wo:accept:${wo.id}`);
            const reviseBusy = busyKeys.has(`wo:revise:${wo.id}`);
            const acceptAmountCheck =
              isExpanded && woAcceptAmount.trim().length > 0
                ? validatePositiveMoneyInput(woAcceptAmount.trim(), wo.currency, {
                    maxIntDigits: 12,
                    locale,
                  })
                : null;
            const amountMismatch =
              isExpanded && acceptAmountCheck?.ok
                ? checkWorkOrderAmountMismatch({
                    agreedAmount: wo.agreedAmount,
                    claimedAmount: effectiveClaimedAmount,
                    acceptedAmount: acceptAmountCheck.value,
                  })
                : null;
            const mismatchConfirmKey = amountMismatch?.hasMismatch
              ? buildWorkOrderMismatchConfirmationKey({
                  workOrderId: wo.id,
                  roundNo: effectiveRoundNo,
                  agreedAmount: wo.agreedAmount,
                  claimedAmount: effectiveClaimedAmount,
                  acceptedAmount: amountMismatch.acceptedAmount,
                })
              : null;
            const isMismatchConfirmed =
              mismatchConfirmKey !== null && woConfirmedMismatchKey === mismatchConfirmKey;
            const vatPreview =
              isExpanded && woAcceptAmount.trim().length > 0
                ? computeWorkOrderVatAndGross(
                    woAcceptAmount.trim(),
                    woAcceptVat,
                    wo.currency,
                    locale,
                  )
                : null;

            return (
              <View
                key={wo.id}
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>{wo.title}</Text>
                <View style={styles.actionsRow}>
                  <Badge
                    label={t(workOrderStatusLabelKey(wo.status))}
                    tone={workOrderStatusTone(wo.status)}
                  />
                  <Badge
                    label={
                      wo.vendorKind === 'company'
                        ? t('teamwork.fieldOps.wo.vendorKind.company')
                        : t('teamwork.fieldOps.wo.vendorKind.person')
                    }
                    tone="info"
                  />
                  {wo.payableStatus !== 'none' ? (
                    <Badge label={t(workOrderPayableLabelKey(wo.payableStatus))} tone="info" />
                  ) : null}
                  {wo.pitReminderRequired ? (
                    <Badge label={t('teamwork.fieldOps.wo.pitBadge')} tone="warn" />
                  ) : null}
                  {renderLinkedBoqBadge(wo.budgetLineId)}
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>{wo.vendorName}</Text>
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('teamwork.fieldOps.wo.agreedAmount', {
                    amount: formatMoney(wo.agreedAmount, wo.currency, locale),
                  })}
                </Text>
                {effectiveClaimedAmount ? (
                  <Text style={[styles.meta, { color: palette.warning }]}>
                    {t('teamwork.fieldOps.wo.claimedAmount', {
                      amount: formatMoney(effectiveClaimedAmount, wo.currency, locale),
                    })}
                  </Text>
                ) : null}
                {wo.acceptedAmount ? (
                  <Text style={[styles.meta, { color: palette.success }]}>
                    {t('teamwork.fieldOps.wo.acceptedAmount', {
                      amount: formatMoney(wo.acceptedAmount, wo.currency, locale),
                    })}
                  </Text>
                ) : null}
                {wo.dueOn ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.item.dueOn', { date: formatDateShort(wo.dueOn, locale) })}
                  </Text>
                ) : null}

                <View style={styles.actionsRow}>
                  <SecondaryButton
                    label={
                      isExpanded
                        ? t('teamwork.fieldOps.wo.hideDetail')
                        : t('teamwork.fieldOps.wo.inspect')
                    }
                    expanded={isExpanded}
                    onPress={() => void handleInspectWorkOrder(wo)}
                  />
                </View>

                {isExpanded ? (
                  <View
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: palette.border,
                      paddingTop: 10,
                      gap: 10,
                    }}
                  >
                    {detailLoading ? (
                      <View style={styles.row}>
                        <ActivityIndicator
                          accessibilityLabel={t('teamwork.fieldOps.wo.loadingDetail')}
                        />
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.wo.loadingDetail')}
                        </Text>
                      </View>
                    ) : detailLoadFailed || (!effectiveReadOnly && !hasFreshDetail) ? (
                      <Banner tone="warn">
                        <Body tone="warning">{t('teamwork.fieldOps.errorGeneric')}</Body>
                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={t('teamwork.queue.retry')}
                            disabled={effectiveReadOnly}
                            onPress={() => void fetchWorkOrderDetail(wo)}
                          />
                        </View>
                      </Banner>
                    ) : detail ? (
                      <View style={{ gap: 8 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.fieldOps.wo.submissionsHeading', {
                            count: String(detail.submissions.length),
                          })}
                        </Text>
                        {detail.submissions.length === 0 ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('teamwork.fieldOps.wo.noSubmissions')}
                          </Text>
                        ) : (
                          detail.submissions.slice(0, 3).map((sub) => (
                            <View
                              key={sub.id}
                              style={{
                                borderWidth: 1,
                                borderColor: palette.border,
                                borderRadius: 8,
                                padding: 10,
                                gap: 4,
                                backgroundColor: palette.background,
                              }}
                            >
                              <View style={styles.actionsRow}>
                                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                                  {t('teamwork.fieldOps.wo.roundLabel', {
                                    round: String(sub.roundNo),
                                    amount: formatMoney(sub.claimedAmount, wo.currency, locale),
                                  })}
                                </Text>
                                <Badge label={t('teamwork.fieldOps.wo.taintedBadge')} tone="warn" />
                              </View>
                              {sub.deliveryNote ? (
                                <Text style={[styles.body, { color: palette.text }]}>
                                  {sub.deliveryNote}
                                </Text>
                              ) : null}
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('teamwork.fieldOps.wo.attachmentsMeta', {
                                  files: String(sub.attachments.length),
                                  links: String(sub.deliverableLinks.length),
                                })}
                              </Text>
                            </View>
                          ))
                        )}
                      </View>
                    ) : null}

                    {/* Optional on-demand @Vy audit (explicit tap only, zero auto-spend, works with AI off) */}
                    {effectiveRoundNo > 0 ? (
                      <View style={{ gap: 8 }}>
                        <SecondaryButton
                          label={
                            auditBusy
                              ? t('teamwork.fieldOps.wo.auditRunning')
                              : t('teamwork.fieldOps.wo.auditTrigger')
                          }
                          accessibilityLabel={t('teamwork.fieldOps.wo.auditA11y', {
                            title: wo.title,
                          })}
                          busy={auditBusy}
                          disabled={effectiveReadOnly || auditBusy}
                          onPress={() => void handleAuditWorkOrder(wo)}
                        />
                        {audit ? (
                          <Banner
                            tone={
                              audit.overallRisk === 'critical'
                                ? 'danger'
                                : audit.overallRisk === 'warn'
                                  ? 'warn'
                                  : 'info'
                            }
                          >
                            <View style={styles.actionsRow}>
                              <Badge
                                label={
                                  audit.source === 'ai'
                                    ? t('teamwork.fieldOps.wo.auditSourceAi')
                                    : t('teamwork.fieldOps.wo.auditSourceDeterministic')
                                }
                                tone="info"
                              />
                              <Badge
                                label={
                                  audit.overallRisk === 'critical'
                                    ? t('teamwork.fieldOps.wo.auditRisk.critical')
                                    : audit.overallRisk === 'warn'
                                      ? t('teamwork.fieldOps.wo.auditRisk.warn')
                                      : t('teamwork.fieldOps.wo.auditRisk.healthy')
                                }
                                tone={
                                  audit.overallRisk === 'critical'
                                    ? 'danger'
                                    : audit.overallRisk === 'warn'
                                      ? 'warn'
                                      : 'success'
                                }
                              />
                            </View>
                            <Body>{audit.summary}</Body>
                            {audit.flags.map((flag, idx) => (
                              <Text
                                key={`${flag.code}-${idx}`}
                                style={[styles.meta, { color: palette.text }]}
                              >
                                {`- ${flag.detail}`}
                              </Text>
                            ))}
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.wo.auditTaintedNotice')}
                            </Text>
                          </Banner>
                        ) : null}
                      </View>
                    ) : null}

                    {/* Manager Acceptance & Request Revision actions */}
                    {canManage && wo.status === 'submitted' ? (
                      <View style={{ gap: 8 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.fieldOps.wo.acceptHeading')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.wo.acceptedAmountLabel', {
                            currency: wo.currency,
                          })}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={woAcceptAmount}
                          onChangeText={(text) => {
                            woFormDirtyRef.current.amount = true;
                            setWoAcceptAmount(text);
                            setWoConfirmedMismatchKey(null);
                          }}
                          keyboardType="decimal-pad"
                          editable={!effectiveReadOnly && !acceptBusy}
                          accessibilityLabel={t('teamwork.fieldOps.wo.acceptedAmountLabel', {
                            currency: wo.currency,
                          })}
                        />

                        {amountMismatch?.hasMismatch ? (
                          <View style={{ gap: 6 }}>
                            <Banner tone="warn">
                              <Body tone="warning">
                                {t('teamwork.fieldOps.wo.amountMismatchBanner', {
                                  agreed: formatMoney(wo.agreedAmount, wo.currency, locale),
                                  claimed: effectiveClaimedAmount
                                    ? formatMoney(effectiveClaimedAmount, wo.currency, locale)
                                    : '-',
                                  accepted: formatMoney(
                                    amountMismatch.acceptedAmount,
                                    wo.currency,
                                    locale,
                                  ),
                                })}
                              </Body>
                            </Banner>
                            <CheckboxRow
                              label={t('teamwork.fieldOps.wo.confirmAmountMismatchLabel')}
                              checked={isMismatchConfirmed}
                              disabled={!canAcceptWithDetail || acceptBusy}
                              onToggle={() =>
                                setWoConfirmedMismatchKey((prev) =>
                                  prev === mismatchConfirmKey ? null : mismatchConfirmKey,
                                )
                              }
                            />
                          </View>
                        ) : null}

                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.wo.vatRateLabel')}
                        </Text>
                        <View style={styles.actionsRow}>
                          {WORK_ORDER_VAT_RATES.map((rate) => (
                            <ChoiceChip
                              key={rate}
                              label={rate}
                              selected={woAcceptVat === rate}
                              disabled={effectiveReadOnly || acceptBusy}
                              onPress={() => {
                                woFormDirtyRef.current.vatRate = true;
                                setWoAcceptVat(rate);
                              }}
                            />
                          ))}
                        </View>

                        {vatPreview ? (
                          <Text style={[styles.meta, { color: palette.text }]}>
                            {t('teamwork.fieldOps.wo.vatPreview', {
                              net: formatMoney(vatPreview.net, wo.currency, locale),
                              vat: formatMoney(vatPreview.vat, wo.currency, locale),
                              gross: formatMoney(vatPreview.gross, wo.currency, locale),
                            })}
                          </Text>
                        ) : null}

                        {financeEnabled ? (
                          <CheckboxRow
                            label={t('teamwork.fieldOps.wo.createPayableLabel')}
                            checked={woAcceptCreatePayable}
                            disabled={effectiveReadOnly || acceptBusy}
                            onToggle={() => {
                              woFormDirtyRef.current.createPayable = true;
                              setWoAcceptCreatePayable((prev) => !prev);
                            }}
                          />
                        ) : null}

                        {financeEnabled && woAcceptCreatePayable && !wo.hasVendorParty ? (
                          <CheckboxRow
                            label={t('teamwork.fieldOps.wo.createVendorIfMissingLabel')}
                            checked={woCreateVendorIfMissing}
                            disabled={effectiveReadOnly || acceptBusy}
                            onToggle={() => {
                              woFormDirtyRef.current.createVendorIfMissing = true;
                              setWoCreateVendorIfMissing((prev) => !prev);
                            }}
                          />
                        ) : null}

                        <CheckboxRow
                          label={t('teamwork.fieldOps.wo.billableLabel')}
                          checked={woAcceptBillable}
                          disabled={effectiveReadOnly || acceptBusy}
                          onToggle={() => setWoAcceptBillable((prev) => !prev)}
                        />

                        {renderBoqCostLinePicker(
                          woAcceptBudgetLineId,
                          (id) => {
                            woFormDirtyRef.current.budgetLineId = true;
                            setWoAcceptBudgetLineId(id);
                          },
                          effectiveReadOnly || acceptBusy,
                        )}

                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.wo.decisionNoteLabel')}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={woDecisionNote}
                          onChangeText={setWoDecisionNote}
                          placeholder={t('teamwork.fieldOps.wo.decisionNotePlaceholder')}
                          placeholderTextColor={palette.muted}
                          multiline
                          maxLength={MAX_WORK_ORDER_DECISION_NOTE_LEN}
                          editable={!effectiveReadOnly && !acceptBusy && !reviseBusy}
                          accessibilityLabel={t('teamwork.fieldOps.wo.decisionNoteLabel')}
                        />

                        <View style={styles.actionsRow}>
                          <PrimaryButton
                            label={t('teamwork.fieldOps.wo.acceptAction')}
                            busy={acceptBusy}
                            disabled={!canAcceptWithDetail || acceptBusy || reviseBusy}
                            onPress={() => confirmAcceptWorkOrder(wo)}
                          />
                          <DangerButton
                            label={t('teamwork.fieldOps.wo.requestRevisionAction')}
                            busy={reviseBusy}
                            disabled={effectiveReadOnly || acceptBusy || reviseBusy}
                            onPress={() => void handleRequestRevision(wo)}
                          />
                        </View>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>
    );
  }

  function renderCashAdvancesTab() {
    const summary = snapshot?.cashAdvancesSummary;
    const creating = busyKeys.has('ca:create');
    return (
      <View style={{ gap: 10 }}>
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.fieldOps.ca.summary', {
                advanced: formatMoney(summary.totalAdvancedAmount, projectCurrency, locale),
                openAmount: formatMoney(summary.openAdvanceAmount, projectCurrency, locale),
                openCount: String(summary.openAdvanceCount),
              })}
            </Text>
            {summary.overdueOpenCount > 0 ? (
              <Text style={[styles.meta, { color: palette.danger }]}>
                {t('teamwork.fieldOps.ca.overdueCount', {
                  count: String(summary.overdueOpenCount),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {canManage ? (
          <View style={{ gap: 8 }}>
            <SecondaryButton
              label={
                newCaOpen
                  ? t('teamwork.fieldOps.ca.closeForm')
                  : t('teamwork.fieldOps.ca.newTrigger')
              }
              expanded={newCaOpen}
              disabled={effectiveReadOnly}
              onPress={() => setNewCaOpen((prev) => !prev)}
            />
            {newCaOpen ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.recipientLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caRecipient}
                  onChangeText={setCaRecipient}
                  placeholder={t('teamwork.fieldOps.ca.recipientPlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={MAX_RECIPIENT_NAME_LEN}
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.recipientLabel')}
                />

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.currencyFixedHint', { currency: projectCurrency })}
                </Text>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.amountLabel', { currency: projectCurrency })}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caAmount}
                  onChangeText={setCaAmount}
                  placeholder={t('teamwork.fieldOps.ca.amountPlaceholder')}
                  placeholderTextColor={palette.muted}
                  keyboardType="decimal-pad"
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.amountLabel', {
                    currency: projectCurrency,
                  })}
                />

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.dateLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caDate}
                  onChangeText={setCaDate}
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.dateLabel')}
                />

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.dueDateLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caDueDate}
                  onChangeText={setCaDueDate}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={palette.muted}
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.dueDateLabel')}
                />

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.purposeLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caPurpose}
                  onChangeText={setCaPurpose}
                  placeholder={t('teamwork.fieldOps.ca.purposePlaceholder')}
                  placeholderTextColor={palette.muted}
                  maxLength={MAX_ADVANCE_PURPOSE_LEN}
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.purposeLabel')}
                />

                {renderBoqCostLinePicker(
                  caBudgetLineId,
                  setCaBudgetLineId,
                  effectiveReadOnly || creating,
                )}

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.noteLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={caNote}
                  onChangeText={setCaNote}
                  maxLength={MAX_FIELD_OPS_NOTE_LEN}
                  editable={!effectiveReadOnly && !creating}
                  accessibilityLabel={t('teamwork.fieldOps.ca.noteLabel')}
                />

                <PrimaryButton
                  label={t('teamwork.fieldOps.ca.createSubmit')}
                  busy={creating}
                  disabled={effectiveReadOnly || creating}
                  onPress={() => void handleCreateCashAdvance()}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {cashAdvances.length === 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.fieldOps.ca.emptyTitle')}
            </Text>
            <Body tone="muted">{t('teamwork.fieldOps.ca.emptyBody')}</Body>
          </View>
        ) : (
          cashAdvances.map((adv) => {
            const isExpanded = expandedCaId === adv.id;
            const settleBusy = busyKeys.has(`ca:settle:${adv.id}`);
            const returnBusy = busyKeys.has(`ca:return:${adv.id}`);
            const proposeAdvBusy = busyKeys.has(`ca:proposeAdv:${adv.id}`);
            const proposeSettleBusy = busyKeys.has(`ca:proposeSettle:${adv.id}`);
            const isOpenOrPartial = adv.status === 'open' || adv.status === 'partially_settled';
            const canBridgeSettled =
              adv.status === 'settled' &&
              financeEnabled &&
              adv.financeAdvanceId !== null &&
              adv.unbridgedReceiptCount > 0;
            const canAct = canManage && adv.canManage && (isOpenOrPartial || canBridgeSettled);
            const financeAdvanceReadyForSettlement =
              adv.financeAdvanceId !== null &&
              (!adv.financeAdvanceStatus ||
                adv.financeAdvanceStatus === 'disbursed' ||
                adv.financeAdvanceStatus === 'partially_settled');

            return (
              <View
                key={adv.id}
                style={[
                  styles.card,
                  {
                    backgroundColor: palette.surface,
                    borderColor: adv.isOverdue ? palette.danger : palette.border,
                  },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>{adv.recipientName}</Text>
                <Text style={[styles.body, { color: palette.text }]}>{adv.purpose}</Text>

                <View style={styles.actionsRow}>
                  <Badge
                    label={t(cashAdvanceStatusLabelKey(adv.status))}
                    tone={cashAdvanceStatusTone(adv.status)}
                  />
                  {adv.isOverdue ? (
                    <Badge label={t('teamwork.fieldOps.ca.overdueBadge')} tone="danger" />
                  ) : null}
                  {adv.financeAdvanceProposalStatus ? (
                    <Badge
                      label={t(cashAdvanceProposalStatusLabelKey(adv.financeAdvanceProposalStatus))}
                      tone={
                        adv.financeAdvanceProposalStatus === 'executed'
                          ? 'success'
                          : adv.financeAdvanceProposalStatus === 'rejected' ||
                              adv.financeAdvanceProposalStatus === 'failed'
                            ? 'danger'
                            : 'info'
                      }
                    />
                  ) : null}
                  {renderLinkedBoqBadge(adv.budgetLineId)}
                </View>

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.amountsLine', {
                    amount: formatMoney(adv.amount, adv.currency, locale),
                    settled: formatMoney(adv.settledExpenseAmount, adv.currency, locale),
                    returned: formatMoney(adv.returnedCashAmount, adv.currency, locale),
                  })}
                </Text>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('teamwork.fieldOps.ca.remainingLine', {
                    remaining: formatMoney(adv.openRemainingAmount, adv.currency, locale),
                  })}
                </Text>
                {adv.dueDate ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.item.dueOn', { date: formatDateShort(adv.dueDate, locale) })}
                  </Text>
                ) : null}

                {canAct ? (
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={
                        isExpanded
                          ? t('teamwork.fieldOps.wo.hideDetail')
                          : t('teamwork.fieldOps.ca.manageActions')
                      }
                      expanded={isExpanded}
                      disabled={effectiveReadOnly}
                      onPress={() => {
                        if (isExpanded) {
                          settleBudgetLineDirtyRef.current = false;
                          setExpandedCaId(null);
                        } else {
                          settleBudgetLineDirtyRef.current = false;
                          setExpandedCaId(adv.id);
                          setSettleCat('contractor');
                          setSettleTitle('');
                          setSettleVendor('');
                          setSettleAmount('');
                          setSettleBudgetLineId(adv.budgetLineId ?? null);
                          setSettleNote('');
                          setSettleBillable(false);
                          setSettleDate(todayIso);
                          setReturnDate(todayIso);
                          setReturnAmount(
                            formatMoneyInputPrefill(adv.openRemainingAmount, adv.currency, locale),
                          );
                          setReturnNote('');
                          setCaFxRate('');
                        }
                      }}
                    />
                  </View>
                ) : null}

                {isExpanded ? (
                  <View
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: palette.border,
                      paddingTop: 10,
                      gap: 10,
                    }}
                  >
                    {/* Settle Expense Receipt (manager-gated, open/partial only) */}
                    {canManage && isOpenOrPartial ? (
                      <View style={{ gap: 6 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.fieldOps.ca.settleHeading')}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.ca.categoryLabel')}
                        </Text>
                        <View style={styles.actionsRow}>
                          {FIELD_OPS_EXPENSE_CATEGORIES.map((cat) => (
                            <ChoiceChip
                              key={cat}
                              label={t(expenseCategoryLabelKey(cat))}
                              selected={settleCat === cat}
                              disabled={effectiveReadOnly || settleBusy}
                              onPress={() => setSettleCat(cat)}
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
                              minHeight: 48,
                            },
                          ]}
                          value={settleTitle}
                          onChangeText={setSettleTitle}
                          placeholder={t('teamwork.fieldOps.ca.expenseTitlePlaceholder')}
                          placeholderTextColor={palette.muted}
                          maxLength={MAX_EXPENSE_TITLE_LEN}
                          editable={!effectiveReadOnly && !settleBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.expenseTitleLabel')}
                        />
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={settleVendor}
                          onChangeText={setSettleVendor}
                          placeholder={t('teamwork.fieldOps.ca.vendorPlaceholder')}
                          placeholderTextColor={palette.muted}
                          maxLength={MAX_VENDOR_NAME_LEN}
                          editable={!effectiveReadOnly && !settleBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.vendorPlaceholder')}
                        />
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={settleAmount}
                          onChangeText={setSettleAmount}
                          placeholder={t('teamwork.fieldOps.ca.amountPlaceholder')}
                          placeholderTextColor={palette.muted}
                          keyboardType="decimal-pad"
                          editable={!effectiveReadOnly && !settleBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.amountLabel', {
                            currency: adv.currency,
                          })}
                        />
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={settleDate}
                          onChangeText={setSettleDate}
                          editable={!effectiveReadOnly && !settleBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.dateLabel')}
                        />
                        <CheckboxRow
                          label={t('teamwork.fieldOps.wo.billableLabel')}
                          checked={settleBillable}
                          disabled={effectiveReadOnly || settleBusy}
                          onToggle={() => setSettleBillable((prev) => !prev)}
                        />
                        {renderBoqCostLinePicker(
                          settleBudgetLineId,
                          (nextId) => {
                            settleBudgetLineDirtyRef.current = true;
                            setSettleBudgetLineId(nextId);
                          },
                          effectiveReadOnly || settleBusy,
                        )}
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={settleNote}
                          onChangeText={setSettleNote}
                          placeholder={t('teamwork.fieldOps.ca.noteLabel')}
                          placeholderTextColor={palette.muted}
                          maxLength={MAX_EXPENSE_NOTE_LEN}
                          editable={!effectiveReadOnly && !settleBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.noteLabel')}
                        />
                        <PrimaryButton
                          label={t('teamwork.fieldOps.ca.settleSubmit')}
                          busy={settleBusy}
                          disabled={effectiveReadOnly || settleBusy}
                          onPress={() => void handleSettleExpense(adv)}
                        />
                      </View>
                    ) : null}

                    {/* Record Unused Cash Return (open/partial only) */}
                    {canManage && isOpenOrPartial ? (
                      <View
                        style={{
                          borderTopWidth: 1,
                          borderTopColor: palette.border,
                          paddingTop: 8,
                          gap: 6,
                        }}
                      >
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.fieldOps.ca.returnHeading')}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={returnAmount}
                          onChangeText={setReturnAmount}
                          placeholder={t('teamwork.fieldOps.ca.amountPlaceholder')}
                          placeholderTextColor={palette.muted}
                          keyboardType="decimal-pad"
                          editable={!effectiveReadOnly && !returnBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.amountLabel', {
                            currency: adv.currency,
                          })}
                        />
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={returnDate}
                          onChangeText={setReturnDate}
                          editable={!effectiveReadOnly && !returnBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.dateLabel')}
                        />
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={returnNote}
                          onChangeText={setReturnNote}
                          placeholder={t('teamwork.fieldOps.ca.noteLabel')}
                          placeholderTextColor={palette.muted}
                          maxLength={MAX_FIELD_OPS_NOTE_LEN}
                          editable={!effectiveReadOnly && !returnBusy}
                          accessibilityLabel={t('teamwork.fieldOps.ca.noteLabel')}
                        />
                        <SecondaryButton
                          label={t('teamwork.fieldOps.ca.returnSubmit')}
                          busy={returnBusy}
                          disabled={effectiveReadOnly || returnBusy}
                          onPress={() => void handleRecordCashReturn(adv)}
                        />
                      </View>
                    ) : null}

                    {/* Finance Handoff Proposals (Step-Up Protected) */}
                    {canManage && financeEnabled ? (
                      <View
                        style={{
                          borderTopWidth: isOpenOrPartial ? 1 : 0,
                          borderTopColor: palette.border,
                          paddingTop: isOpenOrPartial ? 8 : 0,
                          gap: 6,
                        }}
                      >
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('teamwork.fieldOps.ca.financeHeading')}
                        </Text>
                        {adv.currency !== (adv.financeAdvanceCurrency ?? effectiveBookCurrency) ? (
                          <>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.ca.fxRateLabel', {
                                currency: adv.currency,
                                bookCurrency: adv.financeAdvanceCurrency ?? effectiveBookCurrency,
                              })}
                            </Text>
                            <TextInput
                              style={[
                                styles.input,
                                {
                                  color: palette.text,
                                  borderColor: palette.border,
                                  backgroundColor: palette.background,
                                  minHeight: 48,
                                },
                              ]}
                              value={caFxRate}
                              onChangeText={setCaFxRate}
                              placeholder={t('teamwork.fieldOps.ca.fxRatePlaceholder')}
                              placeholderTextColor={palette.muted}
                              keyboardType="decimal-pad"
                              editable={!effectiveReadOnly && !proposeAdvBusy && !proposeSettleBusy}
                              accessibilityLabel={t('teamwork.fieldOps.ca.fxRateLabel', {
                                currency: adv.currency,
                                bookCurrency: adv.financeAdvanceCurrency ?? effectiveBookCurrency,
                              })}
                            />
                          </>
                        ) : null}

                        {isOpenOrPartial &&
                        !adv.financeAdvanceId &&
                        !adv.financeAdvanceProposalId ? (
                          adv.hasRecipientParty ? (
                            <>
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('teamwork.fieldOps.ca.payoutAccountLabel')}
                              </Text>
                              <TextInput
                                style={[
                                  styles.input,
                                  {
                                    color: palette.text,
                                    borderColor: palette.border,
                                    backgroundColor: palette.background,
                                    minHeight: 48,
                                  },
                                ]}
                                value={caPayoutAccount}
                                onChangeText={setCaPayoutAccount}
                                editable={!effectiveReadOnly && !proposeAdvBusy}
                                accessibilityLabel={t('teamwork.fieldOps.ca.payoutAccountLabel')}
                              />
                              <PrimaryButton
                                label={t('teamwork.fieldOps.ca.proposeAdvance')}
                                busy={proposeAdvBusy}
                                disabled={effectiveReadOnly || proposeAdvBusy}
                                onPress={() => void handleProposeFinanceAdvance(adv)}
                              />
                            </>
                          ) : (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.ca.partyRequiredHint')}
                            </Text>
                          )
                        ) : null}

                        {adv.unbridgedReceiptCount > 0 ? (
                          financeAdvanceReadyForSettlement ? (
                            <>
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('teamwork.fieldOps.ca.expenseAccountLabel')}
                              </Text>
                              <TextInput
                                style={[
                                  styles.input,
                                  {
                                    color: palette.text,
                                    borderColor: palette.border,
                                    backgroundColor: palette.background,
                                    minHeight: 48,
                                  },
                                ]}
                                value={caExpenseAccount}
                                onChangeText={setCaExpenseAccount}
                                editable={!effectiveReadOnly && !proposeSettleBusy}
                                accessibilityLabel={t('teamwork.fieldOps.ca.expenseAccountLabel')}
                              />
                              <View style={styles.actionsRow}>
                                <ChoiceChip
                                  label={t('teamwork.fieldOps.ca.paymentMethod.cash')}
                                  selected={caPaymentMethod === 'cash'}
                                  disabled={effectiveReadOnly || proposeSettleBusy}
                                  onPress={() => setCaPaymentMethod('cash')}
                                />
                                <ChoiceChip
                                  label={t('teamwork.fieldOps.ca.paymentMethod.bank')}
                                  selected={caPaymentMethod === 'bank'}
                                  disabled={effectiveReadOnly || proposeSettleBusy}
                                  onPress={() => setCaPaymentMethod('bank')}
                                />
                              </View>
                              <PrimaryButton
                                label={t('teamwork.fieldOps.ca.proposeSettlement', {
                                  count: String(adv.unbridgedReceiptCount),
                                })}
                                busy={proposeSettleBusy}
                                disabled={effectiveReadOnly || proposeSettleBusy}
                                onPress={() => void handleProposeFinanceSettlement(adv)}
                              />
                            </>
                          ) : (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.ca.financeSettlementRequiresAdvanceHint')}
                            </Text>
                          )
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>
    );
  }

  function renderMaterialsTab() {
    const summary = snapshot?.materialsSummary;
    const issuing = busyKeys.has('mat:issue');
    return (
      <View style={{ gap: 10 }}>
        {summary ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
              {t('teamwork.fieldOps.mat.summary', {
                active: String(summary.activeIssueCount),
                netCost: formatMoney(summary.totalNetCostAmount, projectCurrency, locale),
              })}
            </Text>
            {summary.hasProvisionalCost ? (
              <Text style={[styles.meta, { color: palette.warning }]}>
                {t('teamwork.fieldOps.mat.provisionalWarning', {
                  count: String(summary.provisionalCount),
                })}
              </Text>
            ) : null}
          </View>
        ) : null}

        {canManage ? (
          <View style={{ gap: 8 }}>
            <SecondaryButton
              label={
                newMatOpen
                  ? t('teamwork.fieldOps.ca.closeForm')
                  : t('teamwork.fieldOps.mat.newTrigger')
              }
              expanded={newMatOpen}
              disabled={effectiveReadOnly}
              onPress={() => {
                const nextOpen = !newMatOpen;
                setNewMatOpen(nextOpen);
                if (nextOpen && matSourceKind === 'finance_stock' && canDirectStockWrite && !catalog) {
                  void loadFinanceCatalog(catalogSearch, selectedWarehouseId);
                }
              }}
            />

            {newMatOpen ? (
              <View
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('teamwork.fieldOps.mat.issueHeading')}
                </Text>

                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('teamwork.fieldOps.mat.source.manual')}
                    selected={matSourceKind === 'manual'}
                    disabled={effectiveReadOnly || issuing}
                    onPress={() => setMatSourceKind('manual')}
                  />
                  {canDirectStockWrite ? (
                    <ChoiceChip
                      label={t('teamwork.fieldOps.mat.source.financeStock')}
                      selected={matSourceKind === 'finance_stock'}
                      disabled={effectiveReadOnly || issuing}
                      onPress={() => {
                        setMatSourceKind('finance_stock');
                        if (!catalog) void loadFinanceCatalog(catalogSearch, selectedWarehouseId);
                      }}
                    />
                  ) : null}
                </View>

                {matSourceKind === 'manual' ? (
                  <>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.fieldOps.mat.itemNameLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matName}
                      onChangeText={setMatName}
                      placeholder={t('teamwork.fieldOps.mat.itemNamePlaceholder')}
                      placeholderTextColor={palette.muted}
                      maxLength={MAX_MATERIAL_NAME_LEN}
                      editable={!effectiveReadOnly && !issuing}
                      accessibilityLabel={t('teamwork.fieldOps.mat.itemNameLabel')}
                    />
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.fieldOps.mat.itemCodeLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matCode}
                      onChangeText={setMatCode}
                      maxLength={MAX_MATERIAL_CODE_LEN}
                      editable={!effectiveReadOnly && !issuing}
                      accessibilityLabel={t('teamwork.fieldOps.mat.itemCodeLabel')}
                    />
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.fieldOps.mat.unitLabel')}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matUnit}
                      onChangeText={setMatUnit}
                      placeholder={t('teamwork.fieldOps.mat.unitPlaceholder')}
                      placeholderTextColor={palette.muted}
                      maxLength={MAX_MATERIAL_UNIT_LEN}
                      editable={!effectiveReadOnly && !issuing}
                      accessibilityLabel={t('teamwork.fieldOps.mat.unitLabel')}
                    />
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('teamwork.fieldOps.mat.unitCostLabel', { currency: projectCurrency })}
                    </Text>
                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matUnitCost}
                      onChangeText={setMatUnitCost}
                      keyboardType="decimal-pad"
                      editable={!effectiveReadOnly && !issuing}
                      accessibilityLabel={t('teamwork.fieldOps.mat.unitCostLabel', {
                        currency: projectCurrency,
                      })}
                    />
                  </>
                ) : (
                  <View style={{ gap: 8 }}>
                    <View style={styles.row}>
                      <TextInput
                        style={[
                          styles.input,
                          {
                            flex: 1,
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.background,
                            minHeight: 48,
                          },
                        ]}
                        value={catalogSearch}
                        onChangeText={setCatalogSearch}
                        placeholder={t('teamwork.fieldOps.mat.catalogSearchPlaceholder')}
                        placeholderTextColor={palette.muted}
                        editable={!effectiveReadOnly && !catalogLoading}
                        accessibilityLabel={t('teamwork.fieldOps.mat.catalogSearchPlaceholder')}
                      />
                      <SecondaryButton
                        label={t('teamwork.refresh')}
                        busy={catalogLoading}
                        disabled={effectiveReadOnly || catalogLoading}
                        onPress={() => void loadFinanceCatalog(catalogSearch, selectedWarehouseId)}
                      />
                    </View>

                    {catalogLoading ? (
                      <View style={styles.row}>
                        <ActivityIndicator
                          accessibilityLabel={t('teamwork.fieldOps.mat.catalogLoading')}
                        />
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.mat.catalogLoading')}
                        </Text>
                      </View>
                    ) : !catalog || !catalog.financeEnabled ? (
                      <Body tone="warning">{t('teamwork.fieldOps.mat.catalogUnavailable')}</Body>
                    ) : catalog.items.length === 0 ? (
                      <Body tone="muted">{t('teamwork.fieldOps.mat.catalogEmpty')}</Body>
                    ) : (
                      <View style={{ gap: 6 }}>
                        {catalog.warehouses.filter((w) => w.active && w.id).length > 0 ? (
                          <View style={{ gap: 4 }}>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.mat.warehouseLabel')}
                            </Text>
                            <View style={styles.actionsRow}>
                              {catalog.warehouses
                                .filter((w) => w.active && w.id)
                                .slice(0, 6)
                                .map((wh) => (
                                  <ChoiceChip
                                    key={wh.id ?? wh.code}
                                    label={wh.name}
                                    selected={selectedWarehouseId === wh.id}
                                    onPress={() => {
                                      setSelectedWarehouseId(wh.id);
                                      void loadFinanceCatalog(catalogSearch, wh.id);
                                    }}
                                  />
                                ))}
                            </View>
                          </View>
                        ) : null}

                        {catalog.items.slice(0, 12).map((item) => {
                          const selected = selectedStockItemId === item.id;
                          const lotBlocked = item.trackLots === true;
                          return (
                            <Pressable
                              key={item.id}
                              accessibilityRole="button"
                              accessibilityState={{ selected, disabled: lotBlocked }}
                              accessibilityLabel={`${item.code} ${item.name}`}
                              disabled={lotBlocked}
                              onPress={() => {
                                if (!lotBlocked) setSelectedStockItemId(item.id);
                              }}
                              style={{
                                minHeight: 48,
                                borderWidth: 1,
                                borderRadius: 8,
                                padding: 10,
                                gap: 2,
                                opacity: lotBlocked ? 0.55 : 1,
                                borderColor: selected ? palette.primary : palette.border,
                                backgroundColor: selected ? palette.badgeBg : palette.background,
                              }}
                            >
                              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                                {`${item.code} - ${item.name}`}
                              </Text>
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('teamwork.fieldOps.mat.catalogItemMeta', {
                                  onHand: formatQuantityCompact(item.onHand),
                                  unit: item.unit,
                                  cost: item.unitCost
                                    ? formatMoney(item.unitCost, catalog.bookCurrency, locale)
                                    : '-',
                                })}
                              </Text>
                              {lotBlocked ? (
                                <Text style={[styles.meta, { color: palette.warning }]}>
                                  {t('teamwork.fieldOps.mat.lotTrackedWebOnly')}
                                </Text>
                              ) : null}
                            </Pressable>
                          );
                        })}

                        {catalog.projectCurrency !== catalog.bookCurrency ? (
                          <>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('teamwork.fieldOps.ca.fxRateLabel', {
                                currency: catalog.projectCurrency,
                                bookCurrency: catalog.bookCurrency,
                              })}
                            </Text>
                            <TextInput
                              style={[
                                styles.input,
                                {
                                  color: palette.text,
                                  borderColor: palette.border,
                                  backgroundColor: palette.background,
                                  minHeight: 48,
                                },
                              ]}
                              value={matFxRate}
                              onChangeText={setMatFxRate}
                              placeholder={t('teamwork.fieldOps.ca.fxRatePlaceholder')}
                              placeholderTextColor={palette.muted}
                              keyboardType="decimal-pad"
                              editable={!effectiveReadOnly && !issuing}
                              accessibilityLabel={t('teamwork.fieldOps.ca.fxRateLabel', {
                                currency: catalog.projectCurrency,
                                bookCurrency: catalog.bookCurrency,
                              })}
                            />
                          </>
                        ) : null}
                      </View>
                    )}
                  </View>
                )}

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.mat.quantityLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={matQty}
                  onChangeText={setMatQty}
                  placeholder={t('teamwork.fieldOps.mat.quantityPlaceholder')}
                  placeholderTextColor={palette.muted}
                  keyboardType="decimal-pad"
                  editable={!effectiveReadOnly && !issuing}
                  accessibilityLabel={t('teamwork.fieldOps.mat.quantityLabel')}
                />

                {manualEstimatedTotal ? (
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.fieldOps.mat.estimatedTotal', {
                      total: formatMoney(manualEstimatedTotal, projectCurrency, locale),
                    })}
                  </Text>
                ) : null}

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.dateLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={matDate}
                  onChangeText={setMatDate}
                  editable={!effectiveReadOnly && !issuing}
                  accessibilityLabel={t('teamwork.fieldOps.ca.dateLabel')}
                />

                {renderBoqCostLinePicker(
                  matBudgetLineId,
                  setMatBudgetLineId,
                  effectiveReadOnly || issuing,
                )}

                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.ca.noteLabel')}
                </Text>
                <TextInput
                  style={[
                    styles.input,
                    {
                      color: palette.text,
                      borderColor: palette.border,
                      backgroundColor: palette.background,
                      minHeight: 48,
                    },
                  ]}
                  value={matNote}
                  onChangeText={setMatNote}
                  maxLength={MAX_FIELD_OPS_NOTE_LEN}
                  editable={!effectiveReadOnly && !issuing}
                  accessibilityLabel={t('teamwork.fieldOps.ca.noteLabel')}
                />

                <PrimaryButton
                  label={t('teamwork.fieldOps.mat.issueSubmit')}
                  busy={issuing}
                  disabled={effectiveReadOnly || issuing}
                  onPress={() => void handleIssueMaterial()}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        {materials.length === 0 ? (
          <View
            style={[
              styles.card,
              { backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.cardTitle, { color: palette.text }]}>
              {t('teamwork.fieldOps.mat.emptyTitle')}
            </Text>
            <Body tone="muted">{t('teamwork.fieldOps.mat.emptyBody')}</Body>
          </View>
        ) : (
          materials.map((mat) => {
            const isExpanded = expandedMatId === mat.id;
            const returnBusy = busyKeys.has(`mat:return:${mat.id}`);
            const canReturn =
              canManage &&
              mat.canManage &&
              (mat.status === 'issued' || mat.status === 'partially_returned');
            const canVoid = mat.status === 'issued';

            return (
              <View
                key={mat.id}
                style={[
                  styles.card,
                  { backgroundColor: palette.surface, borderColor: palette.border },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {mat.itemCode ? `[${mat.itemCode}] ${mat.itemName}` : mat.itemName}
                </Text>
                <View style={styles.actionsRow}>
                  <Badge
                    label={t(materialStatusLabelKey(mat.status))}
                    tone={materialStatusTone(mat.status)}
                  />
                  <Badge label={t(materialSourceLabelKey(mat.sourceKind))} tone="info" />
                  {mat.unitCostProvisional ? (
                    <Badge label={t('teamwork.fieldOps.mat.provisionalBadge')} tone="warn" />
                  ) : null}
                  {renderLinkedBoqBadge(mat.budgetLineId)}
                </View>

                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('teamwork.fieldOps.mat.qtyLine', {
                    issued: formatQuantityCompact(mat.quantity),
                    unit: mat.unit,
                    returned: formatQuantityCompact(mat.returnedQuantity),
                    net: formatQuantityCompact(mat.netQuantity),
                  })}
                </Text>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.fieldOps.mat.costLine', {
                    unitCost: formatMoney(mat.unitCost, mat.currency, locale),
                    netCost: formatMoney(mat.netCostAmount, mat.currency, locale),
                  })}
                </Text>

                {canReturn ? (
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={
                        isExpanded
                          ? t('teamwork.fieldOps.wo.hideDetail')
                          : t('teamwork.fieldOps.mat.returnTrigger')
                      }
                      expanded={isExpanded}
                      disabled={effectiveReadOnly}
                      onPress={() => {
                        if (isExpanded) {
                          setExpandedMatId(null);
                        } else {
                          setExpandedMatId(mat.id);
                          setMatReturnKind('partial_return');
                          setMatReturnDate(todayIso);
                          setMatReturnQty(formatQuantityInputPrefill(mat.netQuantity, locale));
                          setMatReturnNote('');
                          setMatSyncStock(
                            defaultMaterialSyncStockForReturnKind(
                              'partial_return',
                              mat.sourceKind,
                              canDirectStockWrite,
                            ),
                          );
                        }
                      }}
                    />
                  </View>
                ) : null}

                {isExpanded ? (
                  <View
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: palette.border,
                      paddingTop: 10,
                      gap: 8,
                    }}
                  >
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.fieldOps.mat.returnHeading')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('teamwork.fieldOps.mat.returnKind.partial')}
                        selected={matReturnKind === 'partial_return'}
                        disabled={effectiveReadOnly || returnBusy}
                        onPress={() => {
                          setMatReturnKind('partial_return');
                          setMatSyncStock(
                            defaultMaterialSyncStockForReturnKind(
                              'partial_return',
                              mat.sourceKind,
                              canDirectStockWrite,
                            ),
                          );
                        }}
                      />
                      <ChoiceChip
                        label={t('teamwork.fieldOps.mat.returnKind.full')}
                        selected={matReturnKind === 'full_return'}
                        disabled={effectiveReadOnly || returnBusy}
                        onPress={() => {
                          setMatReturnKind('full_return');
                          setMatSyncStock(
                            defaultMaterialSyncStockForReturnKind(
                              'full_return',
                              mat.sourceKind,
                              canDirectStockWrite,
                            ),
                          );
                        }}
                      />
                      {canVoid ? (
                        <ChoiceChip
                          label={t('teamwork.fieldOps.mat.returnKind.void')}
                          selected={matReturnKind === 'void'}
                          disabled={effectiveReadOnly || returnBusy}
                          onPress={() => {
                            setMatReturnKind('void');
                            setMatSyncStock(
                              defaultMaterialSyncStockForReturnKind(
                                'void',
                                mat.sourceKind,
                                canDirectStockWrite,
                              ),
                            );
                          }}
                        />
                      ) : null}
                    </View>

                    {matReturnKind === 'partial_return' ? (
                      <>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('teamwork.fieldOps.mat.returnQtyLabel', {
                            max: formatQuantityCompact(mat.netQuantity),
                            unit: mat.unit,
                          })}
                        </Text>
                        <TextInput
                          style={[
                            styles.input,
                            {
                              color: palette.text,
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              minHeight: 48,
                            },
                          ]}
                          value={matReturnQty}
                          onChangeText={setMatReturnQty}
                          keyboardType="decimal-pad"
                          editable={!effectiveReadOnly && !returnBusy}
                          accessibilityLabel={t('teamwork.fieldOps.mat.returnQtyLabel', {
                            max: formatQuantityCompact(mat.netQuantity),
                            unit: mat.unit,
                          })}
                        />
                      </>
                    ) : null}

                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matReturnDate}
                      onChangeText={setMatReturnDate}
                      editable={!effectiveReadOnly && !returnBusy}
                      accessibilityLabel={t('teamwork.fieldOps.ca.dateLabel')}
                    />

                    <TextInput
                      style={[
                        styles.input,
                        {
                          color: palette.text,
                          borderColor: palette.border,
                          backgroundColor: palette.background,
                          minHeight: 48,
                        },
                      ]}
                      value={matReturnNote}
                      onChangeText={setMatReturnNote}
                      placeholder={t('teamwork.fieldOps.ca.noteLabel')}
                      placeholderTextColor={palette.muted}
                      maxLength={MAX_FIELD_OPS_NOTE_LEN}
                      editable={!effectiveReadOnly && !returnBusy}
                      accessibilityLabel={t('teamwork.fieldOps.ca.noteLabel')}
                    />

                    {mat.sourceKind === 'finance_stock' && canDirectStockWrite ? (
                      <View style={{ gap: 6 }}>
                        <CheckboxRow
                          label={
                            matReturnKind === 'void'
                              ? t('teamwork.fieldOps.mat.voidReverseStockLabel')
                              : t('teamwork.fieldOps.mat.syncStockLabel')
                          }
                          checked={matSyncStock}
                          disabled={effectiveReadOnly || returnBusy}
                          onToggle={() => setMatSyncStock((prev) => !prev)}
                        />
                        {matReturnKind === 'void' && matSyncStock ? (
                          <Banner tone="warn">
                            <Body tone="warning">
                              {t('teamwork.fieldOps.mat.voidReverseStockWarning')}
                            </Body>
                          </Banner>
                        ) : null}
                      </View>
                    ) : null}

                    <DangerButton
                      label={t('teamwork.fieldOps.mat.returnSubmit')}
                      busy={returnBusy}
                      disabled={effectiveReadOnly || returnBusy}
                      onPress={() => void handleReturnMaterial(mat)}
                    />
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.scrollContainer}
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
          label={t('teamwork.fieldOps.back')}
          accessibilityLabel={t('teamwork.fieldOps.back')}
          onPress={onBack}
        />
        {!isOfflineOrReadOnly ? (
          <SecondaryButton
            label={t('teamwork.refresh')}
            disabled={loading || refreshing}
            onPress={() => void loadData({ isRefresh: true })}
          />
        ) : null}
      </View>

      <View
        style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}
      >
        <Text style={[styles.meta, { color: palette.muted }]}>{projectName}</Text>
        <SectionHeading>{t('teamwork.fieldOps.title')}</SectionHeading>
      </View>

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

      {effectiveReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">
            {snapshot
              ? t('teamwork.fieldOps.offlineBanner', {
                  time: formatDateTimeShort(snapshot.savedAt, locale),
                })
              : t('teamwork.fieldOps.offlineNoCache')}
          </Body>
        </Banner>
      ) : null}

      {partialWarning ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.fieldOps.partialWarning')}</Body>
        </Banner>
      ) : null}

      {needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText ?? t('stepUp.kernel')}</Body>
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

      {errorText && snapshot && !needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
          {!isOfflineOrReadOnly ? (
            <SecondaryButton
              label={t('teamwork.refresh')}
              onPress={() => void loadData({ isRefresh: true })}
            />
          ) : null}
        </Banner>
      ) : null}

      {loading && !snapshot ? (
        <View style={{ alignItems: 'center', paddingVertical: 28, gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('teamwork.fieldOps.loading')} />
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.fieldOps.loading')}
          </Text>
        </View>
      ) : errorText && !snapshot && !needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
          {!isOfflineOrReadOnly ? (
            <PrimaryButton
              label={t('teamwork.refresh')}
              onPress={() => void loadData({ isRefresh: true })}
            />
          ) : null}
        </Banner>
      ) : (
        <>
          <View style={styles.actionsRow} accessibilityRole="tablist">
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.fieldOps.tab.workOrders', {
                count: String(snapshot?.workOrdersTotal ?? workOrders.length),
              })}
              selected={activeTab === 'work-orders'}
              onPress={() => setActiveTab('work-orders')}
            />
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.fieldOps.tab.cashAdvances', {
                count: String(snapshot?.cashAdvancesTotal ?? cashAdvances.length),
              })}
              selected={activeTab === 'cash-advances'}
              onPress={() => setActiveTab('cash-advances')}
            />
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.fieldOps.tab.materials', {
                count: String(snapshot?.materialsTotal ?? materials.length),
              })}
              selected={activeTab === 'materials'}
              onPress={() => setActiveTab('materials')}
            />
          </View>

          {activeTab === 'work-orders'
            ? renderWorkOrdersTab()
            : activeTab === 'cash-advances'
              ? renderCashAdvancesTab()
              : renderMaterialsTab()}

          {(activeTab === 'work-orders' && snapshot?.workOrdersTruncated) ||
          (activeTab === 'cash-advances' && snapshot?.cashAdvancesTruncated) ||
          (activeTab === 'materials' && snapshot?.materialsTruncated) ? (
            <Banner tone="info">
              <Body tone="muted">
                {t('teamwork.fieldOps.truncatedNotice', {
                  shown: String(
                    activeTab === 'work-orders'
                      ? workOrders.length
                      : activeTab === 'cash-advances'
                        ? cashAdvances.length
                        : materials.length,
                  ),
                  total: String(
                    activeTab === 'work-orders'
                      ? (snapshot?.workOrdersTotal ?? workOrders.length)
                      : activeTab === 'cash-advances'
                        ? (snapshot?.cashAdvancesTotal ?? cashAdvances.length)
                        : (snapshot?.materialsTotal ?? materials.length),
                  ),
                })}
              </Body>
            </Banner>
          ) : null}

          {snapshot && !effectiveReadOnly ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.fieldOps.cachedHint', {
                time: formatDateTimeShort(snapshot.savedAt, locale),
              })}
            </Text>
          ) : null}
        </>
      )}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.fieldOps.aiOffHint')}</Text>
    </ScrollView>
  );
}
