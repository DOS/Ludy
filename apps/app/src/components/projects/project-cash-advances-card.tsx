// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 1 (#11385): Project Cash Advances (TK 141) Card.
// Works 100% standalone when Finance is OFF and AI is OFF; reveals Finance TK 141 disbursement
// and settlement proposal controls + live status badges when Finance is ON.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  EMPLOYEE_ADVANCE_LINE_MAX,
  PROJECT_CASH_ADVANCE_LIST_LIMIT,
  PROJECT_CASH_ADVANCE_LIVE_STATUS_MAX,
  PROJECT_CASH_ADVANCE_NOTE_MAX,
  PROJECT_CASH_ADVANCE_PURPOSE_MAX,
  PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX,
  PROJECT_CASH_ADVANCE_STATUSES_CONTRACT,
  PROJECT_EXPENSE_CATEGORIES,
  PROJECT_EXPENSE_NOTE_MAX,
  PROJECT_EXPENSE_TITLE_MAX,
  PROJECT_EXPENSE_VENDOR_MAX,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectCashAdvance,
  type ProjectCashAdvanceGetResult,
  type ProjectCashAdvanceListResult,
  type ProjectCashAdvanceLiveFinanceStatusItem,
  type ProjectCashAdvanceLiveFinanceStatusResult,
  type ProjectCashAdvanceStatusContract,
  type ProjectExpenseCategory,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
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
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalMoney,
  isValidExpenseAmountInput,
} from '../../lib/projects-time.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { useFinanceAppEnabled } from '../project-acceptance-sign-handoff.tsx';
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';

const ZERO = new Decimal(0);

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function invalidateCashAdvanceQueries(includeInbox = false) {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
  if (includeInbox) {
    void queryClient.invalidateQueries({ queryKey: orpc.inbox.key() });
  }
}

function statusBadgeVariant(
  status: ProjectCashAdvanceStatusContract,
): 'brand' | 'warning' | 'success' | 'outline' {
  if (status === 'settled') return 'success';
  if (status === 'partially_settled') return 'warning';
  if (status === 'open') return 'brand';
  return 'outline';
}

function financeStatusBadgeVariant(
  liveItem: ProjectCashAdvanceLiveFinanceStatusItem,
): 'success' | 'warning' | 'destructive' | 'outline' | 'brand' {
  if (liveItem.financeAdvanceStatus === 'settled' || liveItem.financeAdvanceStatus === 'disbursed') {
    return 'success';
  }
  if (liveItem.financeAdvanceStatus === 'partially_settled') return 'brand';
  if (liveItem.financeAdvanceProposalStatus === 'rejected' || liveItem.financeAdvanceProposalStatus === 'failed') {
    return 'destructive';
  }
  if (liveItem.financeAdvanceProposalStatus === 'pending' || liveItem.financeAdvanceProposalStatus === 'approved') {
    return 'warning';
  }
  if (liveItem.financeAdvanceProposalStatus === 'executed') {
    return 'success';
  }
  return 'outline';
}

export interface ProjectCashAdvancesCardProject {
  id: string;
  name: string;
  status: ProjectStatus;
}

export interface ProjectCashAdvancesCardMember {
  userId: string;
  displayName?: string | null | undefined;
  email?: string | null | undefined;
}

export interface ProjectCashAdvancesCardProps {
  slug?: string | undefined;
  projectId: string;
  project?: ProjectCashAdvancesCardProject | undefined;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  members?: readonly ProjectCashAdvancesCardMember[] | undefined;
  financeEnabled?: boolean | undefined;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
  initialListData?: ProjectCashAdvanceListResult | undefined;
  initialLiveFinanceStatus?: ProjectCashAdvanceLiveFinanceStatusResult | undefined;
}

interface CreateAdvanceDraft {
  purpose: string;
  recipientUserId: string;
  recipientName: string;
  amount: string;
  advanceDate: string;
  dueDate: string;
  budgetLineId: string;
  note: string;
}

interface EditAdvanceDraft {
  purpose: string;
  recipientUserId: string;
  recipientName: string;
  amount: string;
  advanceDate: string;
  dueDate: string;
  budgetLineId: string;
  note: string;
}

interface SettleReceiptDraft {
  title: string;
  category: ProjectExpenseCategory;
  budgetLineId: string;
  amount: string;
  incurredOn: string;
  vendorName: string;
  billable: boolean;
  note: string;
}

interface CashReturnDraft {
  amount: string;
  returnedOn: string;
  note: string;
}

interface ProposeFinanceAdvanceDraft {
  partyId: string;
  payoutAccount: '1121' | '1111';
  exchangeRate: string;
}

interface ProposeFinanceSettlementDraft {
  exchangeRate: string;
  deltaMode: 'keep_open' | 'refund_now';
  acknowledgeNonCashVatRisk: boolean;
}

