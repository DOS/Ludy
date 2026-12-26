// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 2 (#11386): Project Materials & Warehouse Stock Consumption Card.
// Works 100% standalone when Finance is OFF and AI is OFF; reveals Finance warehouse catalog picker,
// existing outbound stock-move linking, provisional unit-cost badges, and month-end cost sync when Finance is ON.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_MATERIAL_ITEM_CODE_MAX,
  PROJECT_MATERIAL_ITEM_NAME_MAX,
  PROJECT_MATERIAL_LIST_LIMIT,
  PROJECT_MATERIAL_NOTE_MAX,
  PROJECT_MATERIAL_RETURN_NOTE_MAX,
  PROJECT_MATERIAL_STATUSES_CONTRACT,
  PROJECT_MATERIAL_UNIT_MAX,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectMaterialFinanceCatalogResult,
  type ProjectMaterialGetResult,
  type ProjectMaterialIssue,
  type ProjectMaterialListResult,
  type ProjectMaterialReturnKindContract,
  type ProjectMaterialStatusContract,
  type ProjectMaterialSyncCursor,
  type ProjectMaterialSyncFinanceCostsResult,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { parseExchangeRate } from '../../lib/exchange-rate.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker, formatDecimalMoney } from '../../lib/projects-time.ts';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { useFinanceAppEnabled } from '../project-acceptance-sign-handoff.tsx';
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';

const ZERO = new Decimal(0);
const MAX_MATERIAL_SYNC_BATCHES = 50;
const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;
const NON_NEGATIVE_COST_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function invalidateMaterialQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

export interface MaterialFinanceCostSyncLoopResult {
  batches: number;
  checkedCount: number;
  processedCount: number;
  updatedCount: number;
  finalizedCount: number;
  stillProvisionalCount: number;
  remainingProvisionalCount: number;
  stoppedEarly: boolean;
}

