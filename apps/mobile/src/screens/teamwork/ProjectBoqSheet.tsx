// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project BOQ Budget Lines, Variance Tracking, and Click-Only Metered @Vy BOQ Advisor Sheet
// (issue #12053, Wave 38B Slice 2). Works 100% with AI off; offline mode renders scoped
// Keychain-cached read-only snapshot and blocks all mutations and @Vy advisor calls.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import { t, teamworkBoqCache } from '../../runtime.ts';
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
  formatMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS } from '../approvals/model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import type {
  CachedBoqCategory,
  CachedBoqCurrency,
  CachedBoqLine,
  CachedProjectBoqSnapshot,
  TeamworkBoqCache,
} from './boq-cache.ts';
import {
  BOQ_CATEGORIES,
  BOQ_FILTER_MODES,
  BOQ_THRESHOLD_DEFAULT,
  MAX_BOQ_CODE_LEN,
  MAX_BOQ_NAME_LEN,
  MAX_BOQ_NOTE_LEN,
  MAX_BOQ_UNIT_LEN,
  applyBoqRetagSuggestionsOnServer,
  applyBoqStarterRowsOnServer,
  boqAssignKindLabelKey,
  boqCategoryLabelKey,
  boqConfidenceLabelKey,
  boqDisplayStatusLabelKey,
  boqDisplayStatusTone,
  boqFilterLabelKey,
  boqStatusLabelKey,
  boqVyAiStateLabelKey,
  boqVyFlagLabelKey,
  buildBoqEditPatch,
  computeBoqProgressBarWidthPct,
  countBoqLinesByFilter,
  createBoqActionLock,
  createBoqLineOnServer,
  createBoqRequestFence,
  deriveBudgetLineDisplayStatus,
  filterBoqLines,
  loadProjectBoqFromServer,
  purgeBoqCacheOnError,
  requestVyBoqAdviceOnServer,
  sharedBoqIdempotencyStore,
  shouldMirrorBoqRevisedFromPlanned,
  shouldRetainBoqIdempotencyKeyAfterError,
  sumBoqMoneyStrings,
  updateBoqLineOnServer,
  validateBoqMoneyInput,
  type BoqActionOutcome,
  type BoqClient,
  type BoqEditBaseline,
  type BoqFilterMode,
  type BoqVyAdviseApiResult,
  type BoqVyAdvisorMode,
} from './boq-model.ts';
import {
  compareDecimalStrings,
  formatMoneyInputPrefill,
  formatQuantityCompact,
  type ScopedFieldOpsIdempotencyStore,
} from './field-ops-model.ts';

export interface ProjectBoqTarget {
  projectId: string;
  projectName: string;
  canManage: boolean;
  canWrite: boolean;
}

interface ProjectBoqSheetProps {
  client: BoqClient;
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  projectId: string;
  projectName: string;
  locale: Locale;
  isOfflineOrReadOnly: boolean;
  gmName?: string;
  verifyingMfa?: boolean;
  mfaFeedback?: string | null;
  refreshToken?: number;
  crypto?: RandomBytesPort;
  cache?: TeamworkBoqCache;
  idempotencyStore?: ScopedFieldOpsIdempotencyStore;
  isScopeStillActive?: () => boolean;
  onVerifyMfa?: () => void;
  onKernelError?: (error: unknown) => void;
  onBack: () => void;
}

function mapBoqValidationCode(code: string | null): string {
  switch (code) {
    case 'INVALID_CODE':
      return t('teamwork.boq.validation.invalidCode');
    case 'INVALID_NAME':
      return t('teamwork.boq.validation.invalidName');
    case 'INVALID_AMOUNT':
      return t('teamwork.boq.validation.invalidAmount');
    case 'INVALID_THRESHOLD':
      return t('teamwork.boq.validation.invalidThreshold');
    default:
      return t('teamwork.boq.validation.requiredFields');
  }
}