function AdvanceSettlementHistory({
  projectId,
  advanceId,
  currency,
  locale,
}: {
  projectId: string;
  advanceId: string;
  currency: ProjectBudgetCurrency;
  locale: 'vi' | 'en';
}) {
  const t = useTranslations('projects.cashAdvances');
  const f = useFormat();

  const detailQuery = useQuery<ProjectCashAdvanceGetResult>({
    ...orpc.projects.cashAdvances.get.queryOptions({ input: { projectId, advanceId } }),
    retry: false,
  });

  if (detailQuery.isPending) {
    return <RowsSkeleton rows={1} />;
  }
  if (detailQuery.error) {
    return <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>;
  }
  const settlements = detailQuery.data?.settlements ?? [];
  if (settlements.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid={`cash-advance-history-empty-${advanceId}`}>
        {t('historyEmpty')}
      </p>
    );
  }

  return (
    <ul className="space-y-1.5 border-t border-border/60 pt-2" data-testid={`cash-advance-history-${advanceId}`}>
      {settlements.map((item) => (
        <li
          key={item.id}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={item.settlementKind === 'expense_receipt' ? 'brand' : 'secondary'}
              className="h-5 px-1.5 text-xs"
            >
              {t(`settlementKinds.${item.settlementKind}`)}
            </Badge>
            <span className="tabular-nums text-muted-foreground">{f.date(`${item.settledOn}T00:00:00Z`)}</span>
            {item.expenseTitle && <span className="font-medium text-foreground">{item.expenseTitle}</span>}
            {item.note && <span className="text-muted-foreground">{item.note}</span>}
          </div>
          <span className="font-semibold text-foreground tabular-nums">
            {formatDecimalMoney(item.amount, locale)} {currency}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ProjectCashAdvancesCard({
  slug,
  projectId,
  project,
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  members = [],
  financeEnabled,
  budgetLines,
  initialListData,
  initialLiveFinanceStatus,
}: ProjectCashAdvancesCardProps) {
  const t = useTranslations('projects.cashAdvances');
  const tExpenses = useTranslations('projects.expenses');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';

  const isArchived = project?.status === 'archived';
  const effectiveCanManage = canManage && !isArchived;
  const detectedFinanceEnabled = useFinanceAppEnabled(canView && financeEnabled === undefined);
  const effectiveFinanceEnabled = financeEnabled ?? detectedFinanceEnabled;

  const [statusFilter, setStatusFilter] = useState<'' | ProjectCashAdvanceStatusContract>('');
  const [extraAdvances, setExtraAdvances] = useState<ProjectCashAdvance[]>([]);
  const [extraHasMore, setExtraHasMore] = useState<boolean | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);
  const paginationEpochRef = useRef(0);

  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState<CreateAdvanceDraft>(() => ({
    purpose: '',
    recipientUserId: '',
    recipientName: '',
    amount: '',
    advanceDate: todayLocalIsoDate(),
    dueDate: '',
    budgetLineId: '',
    note: '',
  }));
  const [createError, setCreateError] = useState<string | null>(null);
  const createFormRef = useRef<HTMLFormElement>(null);
  const createIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [editingAdvance, setEditingAdvance] = useState<ProjectCashAdvance | null>(null);
  const [editDraft, setEditDraft] = useState<EditAdvanceDraft>(() => ({
    purpose: '',
    recipientUserId: '',
    recipientName: '',
    amount: '',
    advanceDate: todayLocalIsoDate(),
    dueDate: '',
    budgetLineId: '',
    note: '',
  }));
  const [editError, setEditError] = useState<string | null>(null);
  const editFormRef = useRef<HTMLFormElement>(null);
  const editIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [settleTarget, setSettleTarget] = useState<ProjectCashAdvance | null>(null);
  const [settleDraft, setSettleDraft] = useState<SettleReceiptDraft>(() => ({
    title: '',
    category: 'equipment',
    budgetLineId: '',
    amount: '',
    incurredOn: todayLocalIsoDate(),
    vendorName: '',
    billable: false,
    note: '',
  }));
  const [settleError, setSettleError] = useState<string | null>(null);
  const settleFormRef = useRef<HTMLFormElement>(null);
  const settleIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [returnTarget, setReturnTarget] = useState<ProjectCashAdvance | null>(null);
  const [returnDraft, setReturnDraft] = useState<CashReturnDraft>(() => ({
    amount: '',
    returnedOn: todayLocalIsoDate(),
    note: '',
  }));
  const [returnError, setReturnError] = useState<string | null>(null);
  const returnFormRef = useRef<HTMLFormElement>(null);
  const returnIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [proposeAdvanceTarget, setProposeAdvanceTarget] = useState<ProjectCashAdvance | null>(null);
  const [proposeAdvanceDraft, setProposeAdvanceDraft] = useState<ProposeFinanceAdvanceDraft>({
    partyId: '',
    payoutAccount: '1121',
    exchangeRate: '',
  });
  const [proposeAdvanceError, setProposeAdvanceError] = useState<string | null>(null);

  const [proposeSettlementTarget, setProposeSettlementTarget] = useState<ProjectCashAdvance | null>(null);
  const [proposeSettlementDraft, setProposeSettlementDraft] = useState<ProposeFinanceSettlementDraft>({
    exchangeRate: '',
    deltaMode: 'keep_open',
    acknowledgeNonCashVatRisk: false,
  });
  const [proposeSettlementError, setProposeSettlementError] = useState<string | null>(null);

  const [cancellingAdvance, setCancellingAdvance] = useState<ProjectCashAdvance | null>(null);
  const [rowActionError, setRowActionError] = useState<{ advanceId: string; error: unknown } | null>(null);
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
    setExtraAdvances([]);
    setExtraHasMore(null);
    setLoadingMore(false);
    setLoadMoreError(null);
    setCreateOpen(false);
    setCreateError(null);
    setEditingAdvance(null);
    setEditError(null);
    setSettleTarget(null);
    setSettleError(null);
    setReturnTarget(null);
    setReturnError(null);
    setProposeAdvanceTarget(null);
    setProposeAdvanceError(null);
    setProposeSettlementTarget(null);
    setProposeSettlementError(null);
    setCancellingAdvance(null);
    setRowActionError(null);
    setExpandedHistoryIds(new Set());
  }, [projectId]);

  const listInput = {
    projectId,
    ...(statusFilter !== '' ? { status: statusFilter } : {}),
    limit: PROJECT_CASH_ADVANCE_LIST_LIMIT,
    offset: 0,
  };

  const listQueryOptions = orpc.projects.cashAdvances.list.queryOptions({ input: listInput });
  const listQuery = useQuery<ProjectCashAdvanceListResult>({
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
  const selectableCreateBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === createDraft.budgetLineId,
      ),
    [resolvedBudgetLines, createDraft.budgetLineId],
  );
  const selectableEditBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === editDraft.budgetLineId,
      ),
    [resolvedBudgetLines, editDraft.budgetLineId],
  );
  const selectableSettleBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === settleDraft.budgetLineId,
      ),
    [resolvedBudgetLines, settleDraft.budgetLineId],
  );

  const data = listQuery.data ?? initialListData;
  const effectiveCurrency = data?.projectCurrency ?? projectCurrency;
  const advances = useMemo(() => {
    const pageOne = data?.items ?? [];
    if (extraAdvances.length === 0) return pageOne;
    const seen = new Set(pageOne.map((a) => a.id));
    return [...pageOne, ...extraAdvances.filter((a) => !seen.has(a.id))];
  }, [data?.items, extraAdvances]);
  const totalCount = data?.totalCount ?? advances.length;
  const hasMore = (extraHasMore ?? (data?.hasMore ?? false)) && advances.length < totalCount;

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: effectiveFinanceEnabled && (proposeAdvanceTarget !== null || proposeSettlementTarget !== null),
    retry: false,
  });
  const orgBookCurrency = orgQuery.data?.baseCurrency ?? 'VND';

  const linkedAdvanceIds = useMemo(() => {
    const ids: string[] = [];
    for (const item of advances) {
      if (item.financeAdvanceId !== null || item.financeAdvanceProposalId !== null) {
        ids.push(item.id);
      }
    }
    return ids;
  }, [advances]);

  const liveQueryEnabled =
    canView &&
    projectId !== '' &&
    effectiveFinanceEnabled &&
    linkedAdvanceIds.length > 0 &&
    initialLiveFinanceStatus === undefined;

  const liveStatusQuery = useQuery<ProjectCashAdvanceLiveFinanceStatusResult>({
    queryKey: [
      ...orpc.projects.cashAdvances.liveFinanceStatus.key(),
      { projectId, advanceIds: linkedAdvanceIds },
    ],
    queryFn: async () => {
      const merged: ProjectCashAdvanceLiveFinanceStatusItem[] = [];
      let financeOn = effectiveFinanceEnabled;
      for (let i = 0; i < linkedAdvanceIds.length; i += PROJECT_CASH_ADVANCE_LIVE_STATUS_MAX) {
        const chunk = linkedAdvanceIds.slice(i, i + PROJECT_CASH_ADVANCE_LIVE_STATUS_MAX);
        const res = await queryClient.fetchQuery(
          orpc.projects.cashAdvances.liveFinanceStatus.queryOptions({
            input: { projectId, advanceIds: chunk },
          }),
        );
        financeOn = res.financeEnabled;
        merged.push(...res.items);
      }
      return { projectId, financeEnabled: financeOn, items: merged };
    },
    enabled: liveQueryEnabled,
    ...(initialLiveFinanceStatus !== undefined ? { initialData: initialLiveFinanceStatus } : {}),
    retry: false,
  });

  const liveStatusData = liveStatusQuery.data ?? initialLiveFinanceStatus;
  const liveByAdvanceId = useMemo(() => {
    const map = new Map<string, ProjectCashAdvanceLiveFinanceStatusItem>();
    for (const item of liveStatusData?.items ?? []) {
      map.set(item.advanceId, item);
    }
    return map;
  }, [liveStatusData?.items]);

  const createAdvance = useMutation(orpc.projects.cashAdvances.create.mutationOptions());
  const updateAdvance = useMutation(orpc.projects.cashAdvances.update.mutationOptions());
  const settleExpense = useMutation(orpc.projects.cashAdvances.settleExpense.mutationOptions());
  const recordCashReturn = useMutation(orpc.projects.cashAdvances.recordCashReturn.mutationOptions());
  const cancelAdvance = useMutation(orpc.projects.cashAdvances.cancel.mutationOptions());
  const proposeFinanceAdvance = useMutation(orpc.projects.cashAdvances.proposeFinanceAdvance.mutationOptions());
  const proposeFinanceSettlement = useMutation(orpc.projects.cashAdvances.proposeFinanceSettlement.mutationOptions());
  const resetFinanceLink = useMutation(orpc.projects.cashAdvances.resetFinanceLink.mutationOptions());

  if (!canView) return null;

  const resetPagination = () => {
    paginationEpochRef.current += 1;
    setLoadingMore(false);
    setExtraAdvances([]);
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
        orpc.projects.cashAdvances.list.queryOptions({
          input: {
            projectId,
            ...(statusFilter !== '' ? { status: statusFilter } : {}),
            limit: PROJECT_CASH_ADVANCE_LIST_LIMIT,
            offset: advances.length,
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
      setExtraAdvances((prev) => [...prev, ...nextPage.items]);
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

  const toggleHistory = (advanceId: string) => {
    setExpandedHistoryIds((prev) => {
      const next = new Set(prev);
      if (next.has(advanceId)) {
        next.delete(advanceId);
      } else {
        next.add(advanceId);
      }
      return next;
    });
  };

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || createAdvance.isPending || hasInvalidDate(event.currentTarget)) return;

    const purpose = createDraft.purpose.trim();
    const recipientName = createDraft.recipientName.trim();
    const advanceDate = createDraft.advanceDate.trim();
    const dueDate = createDraft.dueDate.trim();

    if (purpose === '') {
      setCreateError(t('titleRequiredError'));
      focusFirstInvalid(createFormRef.current);
      return;
    }
    if (recipientName === '') {
      setCreateError(t('recipientRequiredError'));
      focusFirstInvalid(createFormRef.current);
      return;
    }
    if (!isValidExpenseAmountInput(createDraft.amount)) {
      setCreateError(t('amountInvalidError'));
      focusFirstInvalid(createFormRef.current);
      return;
    }
    if (!isCalendarDate(advanceDate)) {
      setCreateError(t('dateInvalidError'));
      focusFirstInvalid(createFormRef.current);
      return;
    }
    if (dueDate !== '' && !isCalendarDate(dueDate)) {
      setCreateError(t('dueDateInvalidError'));
      focusFirstInvalid(createFormRef.current);
      return;
    }

    setCreateError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    createAdvance.mutate(
      {
        projectId,
        purpose,
        recipientName,
        ...(createDraft.recipientUserId !== '' ? { recipientUserId: createDraft.recipientUserId } : {}),
        ...(createDraft.budgetLineId !== '' ? { budgetLineId: createDraft.budgetLineId } : {}),
        amount: createDraft.amount.trim(),
        advanceDate,
        ...(dueDate !== '' ? { dueDate } : {}),
        ...(createDraft.note.trim() !== '' ? { note: createDraft.note.trim() } : {}),
        idempotencyKey: createIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          createIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setCreateOpen(false);
            resetPagination();
            setCreateDraft({
              purpose: '',
              recipientUserId: '',
              recipientName: '',
              amount: '',
              advanceDate: todayLocalIsoDate(),
              dueDate: '',
              budgetLineId: '',
              note: '',
            });
          }
          invalidateCashAdvanceQueries();
        },
      },
    );
  };

  const handleEditSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !editingAdvance || updateAdvance.isPending || hasInvalidDate(event.currentTarget)) {
      return;
    }

    const purpose = editDraft.purpose.trim();
    const recipientName = editDraft.recipientName.trim();
    const advanceDate = editDraft.advanceDate.trim();
    const dueDate = editDraft.dueDate.trim();
    const isAmountLocked =
      editingAdvance.settlementCount > 0 ||
      money(editingAdvance.settledExpenseAmount).greaterThan(ZERO) ||
      money(editingAdvance.returnedCashAmount).greaterThan(ZERO) ||
      editingAdvance.financeAdvanceId !== null ||
      editingAdvance.financeAdvanceProposalId !== null;

    if (purpose === '') {
      setEditError(t('titleRequiredError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!isAmountLocked && recipientName === '') {
      setEditError(t('recipientRequiredError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!isAmountLocked && !isValidExpenseAmountInput(editDraft.amount)) {
      setEditError(t('amountInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (!isAmountLocked && !isCalendarDate(advanceDate)) {
      setEditError(t('dateInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }
    if (dueDate !== '' && !isCalendarDate(dueDate)) {
      setEditError(t('dueDateInvalidError'));
      focusFirstInvalid(editFormRef.current);
      return;
    }

    setEditError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    updateAdvance.mutate(
      {
        projectId,
        advanceId: editingAdvance.id,
        purpose,
        budgetLineId: editDraft.budgetLineId === '' ? null : editDraft.budgetLineId,
        dueDate: dueDate === '' ? null : dueDate,
        note: editDraft.note.trim() === '' ? null : editDraft.note.trim(),
        ...(!isAmountLocked
          ? {
              recipientUserId: editDraft.recipientUserId === '' ? null : editDraft.recipientUserId,
              recipientName,
              amount: editDraft.amount.trim(),
              advanceDate,
            }
          : {}),
        idempotencyKey: editIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          editIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setEditingAdvance(null);
            resetPagination();
          }
          invalidateCashAdvanceQueries();
        },
      },
    );
  };

  const handleSettleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !settleTarget || settleExpense.isPending || hasInvalidDate(event.currentTarget)) return;

    const title = settleDraft.title.trim();
    const incurredOn = settleDraft.incurredOn.trim();
    if (title === '') {
      setSettleError(t('receiptTitleRequiredError'));
      focusFirstInvalid(settleFormRef.current);
      return;
    }
    if (!isValidExpenseAmountInput(settleDraft.amount)) {
      setSettleError(t('amountInvalidError'));
      focusFirstInvalid(settleFormRef.current);
      return;
    }
    if (!isCalendarDate(incurredOn)) {
      setSettleError(t('dateInvalidError'));
      focusFirstInvalid(settleFormRef.current);
      return;
    }

    setSettleError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    const inheritedLineId = settleTarget.budgetLineId ?? '';
    const hasOverrideBudgetLine = settleDraft.budgetLineId !== inheritedLineId;

    settleExpense.mutate(
      {
        projectId,
        advanceId: settleTarget.id,
        ...(hasOverrideBudgetLine
          ? { budgetLineId: settleDraft.budgetLineId === '' ? null : settleDraft.budgetLineId }
          : {}),
        title,
        category: settleDraft.category,
        amount: settleDraft.amount.trim(),
        incurredOn,
        ...(settleDraft.vendorName.trim() !== '' ? { vendorName: settleDraft.vendorName.trim() } : {}),
        billable: settleDraft.billable,
        ...(settleDraft.note.trim() !== '' ? { note: settleDraft.note.trim() } : {}),
        idempotencyKey: settleIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          settleIdempotencyRef.current.rotate();
          if (mountedRef.current) {
            setSettleTarget(null);
            resetPagination();
          }
          invalidateCashAdvanceQueries();
        },
      },
    );
  };

  const handleReturnSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !returnTarget || recordCashReturn.isPending || hasInvalidDate(event.currentTarget)) return;

    const returnedOn = returnDraft.returnedOn.trim();
    if (!isValidExpenseAmountInput(returnDraft.amount)) {
      setReturnError(t('amountInvalidError'));
      focusFirstInvalid(returnFormRef.current);
      return;
    }
    if (!isCalendarDate(returnedOn)) {
      setReturnError(t('dateInvalidError'));
      focusFirstInvalid(returnFormRef.current);
      return;
    }

    setReturnError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    recordCashReturn.mutate(
      {
        projectId,
        advanceId: returnTarget.id,
        amount: returnDraft.amount.trim(),
        returnedOn,
        ...(returnDraft.note.trim() !== '' ? { note: returnDraft.note.trim() } : {}),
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
          invalidateCashAdvanceQueries();
        },
      },
    );
  };

  const handleProposeFinanceAdvance = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !proposeAdvanceTarget || proposeFinanceAdvance.isPending) return;

    const resolvedPartyId = proposeAdvanceDraft.partyId.trim() || proposeAdvanceTarget.recipientPartyId || '';
    if (resolvedPartyId === '') {
      setProposeAdvanceError(t('financePartyRequiredError'));
      return;
    }
    let parsedRate: string | undefined;
    const rawRate = proposeAdvanceDraft.exchangeRate.trim();
    if (rawRate !== '') {
      const normalized = parseExchangeRate(rawRate);
      if (normalized === null) {
        setProposeAdvanceError(t('exchangeRateInvalidError'));
        return;
      }
      parsedRate = normalized;
    }

    setProposeAdvanceError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    proposeFinanceAdvance.mutate(
      {
        projectId,
        advanceId: proposeAdvanceTarget.id,
        partyId: resolvedPartyId,
        payoutAccount: proposeAdvanceDraft.payoutAccount,
        ...(parsedRate !== undefined ? { exchangeRate: parsedRate } : {}),
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          if (mountedRef.current) {
            setProposeAdvanceTarget(null);
            resetPagination();
          }
          invalidateCashAdvanceQueries(true);
        },
      },
    );
  };

  const handleProposeFinanceSettlement = (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveCanManage || !proposeSettlementTarget || proposeFinanceSettlement.isPending) return;

    let parsedRate: string | undefined;
    const rawRate = proposeSettlementDraft.exchangeRate.trim();
    if (rawRate !== '') {
      const normalized = parseExchangeRate(rawRate);
      if (normalized === null) {
        setProposeSettlementError(t('exchangeRateInvalidError'));
        return;
      }
      parsedRate = normalized;
    }

    setProposeSettlementError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    const targetCanOfferRefundNow =
      money(proposeSettlementTarget.returnedCashAmount).greaterThan(
        money(proposeSettlementTarget.overspendReimbursedAmount),
      ) &&
      money(proposeSettlementTarget.openRemainingAmount).equals(ZERO) &&
      proposeSettlementTarget.unbridgedReceiptCount <= EMPLOYEE_ADVANCE_LINE_MAX;

    proposeFinanceSettlement.mutate(
      {
        projectId,
        advanceId: proposeSettlementTarget.id,
        ...(targetCanOfferRefundNow ? { deltaMode: proposeSettlementDraft.deltaMode } : {}),
        ...(parsedRate !== undefined ? { exchangeRate: parsedRate } : {}),
        acknowledgeNonCashVatRisk: proposeSettlementDraft.acknowledgeNonCashVatRisk,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          if (mountedRef.current) {
            setProposeSettlementTarget(null);
            resetPagination();
          }
          invalidateCashAdvanceQueries(true);
        },
      },
    );
  };

  const summary = data?.summary;

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-cash-advances-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
            {summary && summary.openAdvanceCount > 0 && (
              <Badge variant="warning" className="text-xs tabular-nums" data-testid="cash-advances-open-count-badge">
                {t('openCountBadge', { count: String(summary.openAdvanceCount) })}
              </Badge>
            )}
            {summary && summary.overdueOpenCount > 0 && (
              <Badge variant="destructive" className="text-xs tabular-nums" data-testid="cash-advances-overdue-badge">
                {t('overdueCountBadge', { count: String(summary.overdueOpenCount) })}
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
              setStatusFilter(e.target.value as '' | ProjectCashAdvanceStatusContract);
            }}
            className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
            data-testid="cash-advances-status-filter"
          >
            <NativeSelectOption value="">{t('filterAllStatuses')}</NativeSelectOption>
            {PROJECT_CASH_ADVANCE_STATUSES_CONTRACT.map((st) => (
              <NativeSelectOption key={st} value={st}>
                {t(`statuses.${st}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {effectiveCanManage && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => {
                createIdempotencyRef.current.rotate();
                setCreateError(null);
                setCreateOpen((prev) => !prev);
              }}
              data-testid="cash-advance-create-toggle"
            >
              {createOpen ? t('cancelBtn') : t('createBtn')}
            </Button>
          )}
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-testid="cash-advances-summary-kpis">
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiOpenLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="cash-advances-open-total">
              {formatDecimalMoney(summary.openAdvanceAmount, locale)} {effectiveCurrency}
            </p>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiSettledLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {formatDecimalMoney(summary.totalSettledExpenseAmount, locale)} {effectiveCurrency}
            </p>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <p className="text-xs text-muted-foreground">{t('kpiReturnedLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
              {formatDecimalMoney(summary.totalReturnedCashAmount, locale)} {effectiveCurrency}
            </p>
          </div>
        </div>
      )}

      {effectiveCanManage && createOpen && (
        <form
          ref={createFormRef}
          noValidate
          onSubmit={handleCreateSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="cash-advance-create-form"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-adv-purpose`} className="text-xs">
                {t('titleLabel')}
              </Label>
              <Input
                id={`${idPrefix}-adv-purpose`}
                maxLength={PROJECT_CASH_ADVANCE_PURPOSE_MAX}
                value={createDraft.purpose}
                placeholder={t('titlePlaceholder')}
                onChange={(e) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, purpose: e.target.value }));
                }}
                className="min-h-11 text-xs"
                data-testid="cash-advance-title-input"
                required
              />
            </div>

            {members.length > 0 && (
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-adv-member`} className="text-xs">
                  {t('recipientMemberLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-adv-member`}
                  value={createDraft.recipientUserId}
                  onChange={(e) => {
                    const userId = e.target.value;
                    const chosen = members.find((m) => m.userId === userId);
                    const memberLabel = chosen ? (chosen.displayName ?? chosen.email ?? '') : '';
                    createIdempotencyRef.current.rotate();
                    setCreateDraft((prev) => ({
                      ...prev,
                      recipientUserId: userId,
                      recipientName: memberLabel !== '' ? memberLabel : prev.recipientName,
                    }));
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="cash-advance-member-select"
                >
                  <NativeSelectOption value="">{t('recipientMemberNone')}</NativeSelectOption>
                  {members.map((member) => (
                    <NativeSelectOption key={member.userId} value={member.userId}>
                      {member.displayName ?? member.email ?? member.userId}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-adv-recipient`} className="text-xs">
                {t('recipientNameLabel')}
              </Label>
              <Input
                id={`${idPrefix}-adv-recipient`}
                maxLength={PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX}
                value={createDraft.recipientName}
                placeholder={t('recipientNamePlaceholder')}
                onChange={(e) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, recipientName: e.target.value }));
                }}
                className="min-h-11 text-xs"
                data-testid="cash-advance-recipient-input"
                required
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-adv-amount`} className="text-xs">
                {t('amountLabel', { currency: effectiveCurrency })}
              </Label>
              <Input
                id={`${idPrefix}-adv-amount`}
                type="text"
                inputMode="decimal"
                value={createDraft.amount}
                placeholder={t('amountPlaceholder')}
                onChange={(e) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, amount: e.target.value }));
                }}
                className="min-h-11 text-xs tabular-nums"
                data-testid="cash-advance-amount-input"
                required
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-adv-date`} className="text-xs">
                {t('disbursedOnLabel')}
              </Label>
              <DateInput
                id={`${idPrefix}-adv-date`}
                value={createDraft.advanceDate}
                inputClassName="min-h-11"
                onChange={(val) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, advanceDate: val }));
                }}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-adv-due`} className="text-xs">
                {t('settlementDueOnLabel')}
              </Label>
              <DateInput
                id={`${idPrefix}-adv-due`}
                value={createDraft.dueDate}
                inputClassName="min-h-11"
                onChange={(val) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, dueDate: val }));
                }}
              />
            </div>

            {(selectableCreateBudgetLines.length > 0 || createDraft.budgetLineId !== '') && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-adv-budget-line`} className="text-xs">
                  {t('budgetLineLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-adv-budget-line`}
                  value={createDraft.budgetLineId}
                  onChange={(e) => {
                    createIdempotencyRef.current.rotate();
                    setCreateDraft((prev) => ({ ...prev, budgetLineId: e.target.value }));
                  }}
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="cash-advance-budget-line-select"
                >
                  <NativeSelectOption value="">{t('budgetLineNoneOption')}</NativeSelectOption>
                  {selectableCreateBudgetLines.map((line) => (
                    <NativeSelectOption key={line.id} value={line.id}>
                      {line.code} - {line.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-adv-note`} className="text-xs">
                {t('noteLabel')}
              </Label>
              <Textarea
                id={`${idPrefix}-adv-note`}
                rows={2}
                maxLength={PROJECT_CASH_ADVANCE_NOTE_MAX}
                value={createDraft.note}
                placeholder={t('notePlaceholder')}
                onChange={(e) => {
                  createIdempotencyRef.current.rotate();
                  setCreateDraft((prev) => ({ ...prev, note: e.target.value }));
                }}
                className="text-xs"
              />
            </div>
          </div>

          {createError && <ErrorText>{createError}</ErrorText>}
          {createAdvance.error && <ErrorText>{errorMessage(createAdvance.error)}</ErrorText>}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => setCreateOpen(false)}
            >
              {t('cancelBtn')}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              loading={createAdvance.isPending}
              data-testid="cash-advance-submit-btn"
            >
              {createAdvance.isPending ? t('savingBtn') : t('saveBtn')}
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
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => void listQuery.refetch()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      ) : listQuery.isPending && !data ? (
        <RowsSkeleton rows={2} />
      ) : advances.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="cash-advances-empty">
          {t('emptyHint')}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="cash-advances-list">
          {advances.map((advance) => {
            const liveItem = liveByAdvanceId.get(advance.id) ?? null;
            const remainingDec = money(advance.openRemainingAmount);
            const hasRemaining = remainingDec.greaterThan(ZERO);
            const hasOverspend = money(advance.overspendReimbursedAmount).greaterThan(ZERO);
            const isActive = advance.status === 'open' || advance.status === 'partially_settled';
            const proposalId = liveItem?.financeAdvanceProposalId ?? advance.financeAdvanceProposalId;
            const proposalStatus = liveItem?.financeAdvanceProposalStatus ?? null;
            const financeAdvanceCancelledAndTerminal =
              effectiveFinanceEnabled &&
              liveItem !== null &&
              (advance.financeAdvanceId === null || liveItem.financeAdvanceStatus === 'cancelled') &&
              (proposalId === null ||
                proposalStatus === 'rejected' ||
                proposalStatus === 'cancelled' ||
                proposalStatus === 'failed');
            const canCancel =
              effectiveCanManage &&
              advance.status === 'open' &&
              money(advance.settledExpenseAmount).equals(ZERO) &&
              money(advance.returnedCashAmount).equals(ZERO) &&
              ((advance.financeAdvanceId === null && advance.financeAdvanceProposalId === null) ||
                financeAdvanceCancelledAndTerminal);
            const canResetAdvanceLink =
              effectiveCanManage &&
              effectiveFinanceEnabled &&
              (advance.financeAdvanceId !== null || advance.financeAdvanceProposalId !== null) &&
              liveItem !== null &&
              (advance.financeAdvanceId === null ||
                liveItem.financeAdvanceStatus === 'draft' ||
                liveItem.financeAdvanceStatus === 'cancelled') &&
              (proposalStatus === 'rejected' ||
                proposalStatus === 'cancelled' ||
                proposalStatus === 'failed' ||
                liveItem.financeAdvanceStatus === 'cancelled');
            const canProposeFinanceAdvance =
              effectiveCanManage &&
              effectiveFinanceEnabled &&
              isActive &&
              advance.financeAdvanceId === null &&
              advance.financeAdvanceProposalId === null;
            const canProposeFinanceSettlement =
              effectiveCanManage &&
              effectiveFinanceEnabled &&
              advance.financeAdvanceId !== null &&
              advance.unbridgedReceiptCount > 0 &&
              (liveItem === null ||
                liveItem.financeAdvanceStatus === 'disbursed' ||
                liveItem.financeAdvanceStatus === 'partially_settled');
            const canOfferRefundNow =
              money(advance.returnedCashAmount).greaterThan(money(advance.overspendReimbursedAmount)) &&
              !hasRemaining &&
              advance.unbridgedReceiptCount <= EMPLOYEE_ADVANCE_LINE_MAX;
            const settlementClaims = liveItem?.settlementClaims ?? [];
            const rejectedOrFailedClaims = settlementClaims.filter(
              (c) =>
                c.financeClaimStatus === 'cancelled' ||
                c.financeClaimStatus === 'rejected' ||
                c.financeClaimProposalStatus === 'rejected' ||
                c.financeClaimProposalStatus === 'cancelled' ||
                c.financeClaimProposalStatus === 'failed',
            );
            const canResetSettlementClaims =
              effectiveCanManage && effectiveFinanceEnabled && rejectedOrFailedClaims.length > 0;
            const firstClaimDecisionNote =
              rejectedOrFailedClaims.find((c) => c.financeClaimDecisionNote !== null)?.financeClaimDecisionNote ?? null;
            const hasPendingOrResettableSettlementClaim =
              rejectedOrFailedClaims.length > 0 ||
              settlementClaims.some(
                (c) =>
                  c.financeClaimStatus === 'draft' ||
                  c.financeClaimStatus === 'pending_approval' ||
                  c.financeClaimProposalStatus === 'pending' ||
                  c.financeClaimProposalStatus === 'approved' ||
                  c.financeClaimProposalStatus === 'expired',
              );
            const hasUnreconciledCashReturnInFinance =
              effectiveFinanceEnabled &&
              advance.financeAdvanceId !== null &&
              advance.status === 'settled' &&
              advance.unbridgedReceiptCount === 0 &&
              advance.unbridgedCashReturnCount > 0 &&
              liveItem !== null &&
              (liveItem.financeAdvanceStatus === 'disbursed' ||
                liveItem.financeAdvanceStatus === 'partially_settled') &&
              !hasPendingOrResettableSettlementClaim;
            const isHistoryOpen = expandedHistoryIds.has(advance.id);
            const effectiveBookCurrency = liveItem?.financeAdvanceCurrency ?? orgBookCurrency;

            return (
              <li
                key={advance.id}
                className="space-y-2 rounded-lg border border-border/70 bg-muted/15 p-3"
                data-testid={`cash-advance-row-${advance.id}`}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge
                        variant={statusBadgeVariant(advance.status)}
                        className="h-5 px-1.5 text-xs"
                        data-testid={`cash-advance-status-${advance.id}`}
                      >
                        {t(`statuses.${advance.status}`)}
                      </Badge>
                      {advance.isOverdue && (
                        <Badge
                          variant="destructive"
                          className="h-5 px-1.5 text-xs"
                          data-testid={`cash-advance-overdue-${advance.id}`}
                        >
                          {t('overdueBadge')}
                        </Badge>
                      )}
                      {advance.budgetLineId !== null && (
                        <Badge
                          variant="secondary"
                          className="h-5 px-1.5 font-mono text-xs"
                          aria-label={
                            budgetLineById.has(advance.budgetLineId)
                              ? `${budgetLineById.get(advance.budgetLineId)!.code} - ${budgetLineById.get(advance.budgetLineId)!.name}`
                              : undefined
                          }
                          data-testid={`cash-advance-budget-line-badge-${advance.id}`}
                        >
                          {budgetLineById.get(advance.budgetLineId)?.code ?? t('budgetLineLinkedFallback')}
                        </Badge>
                      )}
                      {effectiveFinanceEnabled && liveItem && (
                        <Badge
                          variant={financeStatusBadgeVariant(liveItem)}
                          className="h-5 px-1.5 text-xs"
                          data-testid={`cash-advance-finance-badge-${advance.id}`}
                        >
                          {liveItem.financeAdvanceStatus
                            ? t(`financeStatuses.${liveItem.financeAdvanceStatus}`)
                            : t(`financeProposalStatuses.${proposalStatus ?? 'none'}`)}
                        </Badge>
                      )}
                      <span className="font-semibold text-foreground tabular-nums">
                        {formatDecimalMoney(advance.amount, locale)} {advance.currency}
                      </span>
                    </div>

                    <p className="text-xs font-medium text-foreground">{advance.purpose}</p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      <span>{advance.recipientName}</span>
                      <span>·</span>
                      <span>{t('disbursedInline', { date: f.date(`${advance.advanceDate}T00:00:00Z`) })}</span>
                      {advance.dueDate && (
                        <>
                          <span>·</span>
                          <span>{t('dueInline', { date: f.date(`${advance.dueDate}T00:00:00Z`) })}</span>
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                      <span data-testid={`cash-advance-remaining-${advance.id}`}>
                        {t('remainingInline', {
                          amount: formatDecimalMoney(advance.openRemainingAmount, locale),
                          currency: advance.currency,
                        })}
                      </span>
                      <span>
                        {t('settledInline', {
                          amount: formatDecimalMoney(advance.settledExpenseAmount, locale),
                          currency: advance.currency,
                        })}
                      </span>
                      <span>
                        {t('returnedInline', {
                          amount: formatDecimalMoney(advance.returnedCashAmount, locale),
                          currency: advance.currency,
                        })}
                      </span>
                      {hasOverspend && (
                        <span className="text-warning">
                          {t('overspendInline', {
                            amount: formatDecimalMoney(advance.overspendReimbursedAmount, locale),
                            currency: advance.currency,
                          })}
                        </span>
                      )}
                    </div>

                    {resolvedSlug !== '' && effectiveFinanceEnabled && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {proposalId &&
                          (proposalStatus === null ||
                            proposalStatus === 'pending' ||
                            proposalStatus === 'approved' ||
                            proposalStatus === 'expired') && (
                            <Link
                              to="/$slug/inbox/$id"
                              params={{ slug: resolvedSlug, id: proposalId }}
                              className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                              data-testid={`cash-advance-inbox-link-${advance.id}`}
                            >
                              {t('openInboxProposalLink')}
                            </Link>
                          )}
                        {liveItem?.financePayoutJournalEntryId && (
                          <Link
                            to="/$slug/journal"
                            params={{ slug: resolvedSlug }}
                            hash={`entry-${liveItem.financePayoutJournalEntryId}`}
                            className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                            data-testid={`cash-advance-journal-link-${advance.id}`}
                          >
                            {t('openJournalEntryLink')}
                          </Link>
                        )}
                      </div>
                    )}

                    {effectiveFinanceEnabled && rejectedOrFailedClaims.length > 0 && (
                      <p
                        className="text-xs text-destructive"
                        data-testid={`cash-advance-settlement-claim-alert-${advance.id}`}
                      >
                        {firstClaimDecisionNote
                          ? t('settlementClaimRejectedWithNote', { note: firstClaimDecisionNote })
                          : t('settlementClaimRejectedNotice')}
                      </p>
                    )}

                    {hasUnreconciledCashReturnInFinance && (
                      <p
                        className="text-xs text-warning"
                        data-testid={`cash-advance-unreconciled-return-alert-${advance.id}`}
                      >
                        {t('unreconciledCashReturnNotice')}
                      </p>
                    )}

                    {rowActionError !== null && rowActionError.advanceId === advance.id && (
                      <ErrorText>{errorMessage(rowActionError.error)}</ErrorText>
                    )}
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {effectiveCanManage && isActive && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 px-2.5 text-xs md:min-h-8"
                          onClick={() => {
                            editIdempotencyRef.current.rotate();
                            setEditError(null);
                            updateAdvance.reset();
                            setSettleTarget(null);
                            setReturnTarget(null);
                            setEditingAdvance(advance);
                            setEditDraft({
                              purpose: advance.purpose,
                              recipientUserId: advance.recipientUserId ?? '',
                              recipientName: advance.recipientName,
                              amount: advance.amount,
                              advanceDate: advance.advanceDate,
                              dueDate: advance.dueDate ?? '',
                              budgetLineId: advance.budgetLineId ?? '',
                              note: advance.note ?? '',
                            });
                          }}
                          data-testid={`cash-advance-edit-btn-${advance.id}`}
                        >
                          {t('editBtn')}
                        </Button>

                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 px-2.5 text-xs md:min-h-8"
                          onClick={() => {
                            settleIdempotencyRef.current.rotate();
                            setSettleError(null);
                            setEditingAdvance(null);
                            setReturnTarget(null);
                            setSettleTarget(advance);
                            setSettleDraft({
                              title: '',
                              category: 'equipment',
                              budgetLineId: advance.budgetLineId ?? '',
                              amount: '',
                              incurredOn: todayLocalIsoDate(),
                              vendorName: '',
                              billable: false,
                              note: '',
                            });
                          }}
                          data-testid={`cash-advance-settle-btn-${advance.id}`}
                        >
                          {t('settleReceiptBtn')}
                        </Button>

                        {hasRemaining && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 px-2.5 text-xs md:min-h-8"
                            onClick={() => {
                              returnIdempotencyRef.current.rotate();
                              setReturnError(null);
                              setSettleTarget(null);
                              setReturnTarget(advance);
                              setReturnDraft({
                                amount: advance.openRemainingAmount,
                                returnedOn: todayLocalIsoDate(),
                                note: '',
                              });
                            }}
                            data-testid={`cash-advance-return-btn-${advance.id}`}
                          >
                            {t('recordReturnBtn')}
                          </Button>
                        )}
                      </>
                    )}

                    {canProposeFinanceAdvance && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs md:min-h-8"
                        onClick={() => {
                          setProposeAdvanceError(null);
                          setProposeAdvanceTarget(advance);
                          setProposeAdvanceDraft({
                            partyId: advance.recipientPartyId ?? '',
                            payoutAccount: '1121',
                            exchangeRate: '',
                          });
                        }}
                        data-testid={`cash-advance-propose-finance-btn-${advance.id}`}
                      >
                        {t('proposeFinanceAdvanceBtn')}
                      </Button>
                    )}

                    {canProposeFinanceSettlement && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs md:min-h-8"
                        onClick={() => {
                          setProposeSettlementError(null);
                          setProposeSettlementTarget(advance);
                          setProposeSettlementDraft({
                            exchangeRate: '',
                            deltaMode: canOfferRefundNow ? 'refund_now' : 'keep_open',
                            acknowledgeNonCashVatRisk: false,
                          });
                        }}
                        data-testid={`cash-advance-propose-settlement-btn-${advance.id}`}
                      >
                        {t('proposeFinanceSettlementBtn', { count: String(advance.unbridgedReceiptCount) })}
                      </Button>
                    )}

                    {canResetSettlementClaims && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs md:min-h-8"
                        loading={resetFinanceLink.isPending}
                        onClick={() => {
                          setRowActionError(null);
                          const originEpoch = getCacheEpoch(queryClient);
                          const originLiveOrg = captureCurrentOrg();
                          resetFinanceLink.mutate(
                            {
                              projectId,
                              advanceId: advance.id,
                              target: 'settlement',
                              idempotencyKey: crypto.randomUUID(),
                            },
                            {
                              onSuccess: () => {
                                if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
                                if (mountedRef.current) resetPagination();
                                invalidateCashAdvanceQueries(true);
                              },
                              onError: (err) => {
                                if (mountedRef.current) setRowActionError({ advanceId: advance.id, error: err });
                              },
                            },
                          );
                        }}
                        data-testid={`cash-advance-reset-settlement-btn-${advance.id}`}
                      >
                        {t('resetSettlementLinkBtn')}
                      </Button>
                    )}

                    {canResetAdvanceLink && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs md:min-h-8"
                        loading={resetFinanceLink.isPending}
                        onClick={() => {
                          setRowActionError(null);
                          const originEpoch = getCacheEpoch(queryClient);
                          const originLiveOrg = captureCurrentOrg();
                          resetFinanceLink.mutate(
                            {
                              projectId,
                              advanceId: advance.id,
                              target: 'advance',
                              idempotencyKey: crypto.randomUUID(),
                            },
                            {
                              onSuccess: () => {
                                if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
                                if (mountedRef.current) resetPagination();
                                invalidateCashAdvanceQueries(true);
                              },
                              onError: (err) => {
                                if (mountedRef.current) setRowActionError({ advanceId: advance.id, error: err });
                              },
                            },
                          );
                        }}
                        data-testid={`cash-advance-reset-link-btn-${advance.id}`}
                      >
                        {t('resetFinanceLinkBtn')}
                      </Button>
                    )}

                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 px-2.5 text-xs md:min-h-8"
                      onClick={() => toggleHistory(advance.id)}
                      data-testid={`cash-advance-history-toggle-${advance.id}`}
                    >
                      {isHistoryOpen ? t('hideHistoryBtn') : t('showHistoryBtn')}
                    </Button>

                    {canCancel && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs text-destructive hover:text-destructive md:min-h-8"
                        onClick={() => setCancellingAdvance(advance)}
                        data-testid={`cash-advance-cancel-btn-${advance.id}`}
                      >
                        {t('cancelAdvanceBtn')}
                      </Button>
                    )}
                  </div>
                </div>

                {editingAdvance?.id === advance.id && (() => {
                  const isAmountLocked =
                    advance.settlementCount > 0 ||
                    money(advance.settledExpenseAmount).greaterThan(ZERO) ||
                    money(advance.returnedCashAmount).greaterThan(ZERO) ||
                    advance.financeAdvanceId !== null ||
                    advance.financeAdvanceProposalId !== null;
                  return (
                    <form
                      ref={editFormRef}
                      noValidate
                      onSubmit={handleEditSubmit}
                      className="space-y-2.5 rounded-md border border-border bg-background p-3"
                      data-testid={`cash-advance-edit-form-${advance.id}`}
                    >
                      <p className="text-xs font-semibold text-foreground">{t('editFormTitle')}</p>
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1 sm:col-span-2">
                          <Label htmlFor={`${idPrefix}-edit-purpose`} className="text-xs">
                            {t('titleLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-edit-purpose`}
                            maxLength={PROJECT_CASH_ADVANCE_PURPOSE_MAX}
                            value={editDraft.purpose}
                            onChange={(e) => {
                              editIdempotencyRef.current.rotate();
                              setEditDraft((prev) => ({ ...prev, purpose: e.target.value }));
                            }}
                            className="min-h-11 text-xs"
                            required
                          />
                        </div>

                        {!isAmountLocked && (
                          <>
                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-edit-recipient`} className="text-xs">
                                {t('recipientNameLabel')}
                              </Label>
                              <Input
                                id={`${idPrefix}-edit-recipient`}
                                maxLength={PROJECT_CASH_ADVANCE_RECIPIENT_NAME_MAX}
                                value={editDraft.recipientName}
                                onChange={(e) => {
                                  editIdempotencyRef.current.rotate();
                                  setEditDraft((prev) => ({ ...prev, recipientName: e.target.value }));
                                }}
                                className="min-h-11 text-xs"
                                required
                              />
                            </div>

                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-edit-amount`} className="text-xs">
                                {t('amountLabel', { currency: advance.currency })}
                              </Label>
                              <Input
                                id={`${idPrefix}-edit-amount`}
                                type="text"
                                inputMode="decimal"
                                value={editDraft.amount}
                                onChange={(e) => {
                                  editIdempotencyRef.current.rotate();
                                  setEditDraft((prev) => ({ ...prev, amount: e.target.value }));
                                }}
                                className="min-h-11 text-xs tabular-nums"
                                required
                              />
                            </div>

                            <div className="space-y-1">
                              <Label htmlFor={`${idPrefix}-edit-date`} className="text-xs">
                                {t('disbursedOnLabel')}
                              </Label>
                              <DateInput
                                id={`${idPrefix}-edit-date`}
                                value={editDraft.advanceDate}
                                inputClassName="min-h-11"
                                onChange={(val) => {
                                  editIdempotencyRef.current.rotate();
                                  setEditDraft((prev) => ({ ...prev, advanceDate: val }));
                                }}
                              />
                            </div>
                          </>
                        )}

                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-edit-due`} className="text-xs">
                            {t('settlementDueOnLabel')}
                          </Label>
                          <DateInput
                            id={`${idPrefix}-edit-due`}
                            value={editDraft.dueDate}
                            inputClassName="min-h-11"
                            onChange={(val) => {
                              editIdempotencyRef.current.rotate();
                              setEditDraft((prev) => ({ ...prev, dueDate: val }));
                            }}
                          />
                        </div>

                        {(selectableEditBudgetLines.length > 0 || editDraft.budgetLineId !== '') && (
                          <div className="space-y-1 sm:col-span-2">
                            <Label htmlFor={`${idPrefix}-edit-budget-line`} className="text-xs">
                              {t('budgetLineLabel')}
                            </Label>
                            <NativeSelect
                              id={`${idPrefix}-edit-budget-line`}
                              value={editDraft.budgetLineId}
                              onChange={(e) => {
                                editIdempotencyRef.current.rotate();
                                setEditDraft((prev) => ({ ...prev, budgetLineId: e.target.value }));
                              }}
                              className="w-full text-xs [&>select]:min-h-11"
                              data-testid="cash-advance-edit-budget-line-select"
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

                        <div className="space-y-1 sm:col-span-2">
                          <Label htmlFor={`${idPrefix}-edit-note`} className="text-xs">
                            {t('noteLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-edit-note`}
                            maxLength={PROJECT_CASH_ADVANCE_NOTE_MAX}
                            value={editDraft.note}
                            onChange={(e) => {
                              editIdempotencyRef.current.rotate();
                              setEditDraft((prev) => ({ ...prev, note: e.target.value }));
                            }}
                            className="min-h-11 text-xs"
                          />
                        </div>
                      </div>

                      {editError && <ErrorText>{editError}</ErrorText>}
                      {updateAdvance.error && <ErrorText>{errorMessage(updateAdvance.error)}</ErrorText>}

                      <div className="flex flex-wrap justify-end gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-8"
                          onClick={() => setEditingAdvance(null)}
                        >
                          {t('cancelBtn')}
                        </Button>
                        <Button
                          type="submit"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-8"
                          loading={updateAdvance.isPending}
                          data-testid="cash-advance-edit-submit-btn"
                        >
                          {updateAdvance.isPending ? t('savingBtn') : t('saveBtn')}
                        </Button>
                      </div>
                    </form>
                  );
                })()}

                {settleTarget?.id === advance.id && (
                  <form
                    ref={settleFormRef}
                    noValidate
                    onSubmit={handleSettleSubmit}
                    className="space-y-2.5 rounded-md border border-border bg-background p-3"
                    data-testid={`cash-advance-settle-form-${advance.id}`}
                  >
                    <p className="text-xs font-semibold text-foreground">{t('settleFormTitle')}</p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-settle-title`} className="text-xs">
                          {t('receiptTitleLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-settle-title`}
                          maxLength={PROJECT_EXPENSE_TITLE_MAX}
                          value={settleDraft.title}
                          placeholder={t('receiptTitlePlaceholder')}
                          onChange={(e) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, title: e.target.value }));
                          }}
                          className="min-h-11 text-xs"
                          data-testid="cash-advance-settle-title-input"
                          required
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-settle-category`} className="text-xs">
                          {tExpenses('categoryLabel')}
                        </Label>
                        <NativeSelect
                          id={`${idPrefix}-settle-category`}
                          value={settleDraft.category}
                          onChange={(e) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({
                              ...prev,
                              category: e.target.value as ProjectExpenseCategory,
                            }));
                          }}
                          className="w-full text-xs [&>select]:min-h-11"
                        >
                          {PROJECT_EXPENSE_CATEGORIES.map((cat) => (
                            <NativeSelectOption key={cat} value={cat}>
                              {tExpenses(`categories.${cat}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-settle-amount`} className="text-xs">
                          {t('amountLabel', { currency: advance.currency })}
                        </Label>
                        <Input
                          id={`${idPrefix}-settle-amount`}
                          type="text"
                          inputMode="decimal"
                          value={settleDraft.amount}
                          placeholder={t('amountPlaceholder')}
                          onChange={(e) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, amount: e.target.value }));
                          }}
                          className="min-h-11 text-xs tabular-nums"
                          data-testid="cash-advance-settle-amount-input"
                          required
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-settle-date`} className="text-xs">
                          {t('incurredOnLabel')}
                        </Label>
                        <DateInput
                          id={`${idPrefix}-settle-date`}
                          value={settleDraft.incurredOn}
                          inputClassName="min-h-11"
                          onChange={(val) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, incurredOn: val }));
                          }}
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-settle-vendor`} className="text-xs">
                          {tExpenses('vendorLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-settle-vendor`}
                          maxLength={PROJECT_EXPENSE_VENDOR_MAX}
                          value={settleDraft.vendorName}
                          onChange={(e) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, vendorName: e.target.value }));
                          }}
                          className="min-h-11 text-xs"
                        />
                      </div>

                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 self-end text-xs text-foreground">
                        <Checkbox
                          checked={settleDraft.billable}
                          onCheckedChange={(checked) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, billable: checked === true }));
                          }}
                        />
                        <span>{tExpenses('billableLabel')}</span>
                      </label>

                      {(selectableSettleBudgetLines.length > 0 || settleDraft.budgetLineId !== '') && (
                        <div className="space-y-1 sm:col-span-2">
                          <Label htmlFor={`${idPrefix}-settle-budget-line`} className="text-xs">
                            {t('settleBudgetLineLabel')}
                          </Label>
                          <NativeSelect
                            id={`${idPrefix}-settle-budget-line`}
                            value={settleDraft.budgetLineId}
                            onChange={(e) => {
                              settleIdempotencyRef.current.rotate();
                              setSettleDraft((prev) => ({ ...prev, budgetLineId: e.target.value }));
                            }}
                            className="w-full text-xs [&>select]:min-h-11"
                            data-testid="cash-advance-settle-budget-line-select"
                          >
                            <NativeSelectOption value="">{t('budgetLineNoneOption')}</NativeSelectOption>
                            {selectableSettleBudgetLines.map((line) => (
                              <NativeSelectOption key={line.id} value={line.id}>
                                {line.code} - {line.name}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      )}

                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`${idPrefix}-settle-note`} className="text-xs">
                          {t('noteLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-settle-note`}
                          maxLength={PROJECT_EXPENSE_NOTE_MAX}
                          value={settleDraft.note}
                          onChange={(e) => {
                            settleIdempotencyRef.current.rotate();
                            setSettleDraft((prev) => ({ ...prev, note: e.target.value }));
                          }}
                          className="min-h-11 text-xs"
                        />
                      </div>
                    </div>

                    {settleError && <ErrorText>{settleError}</ErrorText>}
                    {settleExpense.error && <ErrorText>{errorMessage(settleExpense.error)}</ErrorText>}

                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => setSettleTarget(null)}
                      >
                        {t('cancelBtn')}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        loading={settleExpense.isPending}
                        data-testid="cash-advance-settle-submit-btn"
                      >
                        {settleExpense.isPending ? t('savingBtn') : t('confirmSettleBtn')}
                      </Button>
                    </div>
                  </form>
                )}

                {returnTarget?.id === advance.id && (
                  <form
                    ref={returnFormRef}
                    noValidate
                    onSubmit={handleReturnSubmit}
                    className="space-y-2.5 rounded-md border border-border bg-background p-3"
                    data-testid={`cash-advance-return-form-${advance.id}`}
                  >
                    <p className="text-xs font-semibold text-foreground">{t('returnFormTitle')}</p>
                    {effectiveFinanceEnabled && advance.financeAdvanceId !== null && (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid={`cash-advance-return-finance-hint-${advance.id}`}
                      >
                        {t('returnFinanceGuidanceHint')}
                      </p>
                    )}
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-return-amount`} className="text-xs">
                          {t('amountLabel', { currency: advance.currency })}
                        </Label>
                        <Input
                          id={`${idPrefix}-return-amount`}
                          type="text"
                          inputMode="decimal"
                          value={returnDraft.amount}
                          onChange={(e) => {
                            returnIdempotencyRef.current.rotate();
                            setReturnDraft((prev) => ({ ...prev, amount: e.target.value }));
                          }}
                          className="min-h-11 text-xs tabular-nums"
                          data-testid="cash-advance-return-amount-input"
                          required
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-return-date`} className="text-xs">
                          {t('incurredOnLabel')}
                        </Label>
                        <DateInput
                          id={`${idPrefix}-return-date`}
                          value={returnDraft.returnedOn}
                          inputClassName="min-h-11"
                          onChange={(val) => {
                            returnIdempotencyRef.current.rotate();
                            setReturnDraft((prev) => ({ ...prev, returnedOn: val }));
                          }}
                        />
                      </div>

                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`${idPrefix}-return-note`} className="text-xs">
                          {t('noteLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-return-note`}
                          maxLength={PROJECT_CASH_ADVANCE_NOTE_MAX}
                          value={returnDraft.note}
                          onChange={(e) => {
                            returnIdempotencyRef.current.rotate();
                            setReturnDraft((prev) => ({ ...prev, note: e.target.value }));
                          }}
                          className="min-h-11 text-xs"
                        />
                      </div>
                    </div>

                    {returnError && <ErrorText>{returnError}</ErrorText>}
                    {recordCashReturn.error && <ErrorText>{errorMessage(recordCashReturn.error)}</ErrorText>}

                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => setReturnTarget(null)}
                      >
                        {t('cancelBtn')}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        loading={recordCashReturn.isPending}
                        data-testid="cash-advance-return-submit-btn"
                      >
                        {recordCashReturn.isPending ? t('savingBtn') : t('confirmReturnBtn')}
                      </Button>
                    </div>
                  </form>
                )}

                {effectiveFinanceEnabled && proposeAdvanceTarget?.id === advance.id && (
                  <form
                    noValidate
                    onSubmit={handleProposeFinanceAdvance}
                    className="space-y-2.5 rounded-md border border-border bg-background p-3"
                    data-testid={`cash-advance-propose-finance-form-${advance.id}`}
                  >
                    <p className="text-xs font-semibold text-foreground">{t('proposeFinanceAdvanceTitle')}</p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`${idPrefix}-fin-party`} className="text-xs">
                          {t('financePartyLabel')}
                        </Label>
                        <PartyCombobox
                          value={proposeAdvanceDraft.partyId}
                          onChange={(partyId) => setProposeAdvanceDraft((prev) => ({ ...prev, partyId }))}
                          noneLabel={t('financePartyNone')}
                          inputProps={{ id: `${idPrefix}-fin-party`, className: 'min-h-11 text-xs' }}
                          testId="cash-advance-finance-party-picker"
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-fin-payout`} className="text-xs">
                          {t('payoutAccountLabel')}
                        </Label>
                        <NativeSelect
                          id={`${idPrefix}-fin-payout`}
                          value={proposeAdvanceDraft.payoutAccount}
                          onChange={(e) =>
                            setProposeAdvanceDraft((prev) => ({
                              ...prev,
                              payoutAccount: e.target.value as '1121' | '1111',
                            }))
                          }
                          className="w-full text-xs [&>select]:min-h-11"
                        >
                          <NativeSelectOption value="1121">{t('payoutBankOption')}</NativeSelectOption>
                          <NativeSelectOption value="1111">{t('payoutCashOption')}</NativeSelectOption>
                        </NativeSelect>
                      </div>

                      {advance.currency !== effectiveBookCurrency && (
                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-fin-rate`} className="text-xs">
                            {t('exchangeRateLabel', {
                              currency: advance.currency,
                              bookCurrency: effectiveBookCurrency,
                            })}
                          </Label>
                          <Input
                            id={`${idPrefix}-fin-rate`}
                            type="text"
                            inputMode="decimal"
                            value={proposeAdvanceDraft.exchangeRate}
                            placeholder={t('exchangeRatePlaceholder')}
                            onChange={(e) =>
                              setProposeAdvanceDraft((prev) => ({ ...prev, exchangeRate: e.target.value }))
                            }
                            className="min-h-11 text-xs tabular-nums"
                          />
                        </div>
                      )}
                    </div>

                    {proposeAdvanceError && <ErrorText>{proposeAdvanceError}</ErrorText>}
                    {proposeFinanceAdvance.error && <ErrorText>{errorMessage(proposeFinanceAdvance.error)}</ErrorText>}

                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => setProposeAdvanceTarget(null)}
                      >
                        {t('cancelBtn')}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        loading={proposeFinanceAdvance.isPending}
                        data-testid="cash-advance-propose-finance-submit-btn"
                      >
                        {proposeFinanceAdvance.isPending ? t('submittingBtn') : t('sendProposalBtn')}
                      </Button>
                    </div>
                  </form>
                )}

                {effectiveFinanceEnabled && proposeSettlementTarget?.id === advance.id && (
                  <form
                    noValidate
                    onSubmit={handleProposeFinanceSettlement}
                    className="space-y-2.5 rounded-md border border-border bg-background p-3"
                    data-testid={`cash-advance-propose-settlement-form-${advance.id}`}
                  >
                    <p className="text-xs font-semibold text-foreground">{t('proposeFinanceSettlementTitle')}</p>
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-fin-delta-mode`} className="text-xs">
                          {t('settlementDeltaModeLabel')}
                        </Label>
                        <NativeSelect
                          id={`${idPrefix}-fin-delta-mode`}
                          value={canOfferRefundNow ? proposeSettlementDraft.deltaMode : 'keep_open'}
                          onChange={(e) =>
                            setProposeSettlementDraft((prev) => ({
                              ...prev,
                              deltaMode: e.target.value as 'keep_open' | 'refund_now',
                            }))
                          }
                          className="w-full text-xs [&>select]:min-h-11"
                        >
                          <NativeSelectOption value="keep_open">{t('deltaKeepOpenOption')}</NativeSelectOption>
                          {canOfferRefundNow && (
                            <NativeSelectOption value="refund_now">{t('deltaRefundNowOption')}</NativeSelectOption>
                          )}
                        </NativeSelect>
                      </div>

                      {advance.currency !== effectiveBookCurrency && (
                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-fin-settle-rate`} className="text-xs">
                            {t('exchangeRateLabel', {
                              currency: advance.currency,
                              bookCurrency: effectiveBookCurrency,
                            })}
                          </Label>
                          <Input
                            id={`${idPrefix}-fin-settle-rate`}
                            type="text"
                            inputMode="decimal"
                            value={proposeSettlementDraft.exchangeRate}
                            placeholder={t('exchangeRatePlaceholder')}
                            onChange={(e) =>
                              setProposeSettlementDraft((prev) => ({ ...prev, exchangeRate: e.target.value }))
                            }
                            className="min-h-11 text-xs tabular-nums"
                          />
                        </div>
                      )}
                    </div>

                    {proposeSettlementDraft.deltaMode === 'keep_open' && (
                      <p className="text-xs text-muted-foreground">{t('keepOpenReturnHint')}</p>
                    )}

                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={proposeSettlementDraft.acknowledgeNonCashVatRisk}
                        onCheckedChange={(checked) =>
                          setProposeSettlementDraft((prev) => ({
                            ...prev,
                            acknowledgeNonCashVatRisk: checked === true,
                          }))
                        }
                      />
                      <span>{t('acknowledgeNonCashVatLabel')}</span>
                    </label>

                    {proposeSettlementError && <ErrorText>{proposeSettlementError}</ErrorText>}
                    {proposeFinanceSettlement.error && (
                      <ErrorText>{errorMessage(proposeFinanceSettlement.error)}</ErrorText>
                    )}

                    <div className="flex flex-wrap justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => setProposeSettlementTarget(null)}
                      >
                        {t('cancelBtn')}
                      </Button>
                      <Button
                        type="submit"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        loading={proposeFinanceSettlement.isPending}
                        data-testid="cash-advance-propose-settlement-submit-btn"
                      >
                        {proposeFinanceSettlement.isPending ? t('submittingBtn') : t('sendProposalBtn')}
                      </Button>
                    </div>
                  </form>
                )}

                {isHistoryOpen && (
                  <AdvanceSettlementHistory
                    projectId={projectId}
                    advanceId={advance.id}
                    currency={advance.currency}
                    locale={locale}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}

      {loadMoreError !== null && (
        <ErrorText>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span>{errorMessage(loadMoreError)}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => void handleLoadMore()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      )}

      {hasMore && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 w-full text-xs"
          loading={loadingMore}
          onClick={() => void handleLoadMore()}
          data-testid="cash-advances-load-more"
        >
          {loadingMore ? t('loadingMore') : t('loadMoreBtn')}
        </Button>
      )}

      {effectiveCanManage && cancellingAdvance !== null && (
        <ConfirmDialog
          open={cancellingAdvance !== null}
          onOpenChange={(next) => {
            if (!next) setCancellingAdvance(null);
          }}
          title={t('cancelConfirmTitle')}
          description={t('cancelConfirmDesc')}
          confirm={t('cancelAdvanceBtn')}
          destructive
          disabled={cancelAdvance.isPending}
          onConfirm={() => {
            if (!effectiveCanManage || !cancellingAdvance) return;
            const targetId = cancellingAdvance.id;
            setRowActionError(null);
            const originEpoch = getCacheEpoch(queryClient);
            const originLiveOrg = captureCurrentOrg();
            cancelAdvance.mutate(
              {
                projectId,
                advanceId: targetId,
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
                  if (mountedRef.current) {
                    setCancellingAdvance(null);
                    resetPagination();
                  }
                  invalidateCashAdvanceQueries();
                },
                onError: (err) => {
                  if (mountedRef.current) {
                    setCancellingAdvance(null);
                    setRowActionError({ advanceId: targetId, error: err });
                  }
                },
              },
            );
          }}
        />
      )}
    </Card>
  );
}