export async function runMaterialFinanceCostSyncLoop(
  invokeBatch: (input: {
    projectId: string;
    cursor?: ProjectMaterialSyncCursor;
    exchangeRate?: string;
    idempotencyKey: string;
  }) => Promise<ProjectMaterialSyncFinanceCostsResult>,
  params: {
    projectId: string;
    exchangeRate?: string | undefined;
    isCancelled?: () => boolean;
    maxBatches?: number;
  },
): Promise<MaterialFinanceCostSyncLoopResult> {
  const maxBatches = params.maxBatches ?? MAX_MATERIAL_SYNC_BATCHES;
  let cursor: ProjectMaterialSyncCursor | undefined;
  let prevCursorKey: string | null = null;
  let batches = 0;
  let checkedCount = 0;
  let processedCount = 0;
  let updatedCount = 0;
  let finalizedCount = 0;
  let stillProvisionalCount = 0;
  let remainingProvisionalCount = 0;
  let stoppedEarly = false;

  while (batches < maxBatches) {
    if (params.isCancelled?.()) {
      stoppedEarly = true;
      break;
    }
    const res = await invokeBatch({
      projectId: params.projectId,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(params.exchangeRate !== undefined ? { exchangeRate: params.exchangeRate } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    batches += 1;
    checkedCount += res.checkedCount;
    processedCount += res.processedCount;
    updatedCount += res.updatedCount;
    finalizedCount += res.finalizedCount;
    stillProvisionalCount += res.stillProvisionalCount;
    remainingProvisionalCount = res.remainingProvisionalCount;

    if (params.isCancelled?.()) {
      stoppedEarly = true;
      break;
    }
    if (!res.hasMore || res.nextCursor === null) {
      break;
    }
    const nextKey = `${res.nextCursor.issuedOn}:${res.nextCursor.id}`;
    if (nextKey === prevCursorKey) {
      stoppedEarly = true;
      break;
    }
    prevCursorKey = nextKey;
    cursor = res.nextCursor;
    if (batches >= maxBatches) {
      stoppedEarly = true;
    }
  }

  return {
    batches,
    checkedCount,
    processedCount,
    updatedCount,
    finalizedCount,
    stillProvisionalCount,
    remainingProvisionalCount,
    stoppedEarly,
  };
}

function statusBadgeVariant(
  status: ProjectMaterialStatusContract,
): 'brand' | 'warning' | 'success' | 'outline' {
  if (status === 'issued') return 'brand';
  if (status === 'partially_returned') return 'warning';
  if (status === 'fully_returned') return 'success';
  return 'outline';
}

export interface ProjectMaterialsCardProject {
  id: string;
  name: string;
  status: ProjectStatus;
}

export interface ProjectMaterialsCardProps {
  slug?: string | undefined;
  projectId: string;
  project?: ProjectMaterialsCardProject | undefined;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  financeEnabled?: boolean | undefined;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
  initialListData?: ProjectMaterialListResult | undefined;
  initialCatalogData?: ProjectMaterialFinanceCatalogResult | undefined;
}

type IssueFormMode = 'manual' | 'finance_stock' | 'link_move';

interface IssueDraft {
  mode: IssueFormMode;
  budgetLineId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  issuedOn: string;
  warehouseId: string;
  financeStockItemId: string;
  financeStockMoveId: string;
  exchangeRate: string;
  note: string;
}

interface EditManualDraft {
  budgetLineId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  quantity: string;
  unitCost: string;
  issuedOn: string;
  note: string;
}

interface ReturnDraft {
  returnKind: ProjectMaterialReturnKindContract;
  quantity: string;
  returnedOn: string;
  returnNote: string;
  syncFinanceStock: boolean;
}

function MaterialReturnHistory({
  projectId,
  issueId,
  unit,
}: {
  projectId: string;
  issueId: string;
  unit: string;
}) {
  const t = useTranslations('projects.materials');
  const f = useFormat();

  const detailQuery = useQuery<ProjectMaterialGetResult>({
    ...orpc.projects.materials.get.queryOptions({ input: { projectId, issueId } }),
    retry: false,
  });

  if (detailQuery.isPending) {
    return <RowsSkeleton rows={1} />;
  }
  if (detailQuery.error) {
    return <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>;
  }
  const returns = detailQuery.data?.returns ?? [];
  if (returns.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid={`material-history-empty-${issueId}`}>
        {t('historyEmpty')}
      </p>
    );
  }

  return (
    <ul className="space-y-1.5 border-t border-border/60 pt-2" data-testid={`material-history-${issueId}`}>
      {returns.map((item) => (
        <li
          key={item.id}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={item.returnKind === 'void' ? 'outline' : 'secondary'}
              className="h-5 px-1.5 text-xs"
            >
              {t(`returnKinds.${item.returnKind}`)}
            </Badge>
            <span className="tabular-nums text-muted-foreground">{f.date(`${item.returnedOn}T00:00:00Z`)}</span>
            {item.financeReturnMoveId !== null && (
              <Badge variant="success" className="h-5 px-1.5 text-xs">
                {t('financeSyncedBadge')}
              </Badge>
            )}
            {item.returnNote && <span className="text-muted-foreground">{item.returnNote}</span>}
          </div>
          <span className="font-semibold text-foreground tabular-nums">
            {item.quantity} {unit}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ProjectMaterialsCard({
  slug,
  projectId,
  project,
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  financeEnabled,
  budgetLines,
  initialListData,
  initialCatalogData,
}: ProjectMaterialsCardProps) {
  const t = useTranslations('projects.materials');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';

  const isArchived = project?.status === 'archived';
  const effectiveCanManage = canManage && !isArchived;
  const detectedFinanceEnabled = useFinanceAppEnabled(canView && financeEnabled === undefined);
  const effectiveFinanceEnabled = financeEnabled ?? detectedFinanceEnabled;

  const [statusFilter, setStatusFilter] = useState<'' | ProjectMaterialStatusContract>('');
  const [extraIssues, setExtraIssues] = useState<ProjectMaterialIssue[]>([]);
  const [extraHasMore, setExtraHasMore] = useState<boolean | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);
  const paginationEpochRef = useRef(0);

  const [issueOpen, setIssueOpen] = useState(false);
  const [issueDraft, setIssueDraft] = useState<IssueDraft>(() => ({
    mode: 'manual',
    budgetLineId: '',
    itemCode: '',
    itemName: '',
    unit: '',
    quantity: '',
    unitCost: '',
    issuedOn: todayLocalIsoDate(),
    warehouseId: '',
    financeStockItemId: '',
    financeStockMoveId: '',
    exchangeRate: '',
    note: '',
  }));
  const [issueError, setIssueError] = useState<string | null>(null);
  const issueFormRef = useRef<HTMLFormElement>(null);
  const issueIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [editingTarget, setEditingTarget] = useState<ProjectMaterialIssue | null>(null);
  const [editDraft, setEditDraft] = useState<EditManualDraft>({
    budgetLineId: '',
    itemCode: '',
    itemName: '',
    unit: '',
    quantity: '',
    unitCost: '',
    issuedOn: todayLocalIsoDate(),
    note: '',
  });
  const [editError, setEditError] = useState<string | null>(null);
  const editFormRef = useRef<HTMLFormElement>(null);
  const editIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [returnTarget, setReturnTarget] = useState<ProjectMaterialIssue | null>(null);
  const [returnDraft, setReturnDraft] = useState<ReturnDraft>(() => ({
    returnKind: 'partial_return',
    quantity: '',
    returnedOn: todayLocalIsoDate(),
    returnNote: '',
    syncFinanceStock: true,
  }));
  const [returnError, setReturnError] = useState<string | null>(null);
  const returnFormRef = useRef<HTMLFormElement>(null);
  const returnIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [syncRateOpen, setSyncRateOpen] = useState(false);
  const [syncRateInput, setSyncRateInput] = useState('');
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncingCosts, setSyncingCosts] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [debouncedCatalogSearch, setDebouncedCatalogSearch] = useState('');
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<ReadonlySet<string>>(() => new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    paginationEpochRef.current += 1;
    setExtraIssues([]);
    setExtraHasMore(null);
    setLoadingMore(false);
    setLoadMoreError(null);
    setIssueOpen(false);
    setIssueError(null);
    setEditingTarget(null);
    setEditError(null);
    setReturnTarget(null);
    setReturnError(null);
    setSyncRateOpen(false);
    setSyncRateInput('');
    setSyncError(null);
    setSyncNotice(null);
    setCatalogSearch('');
    setDebouncedCatalogSearch('');
    setExpandedHistoryIds(new Set());
  }, [projectId]);

  useEffect(() => {
    const trimmed = catalogSearch.trim();
    const timer = setTimeout(() => {
      setDebouncedCatalogSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [catalogSearch]);

  const listInput = {
    projectId,
    ...(statusFilter !== '' ? { status: statusFilter } : {}),
    limit: PROJECT_MATERIAL_LIST_LIMIT,
    offset: 0,
  };

  const listQueryOptions = orpc.projects.materials.list.queryOptions({ input: listInput });
  const listQuery = useQuery<ProjectMaterialListResult>({
    queryKey: listQueryOptions.queryKey,
    queryFn: listQueryOptions.queryFn,
    enabled: canView && projectId !== '' && initialListData === undefined,
    ...(initialListData !== undefined ? { initialData: initialListData } : {}),
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () => readLiveOrgSlug()),
  });

  const budgetLinesQuery = useQuery({
    ...orpc.projects.budgetLines.list.queryOptions({
      input: { projectId, includeArchived: true },
    }),
    enabled: canView && projectId !== '' && budgetLines === undefined,
    staleTime: 60_000,
    retry: false,
  });

  const resolvedBudgetLines = useMemo<readonly ProjectBudgetLine[]>(
    () =>
      budgetLines ??
      (Array.isArray(budgetLinesQuery.data?.lines) ? budgetLinesQuery.data.lines : []),
    [budgetLines, budgetLinesQuery.data?.lines],
  );
  const budgetLineById = useMemo(() => {
    const map = new Map<string, ProjectBudgetLine>();
    for (const line of resolvedBudgetLines) map.set(line.id, line);
    return map;
  }, [resolvedBudgetLines]);
  const selectableIssueBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === issueDraft.budgetLineId,
      ),
    [resolvedBudgetLines, issueDraft.budgetLineId],
  );
  const selectableEditBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === editDraft.budgetLineId,
      ),
    [resolvedBudgetLines, editDraft.budgetLineId],
  );

  const data = listQuery.data ?? initialListData;
  const summary = data?.summary;
  const effectiveCurrency = data?.projectCurrency ?? projectCurrency;
  const canDirectStockWrite = data?.canDirectStockWrite ?? initialCatalogData?.canDirectStockWrite ?? false;

  const catalogMonth = isCalendarDate(issueDraft.issuedOn)
    ? issueDraft.issuedOn.slice(0, 7)
    : todayLocalIsoDate().slice(0, 7);

  const catalogQueryEnabled =
    canView &&
    projectId !== '' &&
    effectiveFinanceEnabled &&
    (issueOpen || syncRateOpen || Boolean(summary?.hasProvisionalCost)) &&
    initialCatalogData === undefined;

  const catalogQueryOptions = orpc.projects.materials.financeCatalog.queryOptions({
    input: {
      projectId,
      month: catalogMonth,
      ...(debouncedCatalogSearch !== '' ? { search: debouncedCatalogSearch } : {}),
      ...(issueDraft.warehouseId !== '' ? { warehouseId: issueDraft.warehouseId } : {}),
      ...(issueDraft.mode === 'link_move' && issueDraft.financeStockItemId !== ''
        ? { itemId: issueDraft.financeStockItemId }
        : {}),
    },
  });
  const catalogQuery = useQuery<ProjectMaterialFinanceCatalogResult>({
    queryKey: catalogQueryOptions.queryKey,
    queryFn: catalogQueryOptions.queryFn,
    enabled: catalogQueryEnabled,
    ...(initialCatalogData !== undefined ? { initialData: initialCatalogData } : {}),
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () => readLiveOrgSlug()),
    retry: false,
  });

  const catalogData = catalogQuery.data ?? initialCatalogData;
  const catalogFinanceEnabled = catalogData ? catalogData.financeEnabled : effectiveFinanceEnabled;
  const bookCurrency = catalogData?.bookCurrency ?? 'VND';
  const needsFxRate = effectiveCurrency !== bookCurrency;

  const issues = useMemo(() => {
    const pageOne = data?.items ?? [];
    if (extraIssues.length === 0) return pageOne;
    const seen = new Set(pageOne.map((i) => i.id));
    return [...pageOne, ...extraIssues.filter((i) => !seen.has(i.id))];
  }, [data?.items, extraIssues]);

  const totalCount = data?.totalCount ?? issues.length;
  const hasMore = (extraHasMore ?? (data?.hasMore ?? false)) && issues.length < totalCount;

  const selectedCatalogItem = useMemo(
    () => (catalogData?.items ?? []).find((item) => item.id === issueDraft.financeStockItemId) ?? null,
    [catalogData?.items, issueDraft.financeStockItemId],
  );

  const issueMutation = useMutation(orpc.projects.materials.issue.mutationOptions());
  const linkMoveMutation = useMutation(orpc.projects.materials.linkFinanceMove.mutationOptions());
  const updateManualMutation = useMutation(orpc.projects.materials.updateManual.mutationOptions());
  const returnMutation = useMutation(orpc.projects.materials.returnMaterial.mutationOptions());
  const syncCostsMutation = useMutation(orpc.projects.materials.syncFinanceCosts.mutationOptions());

  if (!canView) return null;

  const resetPagination = () => {
    paginationEpochRef.current += 1;
    setLoadingMore(false);
    setExtraIssues([]);
    setExtraHasMore(null);
    setLoadMoreError(null);
  };

  const handleLoadMore = async () => {
    if (loadingMore || !hasMore) return;
    const reqEpoch = paginationEpochRef.current;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const nextPage = await queryClient.fetchQuery(
        orpc.projects.materials.list.queryOptions({
          input: {
            projectId,
            ...(statusFilter !== '' ? { status: statusFilter } : {}),
            limit: PROJECT_MATERIAL_LIST_LIMIT,
            offset: issues.length,
          },
        }),
      );
      if (
        !mountedRef.current ||
        paginationEpochRef.current !== reqEpoch ||
        getCacheEpoch(queryClient) !== originEpoch ||
        !isSameOrgContext(originLiveOrg)
      ) {
        return;
      }
      setExtraIssues((prev) => [...prev, ...nextPage.items]);
      setExtraHasMore(nextPage.hasMore);
    } catch (err) {
      if (mountedRef.current && paginationEpochRef.current === reqEpoch) {
        setLoadMoreError(err);
      }
    } finally {
      if (mountedRef.current && paginationEpochRef.current === reqEpoch) {
        setLoadingMore(false);
      }
    }
  };

  const toggleHistory = (issueId: string) => {
    setExpandedHistoryIds((prev) => {
      const next = new Set(prev);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  };

  const handleIssueSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || issueMutation.isPending || linkMoveMutation.isPending || hasInvalidDate(event.currentTarget)) {
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    if (issueDraft.mode === 'manual') {
      const itemName = issueDraft.itemName.trim();
      const unit = issueDraft.unit.trim();
      const quantity = issueDraft.quantity.trim();
      const unitCost = issueDraft.unitCost.trim();
      const issuedOn = issueDraft.issuedOn.trim();

      if (itemName === '') {
        setIssueError(t('itemNameRequiredError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (unit === '') {
        setIssueError(t('unitRequiredError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (!POSITIVE_QTY_6_RE.test(quantity)) {
        setIssueError(t('quantityInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (!NON_NEGATIVE_COST_4_RE.test(unitCost)) {
        setIssueError(t('unitCostInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (!isCalendarDate(issuedOn)) {
        setIssueError(t('dateInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }

      setIssueError(null);
      issueMutation.mutate(
        {
          projectId,
          sourceKind: 'manual',
          ...(issueDraft.budgetLineId !== '' ? { budgetLineId: issueDraft.budgetLineId } : {}),
          ...(issueDraft.itemCode.trim() !== '' ? { itemCode: issueDraft.itemCode.trim() } : {}),
          itemName,
          unit,
          issuedOn,
          quantity,
          unitCost,
          ...(issueDraft.note.trim() !== '' ? { note: issueDraft.note.trim() } : {}),
          idempotencyKey: issueIdempotencyRef.current.current(),
        },
        {
          onSuccess: () => {
            if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
            issueIdempotencyRef.current.rotate();
            if (mountedRef.current) {
              setIssueOpen(false);
              resetPagination();
              setIssueDraft((prev) => ({
                ...prev,
                budgetLineId: '',
                itemCode: '',
                itemName: '',
                unit: '',
                quantity: '',
                unitCost: '',
                note: '',
              }));
            }
            invalidateMaterialQueries();
          },
        },
      );
      return;
    }

    if (issueDraft.mode === 'finance_stock') {
      const quantity = issueDraft.quantity.trim();
      const issuedOn = issueDraft.issuedOn.trim();
      if (issueDraft.financeStockItemId === '' || !selectedCatalogItem) {
        setIssueError(t('stockItemRequiredError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (selectedCatalogItem.trackLots) {
        setIssueError(t('lotTrackedDirectHint'));
        return;
      }
      if (!POSITIVE_QTY_6_RE.test(quantity)) {
        setIssueError(t('quantityInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      if (!isCalendarDate(issuedOn)) {
        setIssueError(t('dateInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      let parsedRate: string | undefined;
      if (needsFxRate) {
        const normalized = parseExchangeRate(issueDraft.exchangeRate.trim());
        if (normalized === null) {
          setIssueError(t('exchangeRateInvalidError'));
          focusFirstInvalid(issueFormRef.current);
          return;
        }
        parsedRate = normalized;
      }

      setIssueError(null);
      issueMutation.mutate(
        {
          projectId,
          sourceKind: 'finance_stock',
          ...(issueDraft.budgetLineId !== '' ? { budgetLineId: issueDraft.budgetLineId } : {}),
          financeStockItemId: issueDraft.financeStockItemId,
          ...(issueDraft.warehouseId !== '' ? { financeWarehouseId: issueDraft.warehouseId } : {}),
          issuedOn,
          quantity,
          ...(parsedRate !== undefined ? { exchangeRate: parsedRate } : {}),
          ...(issueDraft.note.trim() !== '' ? { note: issueDraft.note.trim() } : {}),
          idempotencyKey: issueIdempotencyRef.current.current(),
        },
        {
          onSuccess: () => {
            if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
            issueIdempotencyRef.current.rotate();
            if (mountedRef.current) {
              setIssueOpen(false);
              resetPagination();
              setIssueDraft((prev) => ({
                ...prev,
                budgetLineId: '',
                quantity: '',
                financeStockMoveId: '',
                note: '',
              }));
            }
            invalidateMaterialQueries();
          },
        },
      );
      return;
    }

    // mode === 'link_move'
    if (issueDraft.financeStockItemId === '' || !selectedCatalogItem) {
      setIssueError(t('stockItemRequiredError'));
      focusFirstInvalid(issueFormRef.current);
      return;
    }
    if (issueDraft.financeStockMoveId === '') {
      setIssueError(t('stockMoveRequiredError'));
      focusFirstInvalid(issueFormRef.current);
      return;
    }
    let parsedRate: string | undefined;
    if (needsFxRate) {
      const normalized = parseExchangeRate(issueDraft.exchangeRate.trim());
      if (normalized === null) {
        setIssueError(t('exchangeRateInvalidError'));
        focusFirstInvalid(issueFormRef.current);
        return;
      }
      parsedRate = normalized;
    }

    setIssueError(null);
    linkMoveMutation.mutate(
      {
        projectId,
        ...(issueDraft.budgetLineId !== '' ? { budgetLineId: issueDraft.budgetLineId } : {}),
        financeStockItemId: issueDraft.financeStockItemId,
        financeStockMoveId: issueDraft.financeStockMoveId,
        ...(parsedRate !== undefined ? { exchangeRate: parsedRate } : {}),
        ...(issueDraft.note.trim() !== '' ? { note: issueDraft.note.trim() } : {}),
        idempotencyKey: issueIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          issueIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setIssueOpen(false);
            resetPagination();
            setIssueDraft((prev) => ({
              ...prev,
              budgetLineId: '',
              financeStockMoveId: '',
              note: '',
            }));
          }
          invalidateMaterialQueries();
        },
      },
    );
  };

  const handleEditManualSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !editingTarget || updateManualMutation.isPending || hasInvalidDate(event.currentTarget)) {
      return;
    }

    const itemName = editDraft.itemName.trim();
    const unit = editDraft.unit.trim();
    const quantity = editDraft.quantity.trim();
    const unitCost = editDraft.unitCost.trim();
    const issuedOn = editDraft.issuedOn.trim();

    if (itemName === '') {
      setEditError(t('itemNameRequiredError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (unit === '') {
      setEditError(t('unitRequiredError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!POSITIVE_QTY_6_RE.test(quantity)) {
      setEditError(t('quantityInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!NON_NEGATIVE_COST_4_RE.test(unitCost)) {
      setEditError(t('unitCostInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!isCalendarDate(issuedOn)) {
      setEditError(t('dateInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }

    setEditError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    updateManualMutation.mutate(
      {
        projectId,
        issueId: editingTarget.id,
        budgetLineId: editDraft.budgetLineId === '' ? null : editDraft.budgetLineId,
        itemCode: editDraft.itemCode.trim() === '' ? null : editDraft.itemCode.trim(),
        itemName,
        unit,
        issuedOn,
        quantity,
        unitCost,
        note: editDraft.note.trim() === '' ? null : editDraft.note.trim(),
        idempotencyKey: editIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          editIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setEditingTarget(null);
            resetPagination();
          }
          invalidateMaterialQueries();
        },
      },
    );
  };

  const handleReturnSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !returnTarget || returnMutation.isPending || hasInvalidDate(event.currentTarget)) {
      return;
    }

    const returnedOn = returnDraft.returnedOn.trim();
    if (!isCalendarDate(returnedOn)) {
      setReturnError(t('dateInvalidError'));
      focusFirstInvalid(returnFormRef.current);
      return;
    }

    let qtyToSend: string | undefined;
    if (returnDraft.returnKind === 'partial_return') {
      const q = returnDraft.quantity.trim();
      if (!POSITIVE_QTY_6_RE.test(q)) {
        setReturnError(t('quantityInvalidError'));
        focusFirstInvalid(returnFormRef.current);
        return;
      }
      if (money(q).greaterThan(money(returnTarget.netQuantity))) {
        setReturnError(t('returnExceedsError'));
        focusFirstInvalid(returnFormRef.current);
        return;
      }
      qtyToSend = q;
    }

    setReturnError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    returnMutation.mutate(
      {
        projectId,
        issueId: returnTarget.id,
        returnKind: returnDraft.returnKind,
        returnedOn,
        ...(qtyToSend !== undefined ? { quantity: qtyToSend } : {}),
        ...(returnDraft.returnNote.trim() !== '' ? { returnNote: returnDraft.returnNote.trim() } : {}),
        ...(returnTarget.sourceKind === 'finance_stock' && canDirectStockWrite
          ? { syncFinanceStock: returnDraft.syncFinanceStock }
          : {}),
        idempotencyKey: returnIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          returnIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setReturnTarget(null);
            resetPagination();
          }
          invalidateMaterialQueries();
        },
      },
    );
  };

  const runSyncFinanceCosts = async (exchangeRate?: string) => {
    if (!effectiveCanManage || syncingCosts || syncCostsMutation.isPending) return;
    setSyncError(null);
    setSyncNotice(null);
    setSyncingCosts(true);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    const isCancelled = () =>
      !mountedRef.current ||
      getCacheEpoch(queryClient) !== originEpoch ||
      !isSameOrgContext(originLiveOrg);

    let completedBatches = 0;
    try {
      const res = await runMaterialFinanceCostSyncLoop(
        async (batchInput) => {
          const batchRes = await syncCostsMutation.mutateAsync(batchInput);
          completedBatches += 1;
          return batchRes;
        },
        { projectId, exchangeRate, isCancelled },
      );
      if (isCancelled()) return;
      setSyncRateOpen(false);
      setSyncRateInput('');
      setSyncNotice(
        res.stoppedEarly && res.remainingProvisionalCount > 0
          ? t('syncCostsPartialNotice', {
              updated: String(res.updatedCount),
              finalized: String(res.finalizedCount),
              remaining: String(res.remainingProvisionalCount),
            })
          : t('syncCostsDoneNotice', {
              updated: String(res.updatedCount),
              finalized: String(res.finalizedCount),
            }),
      );
      resetPagination();
      invalidateMaterialQueries();
    } catch (err) {
      if (completedBatches > 0 && !isCancelled()) {
        resetPagination();
        invalidateMaterialQueries();
      }
      if (mountedRef.current) {
        setSyncError(errorMessage(err));
      }
    } finally {
      if (mountedRef.current) {
        setSyncingCosts(false);
      }
    }
  };

  const handleSyncButtonClick = () => {
    if (needsFxRate) {
      setSyncRateOpen((prev) => !prev);
      setSyncError(null);
      return;
    }
    void runSyncFinanceCosts();
  };

  const handleSyncRateSubmit = (event: FormEvent) => {
    event.preventDefault();
    const normalized = parseExchangeRate(syncRateInput.trim());
    if (normalized === null) {
      setSyncError(t('exchangeRateInvalidError'));
      return;
    }
    void runSyncFinanceCosts(normalized);
  };

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-materials-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
            {summary && summary.activeIssueCount > 0 && (
              <Badge variant="brand" className="text-xs tabular-nums" data-testid="materials-active-count-badge">
                {t('activeCountBadge', { count: String(summary.activeIssueCount) })}
              </Badge>
            )}
            {summary && summary.hasProvisionalCost && (
              <Badge variant="warning" className="text-xs tabular-nums" data-testid="materials-provisional-badge">
                {t('provisionalCountBadge', { count: String(summary.provisionalCount) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={t('filterStatusLabel')}
            value={statusFilter}
            onChange={(e) => {
              resetPagination();
              setStatusFilter(e.target.value as '' | ProjectMaterialStatusContract);
            }}
            className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
            data-testid="materials-status-filter"
          >
            <NativeSelectOption value="">{t('filterAllStatuses')}</NativeSelectOption>
            {PROJECT_MATERIAL_STATUSES_CONTRACT.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {t(`statuses.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {effectiveCanManage && catalogFinanceEnabled && summary?.hasProvisionalCost && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              loading={syncingCosts || syncCostsMutation.isPending}
              onClick={handleSyncButtonClick}
              data-testid="materials-sync-costs-btn"
            >
              {syncingCosts || syncCostsMutation.isPending ? t('syncingCostsBtn') : t('syncCostsBtn')}
            </Button>
          )}

          {effectiveCanManage && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => {
                setIssueError(null);
                issueMutation.reset();
                linkMoveMutation.reset();
                setEditingTarget(null);
                setReturnTarget(null);
                setIssueOpen((prev) => !prev);
                setIssueDraft((prev) => ({
                  ...prev,
                  mode:
                    catalogFinanceEnabled && canDirectStockWrite
                      ? 'finance_stock'
                      : prev.mode === 'finance_stock' && !canDirectStockWrite
                        ? 'manual'
                        : prev.mode,
                }));
              }}
              data-testid="materials-issue-toggle-btn"
            >
              {issueOpen ? t('cancelBtn') : t('issueBtn')}
            </Button>
          )}
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiNetCostLabel')}</p>
            <p
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="materials-net-cost-total"
            >
              {formatDecimalMoney(summary.totalNetCostAmount, locale)} {effectiveCurrency}
            </p>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiIssuedCountLabel')}</p>
            <p
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="materials-active-count"
            >
              {t('kpiIssuedCountValue', {
                active: String(summary.activeIssueCount),
                total: String(summary.totalIssuedCount),
              })}
            </p>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiSourceSplitLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {t('kpiSourceSplitValue', {
                warehouse: String(summary.financeStockCount),
                manual: String(summary.manualCount),
              })}
            </p>
          </div>
        </div>
      )}

      {effectiveCanManage && catalogFinanceEnabled && !canDirectStockWrite && (
        <Alert className="border-warning/40 bg-warning/10" data-testid="materials-non-admin-hint">
          <AlertDescription className="text-xs text-foreground">{t('nonAdminStockHint')}</AlertDescription>
        </Alert>
      )}

      {syncNotice && (
        <Alert className="border-border bg-muted/30" data-testid="materials-sync-notice">
          <AlertDescription className="text-xs text-foreground">{syncNotice}</AlertDescription>
        </Alert>
      )}

      {syncError && <ErrorText>{syncError}</ErrorText>}

      {syncRateOpen && effectiveCanManage && catalogFinanceEnabled && (
        <form
          noValidate
          onSubmit={handleSyncRateSubmit}
          aria-labelledby={`${idPrefix}-sync-rate-title`}
          className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="materials-sync-rate-form"
        >
          <p id={`${idPrefix}-sync-rate-title`} className="text-xs font-medium text-foreground">
            {t('syncRatePromptTitle', { currency: effectiveCurrency, bookCurrency })}
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-sync-rate`} className="text-xs">
                {t('exchangeRateLabel', { currency: effectiveCurrency, bookCurrency })}
              </Label>
              <Input
                id={`${idPrefix}-sync-rate`}
                type="text"
                inputMode="decimal"
                value={syncRateInput}
                placeholder={t('exchangeRatePlaceholder')}
                onChange={(e) => {
                  setSyncError(null);
                  setSyncRateInput(e.target.value);
                }}
                className="min-h-11 w-44 text-xs tabular-nums"
              />
            </div>
            <Button type="submit" size="sm" className="min-h-11 text-xs" loading={syncingCosts || syncCostsMutation.isPending}>
              {t('confirmSyncCostsBtn')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs"
              onClick={() => setSyncRateOpen(false)}
            >
              {t('cancelBtn')}
            </Button>
          </div>
        </form>
      )}

      {effectiveCanManage && issueOpen && (
        <form
          ref={issueFormRef}
          noValidate
          onSubmit={handleIssueSubmit}
          aria-labelledby={`${idPrefix}-issue-form-title`}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="material-issue-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 id={`${idPrefix}-issue-form-title`} className="text-xs font-semibold text-foreground">
              {t('issueFormTitle')}
            </h4>
            {catalogFinanceEnabled && (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('sourceModeLabel')}>
                {canDirectStockWrite && (
                  <Button
                    type="button"
                    size="sm"
                    variant={issueDraft.mode === 'finance_stock' ? 'secondary' : 'outline'}
                    className="min-h-11 text-xs md:min-h-8"
                    aria-pressed={issueDraft.mode === 'finance_stock'}
                    onClick={() => {
                      setIssueError(null);
                      issueIdempotencyRef.current.rotate();
                      setIssueDraft((prev) => ({ ...prev, mode: 'finance_stock' }));
                    }}
                    data-testid="material-mode-finance-stock"
                  >
                    {t('modes.financeStock')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={issueDraft.mode === 'link_move' ? 'secondary' : 'outline'}
                  className="min-h-11 text-xs md:min-h-8"
                  aria-pressed={issueDraft.mode === 'link_move'}
                  onClick={() => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, mode: 'link_move' }));
                  }}
                  data-testid="material-mode-link-move"
                >
                  {t('modes.linkMove')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={issueDraft.mode === 'manual' ? 'secondary' : 'outline'}
                  className="min-h-11 text-xs md:min-h-8"
                  aria-pressed={issueDraft.mode === 'manual'}
                  onClick={() => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, mode: 'manual' }));
                  }}
                  data-testid="material-mode-manual"
                >
                  {t('modes.manual')}
                </Button>
              </div>
            )}
          </div>

          {issueDraft.mode === 'manual' ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-item-name`} className="text-xs">
                  {t('itemNameLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-item-name`}
                  name="itemName"
                  required
                  maxLength={PROJECT_MATERIAL_ITEM_NAME_MAX}
                  value={issueDraft.itemName}
                  placeholder={t('itemNamePlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, itemName: e.target.value }));
                  }}
                  className="min-h-11 text-xs"
                  data-testid="material-item-name-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-item-code`} className="text-xs">
                  {t('itemCodeLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-item-code`}
                  name="itemCode"
                  maxLength={PROJECT_MATERIAL_ITEM_CODE_MAX}
                  value={issueDraft.itemCode}
                  placeholder={t('itemCodePlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, itemCode: e.target.value }));
                  }}
                  className="min-h-11 text-xs"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-unit`} className="text-xs">
                  {t('unitLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-unit`}
                  name="unit"
                  required
                  maxLength={PROJECT_MATERIAL_UNIT_MAX}
                  value={issueDraft.unit}
                  placeholder={t('unitPlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, unit: e.target.value }));
                  }}
                  className="min-h-11 text-xs"
                  data-testid="material-unit-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-qty`} className="text-xs">
                  {t('quantityLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-qty`}
                  name="quantity"
                  type="text"
                  inputMode="decimal"
                  required
                  value={issueDraft.quantity}
                  placeholder={t('quantityPlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, quantity: e.target.value }));
                  }}
                  className="min-h-11 text-xs tabular-nums"
                  data-testid="material-qty-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-unit-cost`} className="text-xs">
                  {t('unitCostLabel', { currency: effectiveCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-unit-cost`}
                  name="unitCost"
                  type="text"
                  inputMode="decimal"
                  required
                  value={issueDraft.unitCost}
                  placeholder={t('unitCostPlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, unitCost: e.target.value }));
                  }}
                  className="min-h-11 text-xs tabular-nums"
                  data-testid="material-unit-cost-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-issued-on`} className="text-xs">
                  {t('issuedOnLabel')}
                </Label>
                <DateInput
                  id={`${idPrefix}-issued-on`}
                  value={issueDraft.issuedOn}
                  inputClassName="min-h-11"
                  onChange={(val) => {
                    setIssueError(null);
                    issueIdempotencyRef.current.rotate();
                    setIssueDraft((prev) => ({ ...prev, issuedOn: val }));
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-catalog-search`} className="text-xs">
                  {t('catalogSearchLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-catalog-search`}
                  type="search"
                  maxLength={120}
                  value={catalogSearch}
                  placeholder={t('catalogSearchPlaceholder')}
                  onChange={(e) => {
                    setIssueError(null);
                    setCatalogSearch(e.target.value);
                    setIssueDraft((prev) => ({
                      ...prev,
                      financeStockItemId: '',
                      financeStockMoveId: '',
                    }));
                  }}
                  className="min-h-11 text-xs"
                  data-testid="material-catalog-search-input"
                />
              </div>
              {catalogQuery.isError && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
                  <ErrorText>
                    {t('catalogLoadError')} {errorMessage(catalogQuery.error)}
                  </ErrorText>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 text-xs md:min-h-8"
                    onClick={() => void catalogQuery.refetch()}
                  >
                    {t('retryBtn')}
                  </Button>
                </div>
              )}
              {catalogQuery.isPending && !catalogData ? (
                <RowsSkeleton rows={2} />
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-warehouse`} className="text-xs">
                      {t('warehouseLabel')}
                    </Label>
                    <NativeSelect
                      id={`${idPrefix}-warehouse`}
                      value={issueDraft.warehouseId}
                      onChange={(e) => {
                        setIssueError(null);
                        issueIdempotencyRef.current.rotate();
                        setIssueDraft((prev) => ({
                          ...prev,
                          warehouseId: e.target.value,
                          financeStockMoveId: '',
                        }));
                      }}
                      className="w-full text-xs [&>select]:min-h-11"
                      data-testid="material-warehouse-select"
                    >
                      <NativeSelectOption value="">{t('defaultWarehouseOption')}</NativeSelectOption>
                      {(catalogData?.warehouses ?? [])
                        .filter((wh) => wh.id !== null)
                        .map((wh) => (
                          <NativeSelectOption key={wh.id!} value={wh.id!}>
                            {wh.code} - {wh.name}
                          </NativeSelectOption>
                        ))}
                    </NativeSelect>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-stock-item`} className="text-xs">
                      {t('stockItemLabel')}
                    </Label>
                    <NativeSelect
                      id={`${idPrefix}-stock-item`}
                      value={issueDraft.financeStockItemId}
                      onChange={(e) => {
                        setIssueError(null);
                        issueIdempotencyRef.current.rotate();
                        setIssueDraft((prev) => ({
                          ...prev,
                          financeStockItemId: e.target.value,
                          financeStockMoveId: '',
                        }));
                      }}
                      className="w-full text-xs [&>select]:min-h-11"
                      data-testid="material-stock-item-select"
                    >
                      <NativeSelectOption value="">{t('stockItemNoneOption')}</NativeSelectOption>
                      {(catalogData?.items ?? []).map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {item.code} - {item.name} ({t('onHandOption', { qty: item.onHand, unit: item.unit })})
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  {selectedCatalogItem && (
                    <div
                      className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-background/60 px-3 py-2 text-xs sm:col-span-2"
                      data-testid="material-selected-catalog-info"
                    >
                      <span className="tabular-nums text-foreground">
                        {t('catalogOnHandBadge', {
                          qty: selectedCatalogItem.onHand,
                          unit: selectedCatalogItem.unit,
                        })}
                      </span>
                      <span className="tabular-nums text-muted-foreground">
                        {selectedCatalogItem.unitCost !== null
                          ? t('catalogUnitCostBadge', {
                              cost: formatDecimalMoney(selectedCatalogItem.unitCost, locale),
                              currency: bookCurrency,
                            })
                          : t('catalogUnitCostPending')}
                      </span>
                      {selectedCatalogItem.provisional && (
                        <Badge variant="warning" className="h-5 px-1.5 text-xs">
                          {t('provisionalBadge')}
                        </Badge>
                      )}
                    </div>
                  )}

                  {issueDraft.mode === 'finance_stock' && selectedCatalogItem?.trackLots && (
                    <Alert className="border-warning/40 bg-warning/10 sm:col-span-2" data-testid="material-lot-tracked-hint">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                        <span>{t('lotTrackedDirectHint')}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-8"
                          onClick={() => {
                            setIssueError(null);
                            issueIdempotencyRef.current.rotate();
                            setIssueDraft((prev) => ({ ...prev, mode: 'link_move', financeStockMoveId: '' }));
                          }}
                        >
                          {t('switchToLinkMoveBtn')}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}

                  {issueDraft.mode === 'finance_stock' ? (
                    <>
                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-stock-qty`} className="text-xs">
                          {t('quantityLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-stock-qty`}
                          name="quantity"
                          type="text"
                          inputMode="decimal"
                          required
                          value={issueDraft.quantity}
                          placeholder={t('quantityPlaceholder')}
                          onChange={(e) => {
                            setIssueError(null);
                            issueIdempotencyRef.current.rotate();
                            setIssueDraft((prev) => ({ ...prev, quantity: e.target.value }));
                          }}
                          className="min-h-11 text-xs tabular-nums"
                          data-testid="material-stock-qty-input"
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-stock-date`} className="text-xs">
                          {t('issuedOnLabel')}
                        </Label>
                        <DateInput
                          id={`${idPrefix}-stock-date`}
                          value={issueDraft.issuedOn}
                          inputClassName="min-h-11"
                          onChange={(val) => {
                            setIssueError(null);
                            issueIdempotencyRef.current.rotate();
                            setIssueDraft((prev) => ({ ...prev, issuedOn: val }));
                          }}
                        />
                      </div>
                    </>
                  ) : (
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${idPrefix}-stock-move`} className="text-xs">
                        {t('outboundMoveLabel')}
                      </Label>
                      <NativeSelect
                        id={`${idPrefix}-stock-move`}
                        value={issueDraft.financeStockMoveId}
                        onChange={(e) => {
                          setIssueError(null);
                          issueIdempotencyRef.current.rotate();
                          setIssueDraft((prev) => ({ ...prev, financeStockMoveId: e.target.value }));
                        }}
                        className="w-full text-xs [&>select]:min-h-11"
                        data-testid="material-outbound-move-select"
                      >
                        <NativeSelectOption value="">{t('outboundMoveNoneOption')}</NativeSelectOption>
                        {(catalogData?.outboundMoves ?? []).map((mv) => (
                          <NativeSelectOption key={mv.moveId} value={mv.moveId}>
                            {mv.date} - {mv.quantity} ({mv.source})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      {issueDraft.financeStockItemId !== '' && (catalogData?.outboundMoves ?? []).length === 0 && (
                        <p className="text-xs text-muted-foreground">{t('outboundMoveEmptyHint')}</p>
                      )}
                    </div>
                  )}

                  {needsFxRate && (
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor={`${idPrefix}-fx-rate`} className="text-xs">
                        {t('exchangeRateLabel', { currency: effectiveCurrency, bookCurrency })}
                      </Label>
                      <Input
                        id={`${idPrefix}-fx-rate`}
                        type="text"
                        inputMode="decimal"
                        required
                        value={issueDraft.exchangeRate}
                        placeholder={t('exchangeRatePlaceholder')}
                        onChange={(e) => {
                          setIssueError(null);
                          issueIdempotencyRef.current.rotate();
                          setIssueDraft((prev) => ({ ...prev, exchangeRate: e.target.value }));
                        }}
                        className="min-h-11 text-xs tabular-nums"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {(selectableIssueBudgetLines.length > 0 || issueDraft.budgetLineId !== '') && (
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-issue-budget-line`} className="text-xs">
                {t('budgetLineLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-issue-budget-line`}
                value={issueDraft.budgetLineId}
                onChange={(e) => {
                  issueIdempotencyRef.current.rotate();
                  setIssueDraft((prev) => ({ ...prev, budgetLineId: e.target.value }));
                }}
                className="w-full text-xs [&>select]:min-h-11"
                data-testid="material-issue-budget-line-select"
              >
                <NativeSelectOption value="">{t('budgetLineNoneOption')}</NativeSelectOption>
                {selectableIssueBudgetLines.map((line) => (
                  <NativeSelectOption key={line.id} value={line.id}>
                    {line.code} - {line.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-note`} className="text-xs">
              {t('noteLabel')}
            </Label>
            <Textarea
              id={`${idPrefix}-note`}
              rows={2}
              maxLength={PROJECT_MATERIAL_NOTE_MAX}
              value={issueDraft.note}
              placeholder={t('notePlaceholder')}
              onChange={(e) => {
                issueIdempotencyRef.current.rotate();
                setIssueDraft((prev) => ({ ...prev, note: e.target.value }));
              }}
              className="text-xs"
            />
          </div>

          {issueError && <ErrorText>{issueError}</ErrorText>}
          {issueMutation.error && <ErrorText>{errorMessage(issueMutation.error)}</ErrorText>}
          {linkMoveMutation.error && <ErrorText>{errorMessage(linkMoveMutation.error)}</ErrorText>}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-xs"
              onClick={() => setIssueOpen(false)}
            >
              {t('cancelBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11 text-xs"
              disabled={issueDraft.mode === 'finance_stock' && Boolean(selectedCatalogItem?.trackLots)}
              loading={issueMutation.isPending || linkMoveMutation.isPending}
              data-testid="material-issue-submit-btn"
            >
              {issueDraft.mode === 'link_move' ? t('confirmLinkMoveBtn') : t('confirmIssueBtn')}
            </Button>
          </div>
        </form>
      )}

      {effectiveCanManage && editingTarget && (
        <form
          ref={editFormRef}
          noValidate
          onSubmit={handleEditManualSubmit}
          aria-labelledby={`${idPrefix}-edit-form-title`}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="material-edit-form"
        >
          <h4 id={`${idPrefix}-edit-form-title`} className="text-xs font-semibold text-foreground">
            {t('editFormTitle')}
          </h4>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-edit-code`} className="text-xs">
                {t('itemCodeLabel')}
              </Label>
              <Input
                id={`${idPrefix}-edit-code`}
                maxLength={PROJECT_MATERIAL_ITEM_CODE_MAX}
                value={editDraft.itemCode}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, itemCode: e.target.value }));
                }}
                className="min-h-11 text-xs"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-edit-name`} className="text-xs">
                {t('itemNameLabel')}
              </Label>
              <Input
                id={`${idPrefix}-edit-name`}
                required
                maxLength={PROJECT_MATERIAL_ITEM_NAME_MAX}
                value={editDraft.itemName}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, itemName: e.target.value }));
                }}
                className="min-h-11 text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-edit-unit`} className="text-xs">
                {t('unitLabel')}
              </Label>
              <Input
                id={`${idPrefix}-edit-unit`}
                required
                maxLength={PROJECT_MATERIAL_UNIT_MAX}
                value={editDraft.unit}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, unit: e.target.value }));
                }}
                className="min-h-11 text-xs"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-edit-qty`} className="text-xs">
                {t('quantityLabel')}
              </Label>
              <Input
                id={`${idPrefix}-edit-qty`}
                type="text"
                inputMode="decimal"
                required
                value={editDraft.quantity}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, quantity: e.target.value }));
                }}
                className="min-h-11 text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-edit-cost`} className="text-xs">
                {t('unitCostLabel', { currency: effectiveCurrency })}
              </Label>
              <Input
                id={`${idPrefix}-edit-cost`}
                type="text"
                inputMode="decimal"
                required
                value={editDraft.unitCost}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, unitCost: e.target.value }));
                }}
                className="min-h-11 text-xs tabular-nums"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-edit-date`} className="text-xs">
                {t('issuedOnLabel')}
              </Label>
              <DateInput
                id={`${idPrefix}-edit-date`}
                value={editDraft.issuedOn}
                inputClassName="min-h-11"
                onChange={(val) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, issuedOn: val }));
                }}
              />
            </div>
            {(selectableEditBudgetLines.length > 0 || editDraft.budgetLineId !== '') && (
              <div className="space-y-1 sm:col-span-2 lg:col-span-3">
                <Label htmlFor={`${idPrefix}-edit-budget-line`} className="text-xs">
                  {t('budgetLineLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-edit-budget-line`}
                  value={editDraft.budgetLineId}
                  onChange={(e) => {
                    setEditError(null);
                    editIdempotencyRef.current.rotate();
                    setEditDraft((prev) => ({ ...prev, budgetLineId: e.target.value }));
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="material-edit-budget-line-select"
                >
                  <NativeSelectOption value="">{t('budgetLineNoneOption')}</NativeSelectOption>
                  {selectableEditBudgetLines.map((line) => (
                    <NativeSelectOption key={line.id} value={line.id}>
                      {line.code} - {line.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor={`${idPrefix}-edit-note`} className="text-xs">
                {t('noteLabel')}
              </Label>
              <Textarea
                id={`${idPrefix}-edit-note`}
                rows={2}
                maxLength={PROJECT_MATERIAL_NOTE_MAX}
                value={editDraft.note}
                onChange={(e) => {
                  setEditError(null);
                  editIdempotencyRef.current.rotate();
                  setEditDraft((prev) => ({ ...prev, note: e.target.value }));
                }}
                className="text-xs"
              />
            </div>
          </div>
          {editError && <ErrorText>{editError}</ErrorText>}
          {updateManualMutation.error && <ErrorText>{errorMessage(updateManualMutation.error)}</ErrorText>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-xs"
              onClick={() => setEditingTarget(null)}
            >
              {t('cancelBtn')}
            </Button>
            <Button type="submit" className="min-h-11 text-xs" loading={updateManualMutation.isPending}>
              {t('saveBtn')}
            </Button>
          </div>
        </form>
      )}

      {effectiveCanManage && returnTarget && (
        <form
          ref={returnFormRef}
          noValidate
          onSubmit={handleReturnSubmit}
          aria-labelledby={`${idPrefix}-return-form-title`}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="material-return-form"
        >
          <div className="space-y-0.5">
            <h4 id={`${idPrefix}-return-form-title`} className="text-xs font-semibold text-foreground">
              {t('returnFormTitle', { item: returnTarget.itemName })}
            </h4>
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('returnableHint', { qty: returnTarget.netQuantity, unit: returnTarget.unit })}
            </p>
          </div>

          {returnTarget.sourceKind === 'finance_stock' && catalogFinanceEnabled && !canDirectStockWrite && (
            <p className="text-xs text-muted-foreground">{t('returnNonAdminFinanceHint')}</p>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-return-kind`} className="text-xs">
                {t('returnKindLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-return-kind`}
                value={returnDraft.returnKind}
                onChange={(e) => {
                  const nextKind = e.target.value as ProjectMaterialReturnKindContract;
                  setReturnError(null);
                  returnIdempotencyRef.current.rotate();
                  setReturnDraft((prev) => ({
                    ...prev,
                    returnKind: nextKind,
                    syncFinanceStock: nextKind === 'void' ? false : true,
                  }));
                }}
                className="w-full text-xs [&>select]:min-h-11"
              >
                <NativeSelectOption value="partial_return">{t('returnKinds.partial_return')}</NativeSelectOption>
                <NativeSelectOption value="full_return">{t('returnKinds.full_return')}</NativeSelectOption>
                {money(returnTarget.returnedQuantity).equals(ZERO) && (
                  <NativeSelectOption value="void">{t('returnKinds.void')}</NativeSelectOption>
                )}
              </NativeSelect>
            </div>

            {returnDraft.returnKind === 'partial_return' && (
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-return-qty`} className="text-xs">
                  {t('returnQuantityLabel', { unit: returnTarget.unit })}
                </Label>
                <Input
                  id={`${idPrefix}-return-qty`}
                  type="text"
                  inputMode="decimal"
                  required
                  value={returnDraft.quantity}
                  placeholder={returnTarget.netQuantity}
                  onChange={(e) => {
                    setReturnError(null);
                    returnIdempotencyRef.current.rotate();
                    setReturnDraft((prev) => ({ ...prev, quantity: e.target.value }));
                  }}
                  className="min-h-11 text-xs tabular-nums"
                  data-testid="material-return-qty-input"
                />
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-return-date`} className="text-xs">
                {t('returnedOnLabel')}
              </Label>
              <DateInput
                id={`${idPrefix}-return-date`}
                value={returnDraft.returnedOn}
                inputClassName="min-h-11"
                onChange={(val) => {
                  setReturnError(null);
                  returnIdempotencyRef.current.rotate();
                  setReturnDraft((prev) => ({ ...prev, returnedOn: val }));
                }}
              />
            </div>
          </div>

          {returnTarget.sourceKind === 'finance_stock' && catalogFinanceEnabled && canDirectStockWrite && (
            <div className="space-y-2 rounded-md border border-border/60 bg-background/60 p-2.5">
              <label
                htmlFor={`${idPrefix}-return-sync-finance`}
                className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
              >
                <Checkbox
                  id={`${idPrefix}-return-sync-finance`}
                  checked={returnDraft.syncFinanceStock}
                  onCheckedChange={(checked) => {
                    returnIdempotencyRef.current.rotate();
                    setReturnDraft((prev) => ({ ...prev, syncFinanceStock: checked === true }));
                  }}
                  data-testid="material-return-sync-finance-checkbox"
                />
                <span>
                  {returnDraft.returnKind === 'void'
                    ? t('syncFinanceStockVoidLabel')
                    : t('syncFinanceStockReturnLabel')}
                </span>
              </label>
              {returnDraft.returnKind === 'void' && returnDraft.syncFinanceStock && (
                <Alert className="border-warning/40 bg-warning/10" data-testid="material-return-void-warning">
                  <AlertDescription className="text-xs text-foreground">
                    {t('syncFinanceStockVoidWarning')}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-return-note`} className="text-xs">
              {t('returnNoteLabel')}
            </Label>
            <Textarea
              id={`${idPrefix}-return-note`}
              rows={2}
              maxLength={PROJECT_MATERIAL_RETURN_NOTE_MAX}
              value={returnDraft.returnNote}
              placeholder={t('returnNotePlaceholder')}
              onChange={(e) => {
                returnIdempotencyRef.current.rotate();
                setReturnDraft((prev) => ({ ...prev, returnNote: e.target.value }));
              }}
              className="text-xs"
            />
          </div>

          {returnError && <ErrorText>{returnError}</ErrorText>}
          {returnMutation.error && <ErrorText>{errorMessage(returnMutation.error)}</ErrorText>}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-xs"
              onClick={() => setReturnTarget(null)}
            >
              {t('cancelBtn')}
            </Button>
            <Button
              type="submit"
              className="min-h-11 text-xs"
              loading={returnMutation.isPending}
              data-testid="material-return-submit-btn"
            >
              {t('confirmReturnBtn')}
            </Button>
          </div>
        </form>
      )}

      {listQuery.error ? (
        <ErrorText>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              {t('loadError')} {errorMessage(listQuery.error)}
            </span>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 text-xs text-foreground"
              onClick={() => void listQuery.refetch()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      ) : listQuery.isPending && !data ? (
        <RowsSkeleton rows={2} />
      ) : issues.length === 0 ? (
        <p className="rounded-lg border border-border/60 bg-muted/10 p-3 text-xs text-muted-foreground">
          {t('emptyHint')}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="materials-list">
          {issues.map((item) => {
            const canReturn =
              effectiveCanManage && (item.status === 'issued' || item.status === 'partially_returned');
            const canEditManual =
              effectiveCanManage && item.sourceKind === 'manual' && item.status !== 'voided';
            const historyOpen = expandedHistoryIds.has(item.id);
            const hasRemaining = money(item.netQuantity).greaterThan(ZERO);

            return (
              <li
                key={item.id}
                className="space-y-2 rounded-lg border border-border bg-card p-3"
                data-testid={`material-row-${item.id}`}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-semibold text-foreground">
                        {item.itemCode ? `${item.itemCode} - ${item.itemName}` : item.itemName}
                      </span>
                      <Badge variant={statusBadgeVariant(item.status)} className="h-5 px-1.5 text-xs">
                        {t(`statuses.${item.status}`)}
                      </Badge>
                      <Badge variant="outline" className="h-5 px-1.5 text-xs">
                        {t(`sources.${item.sourceKind}`)}
                      </Badge>
                      {item.budgetLineId !== null && (
                        <Badge
                          variant="secondary"
                          className="h-5 px-1.5 font-mono text-xs"
                          aria-label={
                            budgetLineById.has(item.budgetLineId)
                              ? `${budgetLineById.get(item.budgetLineId)!.code} - ${budgetLineById.get(item.budgetLineId)!.name}`
                              : undefined
                          }
                          data-testid={`material-budget-line-badge-${item.id}`}
                        >
                          {budgetLineById.get(item.budgetLineId)?.code ?? t('budgetLineLinkedFallback')}
                        </Badge>
                      )}
                      {item.unitCostProvisional && hasRemaining && item.status !== 'voided' && (
                        <Badge
                          variant="warning"
                          className="h-5 px-1.5 text-xs"
                          data-testid={`material-provisional-badge-${item.id}`}
                        >
                          {t('provisionalBadge')}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      <span>{t('issuedOnInline', { date: f.date(`${item.issuedOn}T00:00:00Z`) })}</span>
                      <span>
                        {t('qtyInline', {
                          issued: item.quantity,
                          returned: item.returnedQuantity,
                          net: item.netQuantity,
                          unit: item.unit,
                        })}
                      </span>
                      <span>
                        {t('unitCostInline', {
                          cost: formatDecimalMoney(item.unitCost, locale),
                          currency: item.currency,
                          unit: item.unit,
                        })}
                      </span>
                    </div>

                    {item.note && <p className="text-xs text-muted-foreground">{item.note}</p>}
                  </div>

                  <div className="flex flex-col items-start gap-2 sm:items-end">
                    <span
                      className="text-sm font-semibold text-foreground tabular-nums"
                      data-testid={`material-net-cost-${item.id}`}
                    >
                      {formatDecimalMoney(item.netCostAmount, locale)} {item.currency}
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {canReturn && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-8"
                          onClick={() => {
                            setIssueOpen(false);
                            setEditingTarget(null);
                            setReturnError(null);
                            returnMutation.reset();
                            returnIdempotencyRef.current.rotate();
                            setReturnTarget(item);
                            setReturnDraft({
                              returnKind: 'partial_return',
                              quantity: '',
                              returnedOn: todayLocalIsoDate(),
                              returnNote: '',
                              syncFinanceStock: true,
                            });
                          }}
                          data-testid={`material-return-btn-${item.id}`}
                        >
                          {t('returnBtn')}
                        </Button>
                      )}

                      {canEditManual && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-8"
                          onClick={() => {
                            setIssueOpen(false);
                            setReturnTarget(null);
                            setEditError(null);
                            updateManualMutation.reset();
                            editIdempotencyRef.current.rotate();
                            setEditingTarget(item);
                            setEditDraft({
                              budgetLineId: item.budgetLineId ?? '',
                              itemCode: item.itemCode ?? '',
                              itemName: item.itemName,
                              unit: item.unit,
                              quantity: item.quantity,
                              unitCost: item.unitCost,
                              issuedOn: item.issuedOn,
                              note: item.note ?? '',
                            });
                          }}
                          data-testid={`material-edit-btn-${item.id}`}
                        >
                          {t('editBtn')}
                        </Button>
                      )}

                      {item.returnCount > 0 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-expanded={historyOpen}
                          className="min-h-11 text-xs md:min-h-8"
                          onClick={() => toggleHistory(item.id)}
                          data-testid={`material-history-toggle-${item.id}`}
                        >
                          {historyOpen
                            ? t('hideHistoryBtn')
                            : t('showHistoryBtn', { count: String(item.returnCount) })}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {historyOpen && (
                  <MaterialReturnHistory projectId={projectId} issueId={item.id} unit={item.unit} />
                )}
              </li>
            );
          })}
        </ul>
      )}

      {loadMoreError !== null && (
        <ErrorText>
          {t('loadError')} {errorMessage(loadMoreError)}
        </ErrorText>
      )}

      {hasMore && (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 text-xs"
            loading={loadingMore}
            onClick={() => void handleLoadMore()}
            data-testid="materials-load-more-btn"
          >
            {loadingMore ? t('loadingMore') : t('loadMoreBtn')}
          </Button>
        </div>
      )}
    </Card>
  );
}