export function ProjectBoqSheet(props: ProjectBoqSheetProps) {
  const {
    client,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    projectId,
    projectName,
    locale,
    isOfflineOrReadOnly,
    gmName = DEFAULT_COWORKERS.gm,
    verifyingMfa = false,
    mfaFeedback = null,
    refreshToken = 0,
    crypto = deviceCrypto,
    cache = teamworkBoqCache,
    idempotencyStore = sharedBoqIdempotencyStore,
    isScopeStillActive,
    onVerifyMfa,
    onKernelError,
    onBack,
  } = props;

  const palette = usePalette();
  const [snapshot, setSnapshot] = useState<CachedProjectBoqSnapshot | null>(null);
  const [isLiveSnapshot, setIsLiveSnapshot] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailedOffline, setLoadFailedOffline] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [needsMfa, setNeedsMfa] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [filterMode, setFilterMode] = useState<BoqFilterMode>('active');

  // Create / Edit BOQ line form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [editingBaseline, setEditingBaseline] = useState<BoqEditBaseline | null>(null);
  const [revisedTouched, setRevisedTouched] = useState(false);
  const [formCode, setFormCode] = useState('');
  const [formName, setFormName] = useState('');
  const [formCategory, setFormCategory] = useState<CachedBoqCategory>('materials');
  const [formUnit, setFormUnit] = useState('');
  const [formPlannedAmount, setFormPlannedAmount] = useState('');
  const [formRevisedAmount, setFormRevisedAmount] = useState('');
  const [formThresholdPct, setFormThresholdPct] = useState(String(BOQ_THRESHOLD_DEFAULT));
  const [formNote, setFormNote] = useState('');
  const formSessionRef = useRef(0);

  // Click-only metered @Vy BOQ Advisor state (never auto-invoked on mount)
  const [vyAdvice, setVyAdvice] = useState<BoqVyAdviseApiResult | null>(null);
  const [vyStarterAmounts, setVyStarterAmounts] = useState<Record<string, string>>({});
  const [vySelectedRetagKeys, setVySelectedRetagKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const mountedRef = useRef(true);
  const loadFenceRef = useRef(createBoqRequestFence());
  const vyFenceRef = useRef(createBoqRequestFence());
  const lockRef = useRef(createBoqActionLock());
  const prevRefreshTokenRef = useRef(refreshToken);
  const prevOfflineRef = useRef(isOfflineOrReadOnly);

  const onKernelErrorRef = useRef(onKernelError);
  onKernelErrorRef.current = onKernelError;
  const isScopeStillActiveRef = useRef(isScopeStillActive);
  isScopeStillActiveRef.current = isScopeStillActive;
  const isOfflineRef = useRef(isOfflineOrReadOnly);
  isOfflineRef.current = isOfflineOrReadOnly;
  const loadFailedOfflineRef = useRef(loadFailedOffline);
  loadFailedOfflineRef.current = loadFailedOffline;
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;

  const scopeKey = `${serverUrl}|${orgId ?? orgSlug}|${userId ?? ''}`;
  const idempotencyScopeKey = `${scopeKey}|${projectId}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadFenceRef.current.invalidate();
      vyFenceRef.current.invalidate();
    };
  }, []);

  const syncBusySet = useCallback(() => {
    setBusyKeys(lockRef.current.lockedKeys());
  }, []);

  const canStillApply = useCallback((targetProjectId: string) => {
    if (!mountedRef.current) return false;
    if (activeProjectIdRef.current !== targetProjectId) return false;
    if (isScopeStillActiveRef.current && !isScopeStillActiveRef.current()) return false;
    return true;
  }, []);

  const dispatchKernelError = useCallback((err: unknown) => {
    onKernelErrorRef.current?.(err);
  }, []);

  const effectiveReadOnly = isOfflineOrReadOnly || loadFailedOffline;
  const canEditBoq = isLiveSnapshot && snapshot !== null && snapshot.canManage && snapshot.canWrite;
  const projectCurrency: CachedBoqCurrency = snapshot?.projectCurrency ?? 'VND';
  const lines = snapshot?.lines ?? [];

  const filterCounts = useMemo(() => countBoqLinesByFilter(lines), [lines]);
  const visibleLines = useMemo(() => filterBoqLines(lines, filterMode), [lines, filterMode]);

  const loadData = useCallback(
    async (options: { isRefresh: boolean; preserveFeedback?: boolean }) => {
      const targetProjectId = projectId;
      const token = loadFenceRef.current.next(scopeKey, targetProjectId);
      if (options.isRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setErrorText(null);
      setNeedsMfa(false);
      if (!options.preserveFeedback) {
        setFeedback(null);
      }

      try {
        // 1. Hydrate from scoped encrypted Keychain cache for instant offline/cold-start display.
        if (!options.isRefresh) {
          let cachedProj: CachedProjectBoqSnapshot | null = null;
          try {
            if (orgId && userId) {
              cachedProj = await cache.loadProject({ serverUrl, orgId, userId }, targetProjectId);
            } else if (userId) {
              const verified = await cache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
              cachedProj =
                verified?.projects.find((p) => p.projectId === targetProjectId) ?? null;
            }
          } catch {
            cachedProj = null;
          }
          if (canStillApply(targetProjectId) && loadFenceRef.current.isCurrent(token) && cachedProj) {
            setSnapshot((prev) => prev ?? cachedProj);
          }
        }

        if (isOfflineRef.current) {
          return;
        }

        // 2. Fetch live server data (zero AI auto-spend: vyAdvise is never called here).
        const startEpoch = cache.epoch();
        const res = await loadProjectBoqFromServer({
          client,
          projectId: targetProjectId,
          projectName,
          savedAt: Date.now(),
          onKernelError: dispatchKernelError,
        });

        if (!canStillApply(targetProjectId) || !loadFenceRef.current.isCurrent(token)) {
          return;
        }

        if (!res.ok) {
          const cacheScope = orgId && userId ? { serverUrl, orgId, userId } : null;
          if (
            res.kind === 'forbidden' ||
            res.kind === 'not-found' ||
            res.kind === 'auth' ||
            res.kind === 'module-disabled'
          ) {
            setSnapshot(null);
            setIsLiveSnapshot(false);
            setVyAdvice(null);
            setVyStarterAmounts({});
            setVySelectedRetagKeys(new Set());
            setFormOpen(false);
            setEditingLineId(null);
            setEditingBaseline(null);
            await purgeBoqCacheOnError({
              kind: res.kind,
              cache,
              scope: cacheScope,
              projectId: targetProjectId,
            });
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
            setErrorText(t('teamwork.boq.errorGeneric'));
          } else {
            setErrorText(t('teamwork.boq.errorGeneric'));
          }
          return;
        }

        setLoadFailedOffline(false);
        setSnapshot(res.value);
        setIsLiveSnapshot(true);

        if (orgId && userId) {
          try {
            await cache.saveProject(
              { serverUrl, orgId, orgSlug, userId },
              res.value,
              { expectedEpoch: startEpoch },
            );
          } catch {
            // Best-effort cache write; live server snapshot is already rendered.
          }
        }
      } finally {
        if (canStillApply(targetProjectId) && loadFenceRef.current.isCurrent(token)) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [
      cache,
      canStillApply,
      client,
      dispatchKernelError,
      orgId,
      orgSlug,
      projectId,
      projectName,
      scopeKey,
      serverUrl,
      userId,
    ],
  );

  // Reset all project-bound state and staleness fences cleanly on scope/project change.
  useEffect(() => {
    loadFenceRef.current.invalidate();
    vyFenceRef.current.invalidate();
    setLoadFailedOffline(false);
    setSnapshot(null);
    setIsLiveSnapshot(false);
    setFilterMode('active');
    setFormOpen(false);
    setEditingLineId(null);
    setEditingBaseline(null);
    setFormCode('');
    setFormName('');
    setFormCategory('materials');
    setFormUnit('');
    setFormPlannedAmount('');
    setFormRevisedAmount('');
    setFormThresholdPct(String(BOQ_THRESHOLD_DEFAULT));
    setFormNote('');
    setVyAdvice(null);
    setVyStarterAmounts({});
    setVySelectedRetagKeys(new Set());
    void loadData({ isRefresh: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, serverUrl, orgId, userId]);

  // Non-destructive refresh on MFA verification or offline -> online reconnect.
  useEffect(() => {
    const tokenBumped = refreshToken !== prevRefreshTokenRef.current;
    const reconnected = prevOfflineRef.current && !isOfflineOrReadOnly;
    prevRefreshTokenRef.current = refreshToken;
    prevOfflineRef.current = isOfflineOrReadOnly;
    if (tokenBumped || reconnected) {
      void loadData({ isRefresh: true, preserveFeedback: true });
    }
  }, [refreshToken, isOfflineOrReadOnly, loadData]);

  function handleActionFailure<T>(outcome: Extract<BoqActionOutcome<T>, { ok: false }>): void {
    if (outcome.kind === 'offline') {
      if (outcome.code === 'OFFLINE') {
        setFeedback({
          tone: 'warn',
          text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
        });
      } else {
        setFeedback({
          tone: 'warn',
          text: t('teamwork.boq.unknownResultWarning'),
        });
        void loadData({ isRefresh: true, preserveFeedback: true });
      }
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
        text: outcome.message?.trim() || t('teamwork.boq.conflictFeedback'),
      });
      void loadData({ isRefresh: true, preserveFeedback: true });
      return;
    }
    if (outcome.kind === 'validation') {
      setFeedback({ tone: 'warn', text: mapBoqValidationCode(outcome.code) });
      return;
    }
    setFeedback({
      tone: 'danger',
      text: outcome.message?.trim() || t('teamwork.boq.actionFailed'),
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

  function finalizeIdempotency<T>(slotKey: string, outcome: BoqActionOutcome<T>): void {
    if (outcome.ok || !shouldRetainBoqIdempotencyKeyAfterError(outcome.kind, outcome.code)) {
      idempotencyStore.clear(idempotencyScopeKey, slotKey);
    }
  }

  function resetForm(): void {
    formSessionRef.current += 1;
    setEditingLineId(null);
    setEditingBaseline(null);
    setRevisedTouched(false);
    setFormCode('');
    setFormName('');
    setFormCategory('materials');
    setFormUnit('');
    setFormPlannedAmount('');
    setFormRevisedAmount('');
    setFormThresholdPct(String(BOQ_THRESHOLD_DEFAULT));
    setFormNote('');
  }

  function openEditForm(line: CachedBoqLine): void {
    formSessionRef.current += 1;
    const prefillPlanned = formatMoneyInputPrefill(line.plannedAmount, line.currency, locale);
    const prefillRevised = formatMoneyInputPrefill(line.revisedAmount, line.currency, locale);
    const prefillThreshold = String(line.alertThresholdPct);
    const prefillUnit = line.unit ?? '';
    const prefillNote = line.note ?? '';
    setEditingLineId(line.id);
    setEditingBaseline({
      code: line.code,
      name: line.name,
      category: line.category,
      unit: prefillUnit,
      plannedAmount: prefillPlanned,
      revisedAmount: prefillRevised,
      baselinePlannedRaw: line.plannedAmount,
      baselineRevisedRaw: line.revisedAmount,
      changeOrderId: line.changeOrderId,
      thresholdPct: prefillThreshold,
      note: prefillNote,
    });
    setRevisedTouched(false);
    setFormCode(line.code);
    setFormName(line.name);
    setFormCategory(line.category);
    setFormUnit(prefillUnit);
    setFormPlannedAmount(prefillPlanned);
    setFormRevisedAmount(prefillRevised);
    setFormThresholdPct(prefillThreshold);
    setFormNote(prefillNote);
    setFormOpen(true);
  }

  async function handleSaveForm(): Promise<void> {
    if (effectiveReadOnly || !isLiveSnapshot) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const targetProjectId = projectId;
    const submitSession = formSessionRef.current;
    if (editingLineId) {
      const patch = buildBoqEditPatch({
        baseline: editingBaseline,
        draft: {
          code: formCode,
          name: formName,
          category: formCategory,
          unit: formUnit,
          plannedAmount: formPlannedAmount,
          revisedAmount: formRevisedAmount,
          thresholdPct: formThresholdPct,
          note: formNote,
        },
        revisedTouched,
      });

      if (Object.keys(patch).length === 0) {
        resetForm();
        setFormOpen(false);
        return;
      }

      const slotKey = `boq:update:${editingLineId}`;
      const fingerprint = JSON.stringify({
        projectId: targetProjectId,
        budgetLineId: editingLineId,
        ...patch,
      });
      const idempotencyKey = idempotencyStore.getOrCreate(
        idempotencyScopeKey,
        slotKey,
        fingerprint,
        crypto,
      );
      await withSingleFlight(slotKey, async () => {
        const res = await updateBoqLineOnServer({
          client,
          crypto,
          projectId: targetProjectId,
          budgetLineId: editingLineId,
          currency: projectCurrency,
          ...patch,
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
          text: t('teamwork.boq.form.updatedFeedback', {
            code: res.value.line.code,
            name: res.value.line.name,
          }),
        });
        if (formSessionRef.current === submitSession) {
          resetForm();
          setFormOpen(false);
        }
        await loadData({ isRefresh: true, preserveFeedback: true });
      });
      return;
    }

    const slotKey = 'boq:create';
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      code: formCode.trim(),
      name: formName.trim(),
      category: formCategory,
      unit: formUnit.trim(),
      planned: formPlannedAmount.trim(),
      threshold: formThresholdPct.trim(),
      note: formNote.trim(),
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await createBoqLineOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        currency: projectCurrency,
        code: formCode,
        name: formName,
        category: formCategory,
        unit: formUnit,
        plannedAmount: formPlannedAmount,
        alertThresholdPct: formThresholdPct,
        note: formNote,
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
        text: t('teamwork.boq.form.createdFeedback', {
          code: res.value.line.code,
          name: res.value.line.name,
        }),
      });
      if (formSessionRef.current === submitSession) {
        resetForm();
        setFormOpen(false);
      }
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  async function handleChangeLineStatus(
    line: CachedBoqLine,
    nextStatus: 'active' | 'locked' | 'archived',
  ): Promise<void> {
    if (effectiveReadOnly || !isLiveSnapshot) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = `boq:status:${line.id}:${nextStatus}`;
    const fingerprint = JSON.stringify({
      projectId: targetProjectId,
      budgetLineId: line.id,
      status: nextStatus,
    });
    const idempotencyKey = idempotencyStore.getOrCreate(
      idempotencyScopeKey,
      slotKey,
      fingerprint,
      crypto,
    );
    await withSingleFlight(slotKey, async () => {
      const res = await updateBoqLineOnServer({
        client,
        crypto,
        projectId: targetProjectId,
        budgetLineId: line.id,
        currency: line.currency,
        status: nextStatus,
        locale,
        isOffline: effectiveReadOnly,
        idempotencyKey,
        onKernelError: dispatchKernelError,
      });
      finalizeIdempotency(slotKey, res);
      if (res.ok) {
        idempotencyStore.clear(idempotencyScopeKey, `boq:status:${line.id}:active`);
        idempotencyStore.clear(idempotencyScopeKey, `boq:status:${line.id}:locked`);
        idempotencyStore.clear(idempotencyScopeKey, `boq:status:${line.id}:archived`);
      }
      if (!canStillApply(targetProjectId)) return;
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      const feedbackKey =
        nextStatus === 'archived'
          ? 'teamwork.boq.line.archivedFeedback'
          : nextStatus === 'locked'
            ? 'teamwork.boq.line.lockedFeedback'
            : line.status === 'archived'
              ? 'teamwork.boq.line.restoredFeedback'
              : 'teamwork.boq.line.unlockedFeedback';
      if (editingLineId === line.id && nextStatus !== 'active') {
        resetForm();
        setFormOpen(false);
      }
      setFeedback({
        tone: 'info',
        text: t(feedbackKey, { code: res.value.line.code }),
      });
      await loadData({ isRefresh: true, preserveFeedback: true });
    });
  }

  function confirmArchiveLine(line: CachedBoqLine): void {
    if (effectiveReadOnly) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const targetProjectId = projectId;
    Alert.alert(
      t('teamwork.boq.line.archiveConfirmTitle'),
      t('teamwork.boq.line.archiveConfirmBody', { code: line.code, name: line.name }),
      [
        { text: t('teamwork.action.rescheduleClose'), style: 'cancel' },
        {
          text: t('teamwork.boq.line.archiveConfirmAction'),
          style: 'destructive',
          onPress: () => {
            if (!canStillApply(targetProjectId)) return;
            if (isOfflineRef.current || loadFailedOfflineRef.current) {
              setFeedback({
                tone: 'warn',
                text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
              });
              return;
            }
            void handleChangeLineStatus(line, 'archived');
          },
        },
      ],
    );
  }

  // Click-only metered @Vy BOQ advisor invocation with staleness fencing.
  async function handleRunVyAdvisor(mode: BoqVyAdvisorMode): Promise<void> {
    if (effectiveReadOnly || !isLiveSnapshot) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const targetProjectId = projectId;
    const slotKey = `boq:vy:${mode}`;
    await withSingleFlight(slotKey, async () => {
      const token = vyFenceRef.current.next(scopeKey, targetProjectId);
      const res = await requestVyBoqAdviceOnServer({
        client,
        projectId: targetProjectId,
        mode,
        locale,
        isOffline: effectiveReadOnly,
        onKernelError: dispatchKernelError,
      });
      if (!canStillApply(targetProjectId) || !vyFenceRef.current.isCurrent(token)) {
        return;
      }
      if (!res.ok) {
        handleActionFailure(res);
        return;
      }
      const advice = res.value;
      setVyAdvice(advice);

      const nextAmounts: Record<string, string> = {};
      for (const row of advice.starterRows) {
        nextAmounts[row.code] = formatMoneyInputPrefill(
          row.plannedAmount,
          advice.metrics.currency,
          locale,
        );
      }
      setVyStarterAmounts(nextAmounts);

      const defaultSelected = new Set<string>();
      for (const s of advice.retagSuggestions) {
        if (s.confidence !== 'low') {
          defaultSelected.add(`${s.itemKind}:${s.itemId}`);
        }
      }
      setVySelectedRetagKeys(defaultSelected);
    });
  }

  function confirmApplyStarterRows(): void {
    if (!vyAdvice || vyAdvice.starterRows.length === 0) return;
    if (effectiveReadOnly) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const currency = vyAdvice.metrics.currency;
    const preparedRows: Array<{
      code: string;
      name: string;
      category: CachedBoqCategory;
      unit: string | null;
      plannedAmount: string;
      alertThresholdPct: number;
    }> = [];
    for (const row of vyAdvice.starterRows) {
      const edited = vyStarterAmounts[row.code] ?? row.plannedAmount;
      const valid = validateBoqMoneyInput(edited, currency, locale);
      if (!valid.ok) {
        setFeedback({ tone: 'warn', text: t('teamwork.boq.validation.invalidAmount') });
        return;
      }
      preparedRows.push({
        code: row.code,
        name: row.name,
        category: row.category,
        unit: row.unit,
        plannedAmount: valid.value,
        alertThresholdPct: row.alertThresholdPct,
      });
    }
    const total = sumBoqMoneyStrings(preparedRows.map((r) => r.plannedAmount));
    const totalDisplay = formatMoney(total, currency, locale);

    const targetProjectId = projectId;
    Alert.alert(
      t('teamwork.boq.vy.starterConfirmTitle', { gm: gmName }),
      t('teamwork.boq.vy.starterConfirmBody', {
        count: String(preparedRows.length),
        total: totalDisplay,
      }),
      [
        { text: t('teamwork.action.rescheduleClose'), style: 'cancel' },
        {
          text: t('teamwork.boq.vy.starterConfirmAction'),
          onPress: () => {
            if (!canStillApply(targetProjectId)) return;
            if (isOfflineRef.current || loadFailedOfflineRef.current) {
              setFeedback({
                tone: 'warn',
                text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
              });
              return;
            }
            const slotKey = 'boq:vy:applyStarter';
            const fingerprint = JSON.stringify({
              projectId: targetProjectId,
              currency,
              rows: preparedRows,
            });
            const idempotencyKey = idempotencyStore.getOrCreate(
              idempotencyScopeKey,
              slotKey,
              fingerprint,
              crypto,
            );
            void withSingleFlight(slotKey, async () => {
              const res = await applyBoqStarterRowsOnServer({
                client,
                crypto,
                projectId: targetProjectId,
                expectedCurrency: currency,
                rows: preparedRows,
                canonicalAmounts: true,
                locale,
                isOffline: isOfflineRef.current || loadFailedOfflineRef.current,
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
                text: t('teamwork.boq.vy.starterAppliedFeedback', {
                  created: String(res.value.createdCount),
                  skipped: String(res.value.skippedCodes?.length ?? 0),
                }),
              });
              setVyAdvice(null);
              setVyStarterAmounts({});
              setVySelectedRetagKeys(new Set());
              await loadData({ isRefresh: true, preserveFeedback: true });
            });
          },
        },
      ],
    );
  }

  function confirmApplyRetagSuggestions(): void {
    if (!vyAdvice) return;
    if (effectiveReadOnly) {
      setFeedback({
        tone: 'warn',
        text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
      });
      return;
    }
    const selected = vyAdvice.retagSuggestions.filter((s) =>
      vySelectedRetagKeys.has(`${s.itemKind}:${s.itemId}`),
    );
    if (selected.length === 0) {
      setFeedback({ tone: 'warn', text: t('teamwork.boq.vy.retagEmptySelection') });
      return;
    }

    const targetProjectId = projectId;
    Alert.alert(
      t('teamwork.boq.vy.retagConfirmTitle', { count: String(selected.length) }),
      t('teamwork.boq.vy.retagConfirmBody'),
      [
        { text: t('teamwork.action.rescheduleClose'), style: 'cancel' },
        {
          text: t('teamwork.boq.vy.retagConfirmAction'),
          onPress: () => {
            if (!canStillApply(targetProjectId)) return;
            if (isOfflineRef.current || loadFailedOfflineRef.current) {
              setFeedback({
                tone: 'warn',
                text: t('teamwork.boq.offlineWriteBlocked', { gm: gmName }),
              });
              return;
            }
            const slotKey = 'boq:vy:applyRetag';
            const fingerprint = JSON.stringify({
              projectId: targetProjectId,
              items: selected.map((s) => `${s.itemKind}:${s.itemId}->${s.suggestedBudgetLineId}`),
            });
            void withSingleFlight(slotKey, async () => {
              const res = await applyBoqRetagSuggestionsOnServer({
                client,
                crypto,
                projectId: targetProjectId,
                suggestions: selected,
                isOffline: isOfflineRef.current || loadFailedOfflineRef.current,
                idempotencyKeyForLine: (budgetLineId) =>
                  idempotencyStore.getOrCreate(
                    idempotencyScopeKey,
                    `${slotKey}:${budgetLineId}`,
                    `${fingerprint}:${budgetLineId}`,
                    crypto,
                  ),
                onKernelError: dispatchKernelError,
              });
              if (res.ok || !shouldRetainBoqIdempotencyKeyAfterError(res.kind, res.code)) {
                for (const s of selected) {
                  idempotencyStore.clear(
                    idempotencyScopeKey,
                    `${slotKey}:${s.suggestedBudgetLineId}`,
                  );
                }
              }
              if (!canStillApply(targetProjectId)) return;
              if (!res.ok) {
                if (res.partialUpdatedCount && res.partialUpdatedCount > 0) {
                  setFeedback({
                    tone: 'warn',
                    text: t('teamwork.boq.vy.retagPartialFailureFeedback', {
                      updated: String(res.partialUpdatedCount),
                    }),
                  });
                  setVyAdvice(null);
                  setVyStarterAmounts({});
                  setVySelectedRetagKeys(new Set());
                  await loadData({ isRefresh: true, preserveFeedback: true });
                  return;
                }
                handleActionFailure(res);
                return;
              }
              setFeedback({
                tone: 'info',
                text: t('teamwork.boq.vy.retagAppliedFeedback', {
                  updated: String(res.value.updatedCount),
                  skipped: String(res.value.skippedCount),
                }),
              });
              setVyAdvice(null);
              setVyStarterAmounts({});
              setVySelectedRetagKeys(new Set());
              await loadData({ isRefresh: true, preserveFeedback: true });
            });
          },
        },
      ],
    );
  }

  const starterPreviewTotal = useMemo(() => {
    if (!vyAdvice || vyAdvice.starterRows.length === 0) return null;
    const currency = vyAdvice.metrics.currency;
    const amounts: string[] = [];
    for (const row of vyAdvice.starterRows) {
      const raw = vyStarterAmounts[row.code] ?? row.plannedAmount;
      const check = validateBoqMoneyInput(raw, currency, locale);
      if (check.ok) amounts.push(check.value);
    }
    return sumBoqMoneyStrings(amounts);
  }, [locale, vyAdvice, vyStarterAmounts]);

  const anyFormMutationBusy =
    busyKeys.has('boq:create') ||
    Array.from(busyKeys).some((key) => key.startsWith('boq:update:'));
  const formBusy = anyFormMutationBusy;
  const vyStarterBusy = busyKeys.has('boq:vy:starter');
  const vyVarianceBusy = busyKeys.has('boq:vy:variance_retag');
  const vyApplyingStarter = busyKeys.has('boq:vy:applyStarter');
  const vyApplyingRetag = busyKeys.has('boq:vy:applyRetag');
  const vyBusy = vyStarterBusy || vyVarianceBusy || vyApplyingStarter || vyApplyingRetag;

  const totals = snapshot?.totals;
  const unallocated = snapshot?.unallocated;
  const hasUnallocatedActivity =
    unallocated !== undefined &&
    (unallocated.expenseCount > 0 ||
      unallocated.materialIssueCount > 0 ||
      unallocated.openWorkOrderCount > 0 ||
      unallocated.openAdvanceCount > 0 ||
      (compareDecimalStrings(unallocated.totalExposureAmount, '0', 4) ?? 0) > 0);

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
          label={t('teamwork.boq.back')}
          accessibilityLabel={t('teamwork.boq.back')}
          onPress={onBack}
        />
        {!isOfflineOrReadOnly ? (
          <SecondaryButton
            label={t('teamwork.boq.refresh')}
            busy={refreshing}
            disabled={refreshing}
            onPress={() => void loadData({ isRefresh: true })}
          />
        ) : null}
      </View>

      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.border },
        ]}
      >
        <SectionHeading>{t('teamwork.boq.title')}</SectionHeading>
        <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
          {projectName}
        </Text>
        {snapshot?.savedAt && (!isLiveSnapshot || effectiveReadOnly) ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.cachedHint', {
              time: formatDateTimeShort(new Date(snapshot.savedAt).toISOString(), locale),
            })}
          </Text>
        ) : null}
      </View>

      {effectiveReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">
            {snapshot
              ? t('teamwork.boq.offlineBanner', {
                  time: formatDateTimeShort(new Date(snapshot.savedAt).toISOString(), locale),
                  gm: gmName,
                })
              : t('teamwork.boq.offlineNoCache')}
          </Body>
        </Banner>
      ) : null}

      {snapshot?.linesTruncated ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.boq.truncatedCacheBanner', {
              shown: String(snapshot.lines.length),
              total: String(snapshot.linesTotal),
            })}
          </Body>
        </Banner>
      ) : null}

      {needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{mfaFeedback || t('stepUp.kernelMfaPrompt')}</Body>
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

      {errorText && !needsMfa ? (
        <Banner tone="danger">
          <Body tone="danger">{errorText}</Body>
          {!isOfflineOrReadOnly ? (
            <SecondaryButton
              label={t('teamwork.boq.refresh')}
              onPress={() => void loadData({ isRefresh: true })}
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

      {loading && !snapshot ? (
        <View style={styles.row}>
          <ActivityIndicator accessibilityLabel={t('teamwork.boq.loading')} />
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.loading')}
          </Text>
        </View>
      ) : null}

      {totals ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <SectionHeading>{t('teamwork.boq.kpi.heading')}</SectionHeading>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.kpi.planned', {
              amount: formatMoney(totals.plannedTotal, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.boq.kpi.revised', {
              amount: formatMoney(totals.revisedTotal, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.boq.kpi.actual', {
              amount: formatMoney(totals.actualTotal, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.boq.kpi.committed', {
              amount: formatMoney(totals.committedTotal, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.boq.kpi.exposure', {
              amount: formatMoney(totals.totalExposureTotal, projectCurrency, locale),
            })}
          </Text>
          <Text
            style={[
              styles.meta,
              {
                color:
                  (compareDecimalStrings(totals.remainingTotal, '0', 4) ?? 0) < 0
                    ? palette.danger
                    : palette.success,
                fontWeight: '600',
              },
            ]}
          >
            {t('teamwork.boq.kpi.remaining', {
              amount: formatMoney(totals.remainingTotal, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.kpi.counts', {
              active: String(totals.activeLineCount),
              warning: String(totals.warningLineCount),
              over: String(totals.overBudgetLineCount),
            })}
          </Text>
          {totals.budgetAllocationDelta &&
          (compareDecimalStrings(totals.budgetAllocationDelta, '0', 4) ?? 0) !== 0 ? (
            <Text style={[styles.meta, { color: palette.warning }]}>
              {t('teamwork.boq.kpi.allocationDelta', {
                delta: formatMoney(totals.budgetAllocationDelta, projectCurrency, locale),
              })}
            </Text>
          ) : null}
        </View>
      ) : null}

      {hasUnallocatedActivity && unallocated ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.warning },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.boq.unallocated.heading')}
          </Text>
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.boq.unallocated.summary', {
              actual: formatMoney(unallocated.actualAmount, projectCurrency, locale),
              committed: formatMoney(unallocated.committedAmount, projectCurrency, locale),
              exposure: formatMoney(unallocated.totalExposureAmount, projectCurrency, locale),
            })}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.boq.unallocated.counts', {
              expenses: String(unallocated.expenseCount),
              materials: String(unallocated.materialIssueCount),
              workOrders: String(unallocated.openWorkOrderCount),
              advances: String(unallocated.openAdvanceCount),
            })}
          </Text>
        </View>
      ) : null}

      {/* Manager-only Click-Only Metered @Vy BOQ Advisor */}
      {canEditBoq ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <SectionHeading>{t('teamwork.boq.vy.heading', { gm: gmName })}</SectionHeading>
          <Body tone="muted">{t('teamwork.boq.vy.description', { gm: gmName })}</Body>

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={
                vyStarterBusy
                  ? t('teamwork.boq.vy.running')
                  : t('teamwork.boq.vy.starterAction', { gm: gmName })
              }
              busy={vyStarterBusy}
              disabled={effectiveReadOnly || vyBusy}
              onPress={() => void handleRunVyAdvisor('starter')}
            />
            <SecondaryButton
              label={
                vyVarianceBusy
                  ? t('teamwork.boq.vy.running')
                  : t('teamwork.boq.vy.varianceAction', { gm: gmName })
              }
              busy={vyVarianceBusy}
              disabled={effectiveReadOnly || vyBusy}
              onPress={() => void handleRunVyAdvisor('variance_retag')}
            />
          </View>

          {vyAdvice ? (
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 10,
                gap: 8,
              }}
            >
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    vyAdvice.source === 'ai'
                      ? t('teamwork.boq.vy.sourceAi', { gm: gmName })
                      : t('teamwork.boq.vy.sourceDeterministic')
                  }
                  tone="info"
                />
              </View>

              {(() => {
                const stateKey = boqVyAiStateLabelKey(vyAdvice.aiState);
                return stateKey ? (
                  <Banner tone="info">
                    <Body>{t(stateKey)}</Body>
                  </Banner>
                ) : null;
              })()}

              <Body>{vyAdvice.summary}</Body>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.vy.taintedNotice', { gm: gmName })}
              </Text>

              {vyAdvice.truncated ? (
                <Banner tone="warn">
                  <Body tone="warning">{t('teamwork.boq.vy.truncatedNotice')}</Body>
                </Banner>
              ) : null}

              {vyAdvice.highlights.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.boq.vy.highlightsHeading')}
                  </Text>
                  {vyAdvice.highlights.map((item, idx) => (
                    <Text key={`hl-${idx}`} style={[styles.meta, { color: palette.text }]}>
                      {`- ${item}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {vyAdvice.flags.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.boq.vy.flagsHeading')}
                  </Text>
                  {vyAdvice.flags.map((flag, idx) => (
                    <View key={`flag-${flag.code}-${idx}`} style={styles.actionsRow}>
                      <Badge
                        label={t(boqVyFlagLabelKey(flag.code), { count: String(flag.count) })}
                        tone={
                          flag.severity === 'critical'
                            ? 'danger'
                            : flag.severity === 'warn'
                              ? 'warn'
                              : 'info'
                        }
                      />
                      {flag.amount ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {formatMoney(flag.amount, vyAdvice.metrics.currency, locale)}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}

              {vyAdvice.recommendedActions.length > 0 ? (
                <View style={{ gap: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.boq.vy.actionsHeading')}
                  </Text>
                  {vyAdvice.recommendedActions.map((act, idx) => (
                    <Text key={`act-${idx}`} style={[styles.meta, { color: palette.text }]}>
                      {`- ${act.label}: ${act.rationale}`}
                    </Text>
                  ))}
                </View>
              ) : null}

              {vyAdvice.starterRows.length > 0 ? (
                <View style={{ gap: 8, paddingTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.boq.vy.starterRowsHeading', {
                      count: String(vyAdvice.starterRows.length),
                    })}
                  </Text>
                  {vyAdvice.starterRows.map((row) => (
                    <View
                      key={row.code}
                      style={{
                        borderWidth: 1,
                        borderColor: palette.border,
                        borderRadius: 8,
                        padding: 10,
                        gap: 6,
                        backgroundColor: palette.background,
                      }}
                    >
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {`[${row.code}] ${row.name}`}
                      </Text>
                      <View style={styles.actionsRow}>
                        <Badge label={t(boqCategoryLabelKey(row.category))} tone="info" />
                        {row.unit ? <Badge label={row.unit} tone="info" /> : null}
                      </View>
                      <Text style={[styles.meta, { color: palette.muted }]}>{row.rationale}</Text>
                      <TextInput
                        style={[
                          styles.input,
                          {
                            color: palette.text,
                            borderColor: palette.border,
                            backgroundColor: palette.surface,
                            minHeight: 48,
                          },
                        ]}
                        value={vyStarterAmounts[row.code] ?? ''}
                        onChangeText={(text) =>
                          setVyStarterAmounts((prev) => ({ ...prev, [row.code]: text }))
                        }
                        keyboardType="decimal-pad"
                        editable={!effectiveReadOnly && !vyApplyingStarter}
                        accessibilityLabel={`${row.code} ${row.name}`}
                      />
                    </View>
                  ))}
                  {starterPreviewTotal !== null ? (
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('teamwork.boq.vy.starterTotal', {
                        total: formatMoney(starterPreviewTotal, vyAdvice.metrics.currency, locale),
                      })}
                    </Text>
                  ) : null}
                  <PrimaryButton
                    label={t('teamwork.boq.vy.starterApplyAction', {
                      count: String(vyAdvice.starterRows.length),
                    })}
                    busy={vyApplyingStarter}
                    disabled={effectiveReadOnly || vyBusy}
                    onPress={confirmApplyStarterRows}
                  />
                </View>
              ) : null}

              {vyAdvice.retagSuggestions.length > 0 ? (
                <View style={{ gap: 8, paddingTop: 4 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('teamwork.boq.vy.retagHeading', {
                      count: String(vyAdvice.retagSuggestions.length),
                    })}
                  </Text>
                  {vyAdvice.retagSuggestions.map((s) => {
                    const key = `${s.itemKind}:${s.itemId}`;
                    const checked = vySelectedRetagKeys.has(key);
                    return (
                      <View
                        key={key}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 8,
                          padding: 10,
                          gap: 4,
                          backgroundColor: palette.background,
                        }}
                      >
                        <CheckboxRow
                          label={`${s.itemLabel} (${formatMoney(s.itemAmount, vyAdvice.metrics.currency, locale)})`}
                          checked={checked}
                          disabled={effectiveReadOnly || vyApplyingRetag}
                          onToggle={() => {
                            setVySelectedRetagKeys((prev) => {
                              const next = new Set(prev);
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              return next;
                            });
                          }}
                        />
                        <View style={styles.actionsRow}>
                          <Badge label={t(boqAssignKindLabelKey(s.itemKind))} tone="info" />
                          <Badge
                            label={t(boqConfidenceLabelKey(s.confidence))}
                            tone={
                              s.confidence === 'high'
                                ? 'success'
                                : s.confidence === 'medium'
                                  ? 'info'
                                  : 'warn'
                            }
                          />
                        </View>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('teamwork.boq.vy.retagTarget', {
                            code: s.suggestedBudgetLineCode,
                            name: s.suggestedBudgetLineName,
                          })}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>{s.reason}</Text>
                      </View>
                    );
                  })}
                  <PrimaryButton
                    label={t('teamwork.boq.vy.retagApplyAction', {
                      count: String(vySelectedRetagKeys.size),
                    })}
                    busy={vyApplyingRetag}
                    disabled={effectiveReadOnly || vyBusy || vySelectedRetagKeys.size === 0}
                    onPress={confirmApplyRetagSuggestions}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Manager-only Create / Edit Form */}
      {canEditBoq ? (
        <View style={{ gap: 8 }}>
          <SecondaryButton
            label={
              formOpen ? t('teamwork.boq.form.closeTrigger') : t('teamwork.boq.form.newTrigger')
            }
            expanded={formOpen}
            disabled={effectiveReadOnly || anyFormMutationBusy}
            onPress={() => {
              if (formOpen) {
                resetForm();
                setFormOpen(false);
              } else {
                resetForm();
                setFormOpen(true);
              }
            }}
          />

          {formOpen ? (
            <View
              style={[
                styles.card,
                { backgroundColor: palette.surface, borderColor: palette.border },
              ]}
            >
              <SectionHeading>
                {editingLineId
                  ? t('teamwork.boq.form.editHeading', { code: formCode || '-' })
                  : t('teamwork.boq.form.createHeading')}
              </SectionHeading>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.codeLabel')}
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
                value={formCode}
                onChangeText={setFormCode}
                placeholder={t('teamwork.boq.form.codePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MAX_BOQ_CODE_LEN}
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.codeLabel')}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.nameLabel')}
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
                value={formName}
                onChangeText={setFormName}
                placeholder={t('teamwork.boq.form.namePlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MAX_BOQ_NAME_LEN}
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.nameLabel')}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.categoryLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {BOQ_CATEGORIES.map((cat) => (
                  <ChoiceChip
                    key={cat}
                    label={t(boqCategoryLabelKey(cat))}
                    selected={formCategory === cat}
                    disabled={effectiveReadOnly || formBusy}
                    onPress={() => setFormCategory(cat)}
                  />
                ))}
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.unitLabel')}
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
                value={formUnit}
                onChangeText={setFormUnit}
                placeholder={t('teamwork.boq.form.unitPlaceholder')}
                placeholderTextColor={palette.muted}
                maxLength={MAX_BOQ_UNIT_LEN}
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.unitLabel')}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.plannedAmountLabel', { currency: projectCurrency })}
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
                value={formPlannedAmount}
                onChangeText={(nextText) => {
                  setFormPlannedAmount(nextText);
                  if (
                    shouldMirrorBoqRevisedFromPlanned({
                      baseline: editingBaseline,
                      revisedTouched,
                    })
                  ) {
                    setFormRevisedAmount(nextText);
                  }
                }}
                placeholder={t('teamwork.boq.form.amountPlaceholder')}
                placeholderTextColor={palette.muted}
                keyboardType="decimal-pad"
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.plannedAmountLabel', {
                  currency: projectCurrency,
                })}
              />

              {editingLineId ? (
                <>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.boq.form.revisedAmountLabel', { currency: projectCurrency })}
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
                    value={formRevisedAmount}
                    onChangeText={(nextText) => {
                      setRevisedTouched(true);
                      setFormRevisedAmount(nextText);
                    }}
                    placeholder={t('teamwork.boq.form.amountPlaceholder')}
                    placeholderTextColor={palette.muted}
                    keyboardType="decimal-pad"
                    editable={!effectiveReadOnly && !formBusy}
                    accessibilityLabel={t('teamwork.boq.form.revisedAmountLabel', {
                      currency: projectCurrency,
                    })}
                  />
                </>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.thresholdLabel')}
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
                value={formThresholdPct}
                onChangeText={setFormThresholdPct}
                keyboardType="number-pad"
                maxLength={3}
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.thresholdLabel')}
              />

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.form.noteLabel')}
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
                value={formNote}
                onChangeText={setFormNote}
                placeholder={t('teamwork.boq.form.notePlaceholder')}
                placeholderTextColor={palette.muted}
                multiline
                maxLength={MAX_BOQ_NOTE_LEN}
                editable={!effectiveReadOnly && !formBusy}
                accessibilityLabel={t('teamwork.boq.form.noteLabel')}
              />

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    editingLineId
                      ? t('teamwork.boq.form.updateSubmit')
                      : t('teamwork.boq.form.createSubmit')
                  }
                  busy={formBusy}
                  disabled={effectiveReadOnly || formBusy}
                  onPress={() => void handleSaveForm()}
                />
                {editingLineId ? (
                  <SecondaryButton
                    label={t('teamwork.boq.form.cancelEdit')}
                    disabled={formBusy}
                    onPress={() => {
                      resetForm();
                      setFormOpen(false);
                    }}
                  />
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Filter Chips */}
      {snapshot ? (
        <View style={styles.actionsRow}>
          {BOQ_FILTER_MODES.map((mode) => (
            <ChoiceChip
              key={mode}
              label={t(boqFilterLabelKey(mode), {
                count: String(filterCounts[mode]),
              })}
              selected={filterMode === mode}
              onPress={() => setFilterMode(mode)}
            />
          ))}
        </View>
      ) : null}

      {/* BOQ Lines List */}
      {!snapshot ? null : lines.length === 0 && !loading ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.boq.emptyTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.boq.emptyBody')}</Body>
        </View>
      ) : visibleLines.length === 0 && !loading ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Body tone="muted">{t('teamwork.boq.emptyFilter')}</Body>
        </View>
      ) : (
        visibleLines.map((line) => {
          const displayStatus = deriveBudgetLineDisplayStatus(line);
          const barWidthPct = computeBoqProgressBarWidthPct(line.exposureUtilizationPct);
          const remainingNeg = (compareDecimalStrings(line.remainingAmount, '0', 4) ?? 0) < 0;
          const barColor =
            displayStatus === 'over_budget'
              ? palette.danger
              : displayStatus === 'over_committed' || displayStatus === 'warning'
                ? palette.warning
                : palette.primary;
          const archiveBusy = busyKeys.has(`boq:status:${line.id}:archived`);
          const lockBusy = busyKeys.has(`boq:status:${line.id}:locked`);
          const activeBusy = busyKeys.has(`boq:status:${line.id}:active`);
          const statusBusy = archiveBusy || lockBusy || activeBusy;

          return (
            <View
              key={line.id}
              style={[
                styles.card,
                {
                  backgroundColor: palette.surface,
                  borderColor:
                    displayStatus === 'over_budget' ? palette.danger : palette.border,
                },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {`[${line.code}] ${line.name}`}
              </Text>

              <View style={styles.actionsRow}>
                <Badge label={t(boqCategoryLabelKey(line.category))} tone="info" />
                <Badge
                  label={t(boqDisplayStatusLabelKey(displayStatus))}
                  tone={boqDisplayStatusTone(displayStatus)}
                />
                {line.status !== 'active' ? (
                  <Badge
                    label={t(boqStatusLabelKey(line.status))}
                    tone={line.status === 'archived' ? 'warn' : 'info'}
                  />
                ) : null}
              </View>

              <View
                accessibilityRole="progressbar"
                accessibilityValue={{ min: 0, max: 100, now: barWidthPct }}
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
                    width: `${barWidthPct}%`,
                    backgroundColor: barColor,
                  }}
                />
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {line.exposureUtilizationPct !== null
                  ? t('teamwork.boq.line.utilization', {
                      pct: line.exposureUtilizationPct,
                      threshold: String(line.alertThresholdPct),
                    })
                  : t('teamwork.boq.line.utilizationNoBudget', {
                      threshold: String(line.alertThresholdPct),
                    })}
              </Text>

              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.boq.line.plannedRevised', {
                  planned: formatMoney(line.plannedAmount, line.currency, locale),
                  revised: formatMoney(line.revisedAmount, line.currency, locale),
                })}
              </Text>
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('teamwork.boq.line.actualCommitted', {
                  actual: formatMoney(line.actualAmount, line.currency, locale),
                  committed: formatMoney(line.committedAmount, line.currency, locale),
                })}
              </Text>
              <Text
                style={[
                  styles.meta,
                  { color: remainingNeg ? palette.danger : palette.success, fontWeight: '600' },
                ]}
              >
                {t('teamwork.boq.line.remaining', {
                  remaining: formatMoney(line.remainingAmount, line.currency, locale),
                })}
              </Text>

              {line.plannedQuantity && line.plannedUnitRate ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.boq.line.qtyRate', {
                    qty: formatQuantityCompact(line.plannedQuantity),
                    unit: line.unit ?? '',
                    rate: formatMoney(line.plannedUnitRate, line.currency, locale),
                  })}
                </Text>
              ) : null}

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.boq.line.linkedCounts', {
                  expenses: String(line.expenseCount),
                  materials: String(line.materialIssueCount),
                  workOrders: String(line.openWorkOrderCount),
                  advances: String(line.openAdvanceCount),
                })}
              </Text>

              {line.note ? (
                <Text style={[styles.meta, { color: palette.muted }]}>{line.note}</Text>
              ) : null}

              {canEditBoq ? (
                <View style={styles.actionsRow}>
                  {line.status === 'active' ? (
                    <>
                      <SecondaryButton
                        label={t('teamwork.boq.line.editAction')}
                        disabled={effectiveReadOnly || statusBusy || anyFormMutationBusy}
                        onPress={() => openEditForm(line)}
                      />
                      <SecondaryButton
                        label={t('teamwork.boq.line.lockAction')}
                        busy={lockBusy}
                        disabled={effectiveReadOnly || statusBusy}
                        onPress={() => void handleChangeLineStatus(line, 'locked')}
                      />
                      <DangerButton
                        label={t('teamwork.boq.line.archiveAction')}
                        busy={archiveBusy}
                        disabled={effectiveReadOnly || statusBusy}
                        onPress={() => confirmArchiveLine(line)}
                      />
                    </>
                  ) : line.status === 'locked' ? (
                    <SecondaryButton
                      label={t('teamwork.boq.line.unlockAction')}
                      busy={activeBusy}
                      disabled={effectiveReadOnly || statusBusy}
                      onPress={() => void handleChangeLineStatus(line, 'active')}
                    />
                  ) : (
                    <SecondaryButton
                      label={t('teamwork.boq.line.restoreAction')}
                      busy={activeBusy}
                      disabled={effectiveReadOnly || statusBusy}
                      onPress={() => void handleChangeLineStatus(line, 'active')}
                    />
                  )}
                </View>
              ) : null}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}
