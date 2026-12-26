// SPDX-License-Identifier: AGPL-3.0-only
// Non-labor project expense ledger card with CRUD modal/inline form, category filter, live margin invalidation (Wave 25 Slice 1, #9539),
// and Finance voucher proposal + pass-through invoice handoff + live Finance status badges (Wave 32C Slice 2, #10298).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_EXPENSE_CATEGORIES,
  PROJECT_EXPENSE_LIST_LIMIT,
  PROJECT_EXPENSE_LIVE_STATUS_MAX,
  PROJECT_EXPENSE_NOTE_MAX,
  PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX,
  PROJECT_EXPENSE_TITLE_MAX,
  PROJECT_EXPENSE_VENDOR_MAX,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectExpense,
  type ProjectExpenseCategory,
  type ProjectExpenseListResult,
  type ProjectExpenseLiveFinanceStatusItem,
  type ProjectExpenseLiveFinanceStatusResult,
  type ProjectMarginSummary,
  type ProjectStatus,
} from '@ludy/kernel-contract';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { captureCurrentOrg, isSameOrgContext as isSameProjectOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import {
  createTimeEntryIdempotencyTracker,
  formatDecimalMoney,
  isValidExpenseAmountInput,
} from '../../lib/projects-time.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { useFinanceAppEnabled } from '../project-acceptance-sign-handoff.tsx';
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';
import { ProjectExpensePassthroughDialog } from './project-expense-passthrough-dialog.tsx';
import { ProjectExpenseVoucherDialog } from './project-expense-voucher-dialog.tsx';

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ProjectExpensesCardProject {
  id: string;
  name: string;
  status: ProjectStatus;
  clientPartyId?: string | null | undefined;
}

export interface ProjectExpenseDraft {
  category: ProjectExpenseCategory;
  budgetLineId: string;
  title: string;
  vendorName: string;
  incurredOn: string;
  amount: string;
  billable: boolean;
  note: string;
}

export type ProjectExpenseValidationError = 'titleRequiredError' | 'dateRequiredError' | 'amountInvalidError';

export function initialExpenseDraft(editing: ProjectExpense | null): ProjectExpenseDraft {
  if (editing) {
    return {
      category: editing.category,
      budgetLineId: editing.budgetLineId ?? '',
      title: editing.title,
      vendorName: editing.vendorName ?? '',
      incurredOn: editing.incurredOn,
      amount: editing.amount,
      billable: editing.billable,
      note: editing.note ?? '',
    };
  }
  return {
    category: 'contractor',
    budgetLineId: '',
    title: '',
    vendorName: '',
    incurredOn: todayLocalIsoDate(),
    amount: '',
    billable: false,
    note: '',
  };
}

export function validateExpenseDraft(draft: ProjectExpenseDraft): ProjectExpenseValidationError | null {
  if (draft.title.trim().length === 0) return 'titleRequiredError';
  if (!isCalendarDate(draft.incurredOn.trim())) return 'dateRequiredError';
  if (!isValidExpenseAmountInput(draft.amount)) return 'amountInvalidError';
  return null;
}

export function isExpenseFinanceLocked(
  expense: Pick<
    ProjectExpense,
    'billedAt' | 'financeInvoiceDraftId' | 'voucherHandoffStatus' | 'financeVoucherProposalId'
  >,
): boolean {
  return (
    expense.billedAt !== null ||
    expense.financeInvoiceDraftId !== null ||
    expense.voucherHandoffStatus !== 'none' ||
    expense.financeVoucherProposalId !== null
  );
}

export function selectLinkedExpenseIdsForLiveStatus(
  expenses: readonly Pick<
    ProjectExpense,
    'id' | 'voucherHandoffStatus' | 'financeVoucherProposalId' | 'financeInvoiceDraftId'
  >[],
): string[] {
  const linked: string[] = [];
  for (const expense of expenses) {
    if (
      expense.voucherHandoffStatus !== 'none' ||
      expense.financeVoucherProposalId !== null ||
      expense.financeInvoiceDraftId !== null
    ) {
      linked.push(expense.id);
      if (linked.length >= PROJECT_EXPENSE_LIVE_STATUS_MAX) break;
    }
  }
  return linked;
}

export function canUnmarkExpenseBilled(
  expense: Pick<ProjectExpense, 'billedAt' | 'financeInvoiceDraftId'>,
  liveItem: Pick<ProjectExpenseLiveFinanceStatusItem, 'financeDraftState'> | null | undefined,
): boolean {
  if (expense.billedAt === null) return false;
  return expense.financeInvoiceDraftId === null || liveItem?.financeDraftState === 'deleted';
}

function invalidateExpenseRelatedQueries(includeInbox = false) {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
  if (includeInbox) {
    void queryClient.invalidateQueries({ queryKey: orpc.inbox.key() });
  }
}

const DRAFT_STATE_BADGE_VARIANT: Record<string, 'secondary' | 'success' | 'destructive' | 'outline' | 'brand'> = {
  draft: 'secondary',
  issued: 'success',
  cancelled: 'destructive',
  deleted: 'destructive',
  replaced: 'outline',
  adjusted: 'outline',
  unverified: 'outline',
};

interface ExpensesFormProps {
  projectId: string;
  projectCurrency: ProjectBudgetCurrency;
  budgetLines: readonly ProjectBudgetLine[];
  editingExpense: ProjectExpense | null;
  sessionId: number;
  canManage: boolean;
  onSaved: () => void;
  onClose: (sessionId?: number) => void;
}

function ProjectExpenseForm({
  projectId,
  projectCurrency,
  budgetLines,
  editingExpense,
  sessionId,
  canManage,
  onSaved,
  onClose,
}: ExpensesFormProps) {
  const t = useTranslations('projects.expenses');
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<ProjectExpenseDraft>(() => initialExpenseDraft(editingExpense));
  const [validationError, setValidationError] = useState<{ key: ProjectExpenseValidationError; seq: number } | null>(
    null,
  );
  const validationSeqRef = useRef(0);
  const idempotencyTrackerRef = useRef(createTimeEntryIdempotencyTracker());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    idempotencyTrackerRef.current.rotate();
    setDraft(initialExpenseDraft(editingExpense));
    setValidationError(null);
  }, [projectId, editingExpense]);

  useEffect(() => {
    if (validationError) {
      focusFirstInvalid(formRef.current);
    }
  }, [validationError]);

  const createExpense = useMutation(orpc.projects.expenses.create.mutationOptions());
  const updateExpense = useMutation(orpc.projects.expenses.update.mutationOptions());

  const updateDraft = (updater: (prev: ProjectExpenseDraft) => ProjectExpenseDraft) => {
    idempotencyTrackerRef.current.rotate();
    setValidationError(null);
    setDraft(updater);
  };

  const mutationError = createExpense.error ?? updateExpense.error;
  const submitting = createExpense.isPending || updateExpense.isPending;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canManage || submitting || hasInvalidDate(event.currentTarget)) return;
    const err = validateExpenseDraft(draft);
    if (err) {
      setValidationError({ key: err, seq: ++validationSeqRef.current });
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    const submitSessionId = sessionId;
    const trimmedTitle = draft.title.trim();
    const trimmedVendor = draft.vendorName.trim();
    const trimmedAmount = draft.amount.trim();
    const trimmedNote = draft.note.trim();

    const onSuccess = () => {
      if (getCacheEpoch(queryClient) !== originEpoch || !isSameProjectOrgContext(originLiveOrg)) return;
      idempotencyTrackerRef.current.rotate();
      invalidateExpenseRelatedQueries();
      onSaved();
      if (mountedRef.current) onClose(submitSessionId);
    };

    if (editingExpense) {
      updateExpense.mutate(
        {
          projectId,
          expenseId: editingExpense.id,
          category: draft.category,
          budgetLineId: draft.budgetLineId.trim() === '' ? null : draft.budgetLineId.trim(),
          title: trimmedTitle,
          vendorName: trimmedVendor === '' ? null : trimmedVendor,
          incurredOn: draft.incurredOn.trim(),
          amount: trimmedAmount,
          currency: projectCurrency,
          billable: draft.billable,
          note: trimmedNote === '' ? null : trimmedNote,
          idempotencyKey: idempotencyTrackerRef.current.current(),
        },
        { onSuccess },
      );
      return;
    }

    createExpense.mutate(
      {
        projectId,
        category: draft.category,
        ...(draft.budgetLineId.trim() !== '' ? { budgetLineId: draft.budgetLineId.trim() } : {}),
        title: trimmedTitle,
        vendorName: trimmedVendor === '' ? null : trimmedVendor,
        incurredOn: draft.incurredOn.trim(),
        amount: trimmedAmount,
        currency: projectCurrency,
        billable: draft.billable,
        note: trimmedNote === '' ? null : trimmedNote,
        idempotencyKey: idempotencyTrackerRef.current.current(),
      },
      { onSuccess },
    );
  };

  const errId = `${idPrefix}-validation-error`;
  const errKey = validationError?.key ?? null;
  const selectableBudgetLines = useMemo(
    () =>
      budgetLines.filter(
        (line) => line.status !== 'archived' || line.id === draft.budgetLineId,
      ),
    [budgetLines, draft.budgetLineId],
  );

  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={handleSubmit}
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="project-expense-form"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-category`} className="text-xs">
            {t('categoryLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-category`}
            value={draft.category}
            onChange={(e) => updateDraft((prev) => ({ ...prev, category: e.target.value as ProjectExpenseCategory }))}
            className="w-full text-xs [&>select]:min-h-11"
            data-testid="project-expense-category-select"
          >
            {PROJECT_EXPENSE_CATEGORIES.map((cat) => (
              <NativeSelectOption key={cat} value={cat}>
                {t(`categories.${cat}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-date`} className="text-xs">
            {t('dateLabel')}
          </Label>
          <DateInput
            id={`${idPrefix}-date`}
            value={draft.incurredOn}
            inputClassName="min-h-11"
            aria-invalid={errKey === 'dateRequiredError' || undefined}
            aria-describedby={errKey === 'dateRequiredError' ? errId : undefined}
            onChange={(nextDate) => updateDraft((prev) => ({ ...prev, incurredOn: nextDate }))}
            data-testid="project-expense-date-input"
          />
        </div>

        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-title`} className="text-xs">
            {t('titleLabel')}
          </Label>
          <Input
            id={`${idPrefix}-title`}
            type="text"
            maxLength={PROJECT_EXPENSE_TITLE_MAX}
            value={draft.title}
            placeholder={t('titlePlaceholder')}
            aria-invalid={errKey === 'titleRequiredError' || undefined}
            aria-describedby={errKey === 'titleRequiredError' ? errId : undefined}
            onChange={(e) => updateDraft((prev) => ({ ...prev, title: e.target.value }))}
            className="min-h-11 text-xs"
            data-testid="project-expense-title-input"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-amount`} className="text-xs">
            {t('amountLabel', { currency: projectCurrency })}
          </Label>
          <Input
            id={`${idPrefix}-amount`}
            type="text"
            inputMode="decimal"
            value={draft.amount}
            placeholder={t('amountPlaceholder')}
            aria-invalid={errKey === 'amountInvalidError' || undefined}
            aria-describedby={errKey === 'amountInvalidError' ? errId : undefined}
            onChange={(e) => updateDraft((prev) => ({ ...prev, amount: e.target.value }))}
            className="min-h-11 text-xs tabular-nums"
            data-testid="project-expense-amount-input"
          />
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-vendor`} className="text-xs">
            {t('vendorLabel')}
          </Label>
          <Input
            id={`${idPrefix}-vendor`}
            type="text"
            maxLength={PROJECT_EXPENSE_VENDOR_MAX}
            value={draft.vendorName}
            placeholder={t('vendorPlaceholder')}
            onChange={(e) => updateDraft((prev) => ({ ...prev, vendorName: e.target.value }))}
            className="min-h-11 text-xs"
            data-testid="project-expense-vendor-input"
          />
        </div>

        {(selectableBudgetLines.length > 0 || draft.budgetLineId !== '') && (
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={`${idPrefix}-budget-line`} className="text-xs">
              {t('budgetLineLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-budget-line`}
              value={draft.budgetLineId}
              onChange={(e) => updateDraft((prev) => ({ ...prev, budgetLineId: e.target.value }))}
              className="w-full text-xs [&>select]:min-h-11"
              data-testid="project-expense-budget-line-select"
            >
              <NativeSelectOption value="">{t('budgetLineNoneOption')}</NativeSelectOption>
              {selectableBudgetLines.map((line) => (
                <NativeSelectOption key={line.id} value={line.id}>
                  {line.code} - {line.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
        <Checkbox
          checked={draft.billable}
          onCheckedChange={(c) => updateDraft((prev) => ({ ...prev, billable: c === true }))}
          data-testid="project-expense-billable-checkbox"
        />
        <span>{t('billableLabel')}</span>
      </label>

      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-note`} className="text-xs">
          {t('noteLabel')}
        </Label>
        <Textarea
          id={`${idPrefix}-note`}
          rows={2}
          maxLength={PROJECT_EXPENSE_NOTE_MAX}
          value={draft.note}
          placeholder={t('notePlaceholder')}
          onChange={(e) => updateDraft((prev) => ({ ...prev, note: e.target.value }))}
          className="text-xs"
          data-testid="project-expense-note-input"
        />
      </div>

      {errKey && <ErrorText id={errId}>{t(errKey)}</ErrorText>}
      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="outline" className="min-h-11" onClick={() => onClose()} disabled={submitting}>
          {t('cancelBtn')}
        </Button>
        <Button
          type="submit"
          className="min-h-11"
          disabled={!canManage || submitting}
          loading={submitting}
          data-testid="project-expense-save-btn"
        >
          {submitting ? t('savingBtn') : t('saveBtn')}
        </Button>
      </div>
    </form>
  );
}

export function ProjectExpensesCard({
  slug,
  projectId,
  project,
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  marginSummary,
  financeEnabled,
  initialLiveFinanceStatus,
  workOrderLinkedExpenseIds,
  advanceLinkedExpenseIds,
  budgetLines,
}: {
  slug?: string | undefined;
  projectId: string;
  project?: ProjectExpensesCardProject | undefined;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  marginSummary?: ProjectMarginSummary | undefined;
  financeEnabled?: boolean | undefined;
  initialLiveFinanceStatus?: ProjectExpenseLiveFinanceStatusResult | undefined;
  workOrderLinkedExpenseIds?: ReadonlySet<string> | undefined;
  advanceLinkedExpenseIds?: ReadonlySet<string> | undefined;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
}) {
  const t = useTranslations('projects.expenses');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';
  const activeSlugRef = useRef(resolvedSlug);
  activeSlugRef.current = resolvedSlug;

  const isArchived = project?.status === 'archived';
  const effectiveCanManage = canManage && !isArchived;

  const [categoryFilter, setCategoryFilter] = useState<'' | ProjectExpenseCategory>('');
  const [formSession, setFormSession] = useState<{ open: boolean; editing: ProjectExpense | null; sessionId: number }>({
    open: false,
    editing: null,
    sessionId: 0,
  });
  const [deletingExpense, setDeletingExpense] = useState<ProjectExpense | null>(null);
  const [voucherExpense, setVoucherExpense] = useState<ProjectExpense | null>(null);
  const [passthroughOpen, setPassthroughOpen] = useState(false);
  const [selectedBillableIds, setSelectedBillableIds] = useState<string[]>([]);
  const [resettingExpense, setResettingExpense] = useState<ProjectExpense | null>(null);
  const [unmarkingExpense, setUnmarkingExpense] = useState<ProjectExpense | null>(null);
  const [extraExpenses, setExtraExpenses] = useState<ProjectExpense[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);
  const paginationEpochRef = useRef(0);
  const mountedRef = useRef(true);

  const detectedFinanceEnabled = useFinanceAppEnabled(canView && financeEnabled === undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    paginationEpochRef.current += 1;
    setFormSession((curr) => ({ open: false, editing: null, sessionId: curr.sessionId + 1 }));
    setDeletingExpense(null);
    setVoucherExpense(null);
    setPassthroughOpen(false);
    setSelectedBillableIds([]);
    setResettingExpense(null);
    setUnmarkingExpense(null);
    setExtraExpenses([]);
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [projectId]);

  useEffect(() => {
    if (!effectiveCanManage) {
      setFormSession((curr) => ({ open: false, editing: null, sessionId: curr.sessionId + 1 }));
      setDeletingExpense(null);
      setVoucherExpense(null);
      setPassthroughOpen(false);
      setSelectedBillableIds([]);
      setResettingExpense(null);
      setUnmarkingExpense(null);
    }
  }, [effectiveCanManage]);

  const listInput = {
    projectId,
    ...(categoryFilter !== '' ? { category: categoryFilter } : {}),
    limit: PROJECT_EXPENSE_LIST_LIMIT,
    offset: 0,
  };

  const listQueryOptions = orpc.projects.expenses.list.queryOptions({ input: listInput });
  const listQuery = useQuery<ProjectExpenseListResult>({
    queryKey: listQueryOptions.queryKey,
    queryFn: listQueryOptions.queryFn,
    enabled: canView && projectId !== '',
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

  const data = listQuery.data;
  const effectiveCurrency = data?.projectCurrency ?? marginSummary?.currency ?? projectCurrency;
  const effectiveMargin = data?.marginSummary ?? marginSummary;
  const combinedExpenses = useMemo(() => {
    const pageOne = data?.expenses ?? [];
    const seen = new Set(pageOne.map((e) => e.id));
    return [...pageOne, ...extraExpenses.filter((e) => !seen.has(e.id))];
  }, [data?.expenses, extraExpenses]);
  const totalCount = data?.totalCount ?? 0;
  const hasMore = combinedExpenses.length < totalCount;

  const linkedExpenseIds = useMemo(
    () => selectLinkedExpenseIdsForLiveStatus(combinedExpenses),
    [combinedExpenses],
  );

  const liveQueryEnabled =
    canView && projectId !== '' && linkedExpenseIds.length > 0 && initialLiveFinanceStatus === undefined;

  const liveFinanceQuery = useQuery<ProjectExpenseLiveFinanceStatusResult>({
    ...(liveQueryEnabled
      ? orpc.projects.expenses.liveFinanceStatus.queryOptions({
          input: { projectId, expenseIds: linkedExpenseIds },
        })
      : {
          queryKey: ['projects', 'expenses', 'liveFinanceStatus', 'disabled', projectId] as const,
          queryFn: async () => ({ projectId, financeEnabled: false, items: [] }),
        }),
    enabled: liveQueryEnabled,
    retry: false,
  });

  const liveData = initialLiveFinanceStatus ?? (liveQueryEnabled ? liveFinanceQuery.data : undefined);
  const effectiveFinanceEnabled = financeEnabled ?? liveData?.financeEnabled ?? detectedFinanceEnabled;

  const liveByExpenseId = useMemo(() => {
    const map = new Map<string, ProjectExpenseLiveFinanceStatusItem>();
    for (const item of liveData?.items ?? []) {
      map.set(item.expenseId, item);
    }
    return map;
  }, [liveData]);

  const unbilledBillableIds = useMemo(() => {
    const ids = new Set<string>();
    for (const expense of combinedExpenses) {
      if (expense.billable && expense.billedAt === null && expense.financeInvoiceDraftId === null) {
        ids.add(expense.id);
      }
    }
    return ids;
  }, [combinedExpenses]);

  const activeSelectedBillableIds = useMemo(
    () => selectedBillableIds.filter((id) => unbilledBillableIds.has(id)).slice(0, PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX),
    [selectedBillableIds, unbilledBillableIds],
  );

  const deleteExpense = useMutation(orpc.projects.expenses.delete.mutationOptions());
  const resetProposal = useMutation(orpc.projects.expenses.resetRejectedProposal.mutationOptions());
  const unmarkBilled = useMutation(orpc.projects.expenses.unmarkBilled.mutationOptions());

  // Internal cost & expense ledger is visible only to managers / project owners.
  if (!canView) {
    return null;
  }

  const resetPagination = () => {
    paginationEpochRef.current += 1;
    setExtraExpenses([]);
    setLoadingMore(false);
    setLoadMoreError(null);
  };

  const toggleBillableSelection = (expenseId: string, checked: boolean) => {
    setSelectedBillableIds((prev) => {
      if (checked) {
        if (prev.includes(expenseId) || prev.length >= PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX) return prev;
        return [...prev, expenseId];
      }
      return prev.filter((id) => id !== expenseId);
    });
  };

  const handleLoadMore = async () => {
    if (!data || loadingMore) return;
    const captureEpoch = paginationEpochRef.current;
    const originOrg = resolvedSlug;
    const originLiveOrg = captureCurrentOrg();
    const originCacheEpoch = getCacheEpoch(queryClient);
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const next = await queryClient.fetchQuery(
        orpc.projects.expenses.list.queryOptions({
          input: { ...listInput, offset: combinedExpenses.length },
        }),
      );
      if (
        !mountedRef.current ||
        paginationEpochRef.current !== captureEpoch ||
        getCacheEpoch(queryClient) !== originCacheEpoch ||
        !isSameProjectOrgContext(originLiveOrg) ||
        (originOrg !== '' && !isSameOrgContext(originOrg, activeSlugRef))
      ) {
        return;
      }
      setExtraExpenses((prev) => {
        const existing = new Set(prev.map((item) => item.id));
        return [...prev, ...next.expenses.filter((item) => !existing.has(item.id))];
      });
    } catch (err) {
      if (mountedRef.current && paginationEpochRef.current === captureEpoch) {
        setLoadMoreError(err);
      }
    } finally {
      if (mountedRef.current && paginationEpochRef.current === captureEpoch) {
        setLoadingMore(false);
      }
    }
  };

  const actionError = deleteExpense.error ?? resetProposal.error ?? unmarkBilled.error;

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-expenses-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
          <p className="text-xs text-muted-foreground tabular-nums">
            {effectiveMargin && effectiveMargin.expenseCount > 0
              ? t('countSubtitle', {
                  count: effectiveMargin.expenseCount,
                  amount: formatDecimalMoney(effectiveMargin.expenseTotalAmount, locale),
                  currency: effectiveCurrency,
                })
              : t('sectionHint')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(combinedExpenses.length > 0 || categoryFilter !== '') && (
            <NativeSelect
              id={`${idPrefix}-cat-filter`}
              aria-label={t('filterCategoryLabel')}
              value={categoryFilter}
              onChange={(e) => {
                resetPagination();
                setSelectedBillableIds([]);
                setCategoryFilter(e.target.value as '' | ProjectExpenseCategory);
              }}
              className="w-44 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
              data-testid="project-expenses-category-filter"
            >
              <NativeSelectOption value="">{t('filterAllCategories')}</NativeSelectOption>
              {PROJECT_EXPENSE_CATEGORIES.map((cat) => (
                <NativeSelectOption key={cat} value={cat}>
                  {t(`categories.${cat}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          )}
          {effectiveCanManage && unbilledBillableIds.size > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 gap-1.5 text-xs md:min-h-8"
              onClick={() => setPassthroughOpen(true)}
              data-testid="project-expense-passthrough-btn"
            >
              <span>
                {activeSelectedBillableIds.length > 0
                  ? t('passthroughSelectedBtn', { count: String(activeSelectedBillableIds.length) })
                  : t('passthroughBtn')}
              </span>
            </Button>
          )}
          {effectiveCanManage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 gap-1.5 text-xs md:min-h-8"
              onClick={() =>
                setFormSession((curr) =>
                  curr.open && curr.editing === null
                    ? { open: false, editing: null, sessionId: curr.sessionId + 1 }
                    : { open: true, editing: null, sessionId: curr.sessionId + 1 },
                )
              }
              data-testid="project-expense-add-btn"
            >
              <ProjectIcon name="plus" className="size-3.5" />
              <span>{formSession.open && formSession.editing === null ? t('cancelBtn') : t('addBtn')}</span>
            </Button>
          )}
        </div>
      </div>

      {effectiveCanManage && !effectiveFinanceEnabled && combinedExpenses.length > 0 && (
        <Alert className="border-border bg-muted/30" data-testid="project-expenses-finance-off-hint">
          <AlertDescription className="text-xs text-muted-foreground">
            {t('financeOffHint')}
          </AlertDescription>
        </Alert>
      )}

      {effectiveCanManage && formSession.open && (
        <ProjectExpenseForm
          projectId={projectId}
          projectCurrency={effectiveCurrency}
          budgetLines={resolvedBudgetLines}
          editingExpense={formSession.editing}
          sessionId={formSession.sessionId}
          canManage={effectiveCanManage}
          onSaved={resetPagination}
          onClose={(closedSessionId) =>
            setFormSession((curr) =>
              closedSessionId === undefined || curr.sessionId === closedSessionId
                ? { open: false, editing: null, sessionId: curr.sessionId + 1 }
                : curr,
            )
          }
        />
      )}

      {actionError && <ErrorText>{errorMessage(actionError)}</ErrorText>}

      {listQuery.error ? (
        <ErrorText>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs" data-testid="project-expenses-error">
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
      ) : combinedExpenses.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="project-expenses-empty">
          {t('emptyHint')}
        </p>
      ) : (
        <ul className="space-y-2" data-testid="project-expenses-list">
          {combinedExpenses.map((expense) => {
            const liveItem = liveByExpenseId.get(expense.id) ?? null;
            const isWorkOrderLinked = workOrderLinkedExpenseIds?.has(expense.id) ?? false;
            const isAdvanceLinked = advanceLinkedExpenseIds?.has(expense.id) ?? false;
            const isFinanceLocked = isExpenseFinanceLocked(expense);
            const isLocked = isFinanceLocked || isWorkOrderLinked || isAdvanceLinked;
            const isBilled = expense.billedAt !== null;
            const canSelectForPassthrough =
              effectiveCanManage &&
              expense.canManage &&
              expense.billable &&
              expense.billedAt === null &&
              expense.financeInvoiceDraftId === null;
            const isSelected = activeSelectedBillableIds.includes(expense.id);

            const effectiveVoucherStatus =
              liveItem?.effectiveVoucherStatus ??
              (expense.voucherHandoffStatus === 'posted'
                ? 'posted'
                : expense.voucherHandoffStatus === 'proposed'
                  ? 'pending'
                  : 'none');
            const proposalId = liveItem?.financeVoucherProposalId ?? expense.financeVoucherProposalId;
            const showProposeVoucher =
              effectiveCanManage &&
              expense.canManage &&
              effectiveFinanceEnabled &&
              !isWorkOrderLinked &&
              !isAdvanceLinked &&
              expense.voucherHandoffStatus === 'none' &&
              expense.financeVoucherProposalId === null;
            const showResetProposal =
              effectiveCanManage &&
              expense.canManage &&
              !isWorkOrderLinked &&
              !isAdvanceLinked &&
              liveItem?.canResetProposal === true;
            const showUnmarkBilled =
              effectiveCanManage && expense.canManage && canUnmarkExpenseBilled(expense, liveItem);

            const draftState = liveItem?.financeDraftState ?? null;
            const draftBadgeVariant = (draftState && DRAFT_STATE_BADGE_VARIANT[draftState]) || 'brand';
            const draftLabelRef = liveItem?.financeDraftInvoiceNumber ?? expense.invoiceRef;
            const knownDraftState =
              draftState === 'draft' ||
              draftState === 'issued' ||
              draftState === 'cancelled' ||
              draftState === 'deleted' ||
              draftState === 'replaced' ||
              draftState === 'adjusted' ||
              draftState === 'unverified'
                ? draftState
                : null;

            return (
              <li
                key={expense.id}
                className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/15 p-3 sm:flex-row sm:items-start sm:justify-between"
                data-testid={`project-expense-row-${expense.id}`}
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  {canSelectForPassthrough && (
                    <label className="mt-0.5 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center md:min-h-6 md:min-w-6">
                      <Checkbox
                        checked={isSelected}
                        aria-label={t('selectForPassthroughAria', { title: expense.title })}
                        onCheckedChange={(checked) => toggleBillableSelection(expense.id, checked === true)}
                        data-testid={`select-expense-passthrough-${expense.id}`}
                      />
                    </label>
                  )}

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="outline" className="h-5 px-1.5 text-xs">
                        {t(`categories.${expense.category}`)}
                      </Badge>
                      <Badge variant={expense.billable ? 'success' : 'outline'} className="h-5 px-1.5 text-xs">
                        {expense.billable ? t('billableBadge') : t('internalBadge')}
                      </Badge>
                      {expense.budgetLineId !== null && (
                        <Badge
                          variant="secondary"
                          className="h-5 px-1.5 font-mono text-xs"
                          aria-label={
                            budgetLineById.has(expense.budgetLineId)
                              ? `${budgetLineById.get(expense.budgetLineId)!.code} - ${budgetLineById.get(expense.budgetLineId)!.name}`
                              : undefined
                          }
                          data-testid={`expense-budget-line-badge-${expense.id}`}
                        >
                          {budgetLineById.get(expense.budgetLineId)?.code ?? t('budgetLineLinkedFallback')}
                        </Badge>
                      )}

                      {effectiveVoucherStatus !== 'none' && (
                        <Badge
                          variant={
                            effectiveVoucherStatus === 'posted'
                              ? liveItem?.voucherVoided
                                ? 'outline'
                                : 'success'
                              : effectiveVoucherStatus === 'pending' ||
                                  effectiveVoucherStatus === 'approved' ||
                                  effectiveVoucherStatus === 'expired'
                                ? 'warning'
                                : effectiveVoucherStatus === 'rejected' || effectiveVoucherStatus === 'failed'
                                  ? 'destructive'
                                  : 'outline'
                          }
                          className="h-5 px-1.5 text-xs"
                          data-testid={`expense-voucher-badge-${expense.id}`}
                        >
                          {effectiveVoucherStatus === 'posted' && liveItem?.voucherVoided
                            ? t('voucherStatuses.voided')
                            : effectiveVoucherStatus === 'posted' && liveItem?.voucherCode
                              ? t('voucherPostedCodeBadge', { code: liveItem.voucherCode })
                              : t(`voucherStatuses.${effectiveVoucherStatus}`)}
                        </Badge>
                      )}

                      {expense.financeInvoiceDraftId !== null ? (
                        <Badge
                          variant={draftBadgeVariant}
                          className="h-5 px-1.5 text-xs"
                          data-testid={`expense-invoice-badge-${expense.id}`}
                        >
                          {knownDraftState
                            ? draftLabelRef
                              ? t('invoiceDraftStateRefBadge', {
                                  state: t(`invoiceDraftStates.${knownDraftState}`),
                                  ref: draftLabelRef,
                                })
                              : t(`invoiceDraftStates.${knownDraftState}`)
                            : draftLabelRef
                              ? t('billedBadge', { ref: draftLabelRef })
                              : t('billedFallbackBadge')}
                        </Badge>
                      ) : (
                        isBilled && (
                          <Badge
                            variant="brand"
                            className="h-5 px-1.5 text-xs"
                            data-testid={`expense-invoice-badge-${expense.id}`}
                          >
                            {expense.invoiceRef ? t('billedBadge', { ref: expense.invoiceRef }) : t('billedFallbackBadge')}
                          </Badge>
                        )
                      )}

                      {isWorkOrderLinked && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Badge
                                variant="outline"
                                className="h-5 px-1.5 text-xs text-muted-foreground"
                                data-testid={`expense-work-order-locked-badge-${expense.id}`}
                              />
                            }
                          >
                            {t('workOrderLockedBadge')}
                          </TooltipTrigger>
                          <TooltipContent>{t('workOrderLockedTooltip')}</TooltipContent>
                        </Tooltip>
                      )}

                      {isAdvanceLinked && (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Badge
                                variant="outline"
                                className="h-5 px-1.5 text-xs text-muted-foreground"
                                data-testid={`expense-advance-locked-badge-${expense.id}`}
                              />
                            }
                          >
                            {t('advanceSettlementLockedBadge')}
                          </TooltipTrigger>
                          <TooltipContent>{t('advanceSettlementLockedTooltip')}</TooltipContent>
                        </Tooltip>
                      )}

                      {isFinanceLocked && (
                        <Badge
                          variant="outline"
                          className="h-5 px-1.5 text-xs text-muted-foreground"
                          data-testid={`expense-locked-badge-${expense.id}`}
                        >
                          {t('financeLockedBadge')}
                        </Badge>
                      )}

                      <span className="font-semibold text-foreground tabular-nums">
                        {formatDecimalMoney(expense.amount, locale)} {expense.currency}
                      </span>
                    </div>

                    <p className="text-xs font-medium text-foreground">{expense.title}</p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                      <span className="tabular-nums">{f.date(`${expense.incurredOn}T00:00:00Z`)}</span>
                      {expense.vendorName && (
                        <>
                          <span>·</span>
                          <span>{expense.vendorName}</span>
                        </>
                      )}
                    </div>

                    {expense.note && <p className="text-xs text-muted-foreground">{expense.note}</p>}

                    {(effectiveVoucherStatus === 'rejected' || effectiveVoucherStatus === 'failed') &&
                      liveItem?.proposalDecisionNote && (
                        <p className="text-xs text-destructive" data-testid={`expense-decision-note-${expense.id}`}>
                          {t('voucherDecisionNote', { note: liveItem.proposalDecisionNote })}
                        </p>
                      )}

                    {resolvedSlug !== '' && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {(effectiveVoucherStatus === 'pending' || effectiveVoucherStatus === 'approved') &&
                          proposalId && (
                            <Link
                              to="/$slug/inbox/$id"
                              params={{ slug: resolvedSlug, id: proposalId }}
                              className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                              data-testid={`expense-inbox-link-${expense.id}`}
                            >
                              {t('openInboxProposalLink')}
                            </Link>
                          )}

                        {effectiveVoucherStatus === 'expired' && proposalId && (
                          <Link
                            to="/$slug/inbox/$id"
                            params={{ slug: resolvedSlug, id: proposalId }}
                            className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                            data-testid={`expense-expired-inbox-link-${expense.id}`}
                          >
                            {t('resubmitInInboxLink')}
                          </Link>
                        )}

                        {effectiveVoucherStatus === 'posted' &&
                          !liveItem?.voucherVoided &&
                          liveItem?.journalEntryId && (
                            <Link
                              to="/$slug/journal"
                              params={{ slug: resolvedSlug }}
                              hash={`entry-${liveItem.journalEntryId}`}
                              className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                              data-testid={`expense-journal-link-${expense.id}`}
                            >
                              {t('openJournalEntryLink')}
                            </Link>
                          )}

                        {expense.financeInvoiceDraftId !== null &&
                          effectiveFinanceEnabled &&
                          draftState !== 'deleted' && (
                            <Link
                              to="/$slug/sales-invoices"
                              params={{ slug: resolvedSlug }}
                              className="inline-flex min-h-11 items-center text-primary underline-offset-4 hover:underline md:min-h-0"
                              data-testid={`expense-invoice-link-${expense.id}`}
                            >
                              {t('openSalesInvoicesLink')}
                            </Link>
                          )}
                      </div>
                    )}
                  </div>
                </div>

                {effectiveCanManage && expense.canManage && (
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {showProposeVoucher && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-3 text-xs md:min-h-8"
                        onClick={() => setVoucherExpense(expense)}
                        data-testid={`propose-expense-voucher-${expense.id}`}
                      >
                        {t('proposeVoucherBtn')}
                      </Button>
                    )}

                    {showResetProposal && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-3 text-xs md:min-h-8"
                        onClick={() => setResettingExpense(expense)}
                        data-testid={`reset-expense-proposal-${expense.id}`}
                      >
                        {t('resetProposalBtn')}
                      </Button>
                    )}

                    {showUnmarkBilled && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-3 text-xs md:min-h-8"
                        onClick={() => setUnmarkingExpense(expense)}
                        data-testid={`unmark-expense-billed-${expense.id}`}
                      >
                        {t('unmarkBilledBtn')}
                      </Button>
                    )}

                    {!isLocked && (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 px-3 text-xs md:min-h-8"
                          onClick={() =>
                            setFormSession((curr) => ({ open: true, editing: expense, sessionId: curr.sessionId + 1 }))
                          }
                          data-testid={`edit-project-expense-${expense.id}`}
                        >
                          {t('editBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 px-3 text-xs text-destructive hover:text-destructive md:min-h-8"
                          onClick={() => setDeletingExpense(expense)}
                          data-testid={`delete-project-expense-${expense.id}`}
                        >
                          {t('deleteBtn')}
                        </Button>
                      </>
                    )}
                  </div>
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
          data-testid="project-expenses-load-more"
        >
          {loadingMore ? t('loadingMore') : t('loadMoreBtn')}
        </Button>
      )}

      <ProjectExpenseVoucherDialog
        open={voucherExpense !== null}
        onOpenChange={(next) => {
          if (!next) setVoucherExpense(null);
        }}
        slug={resolvedSlug !== '' ? resolvedSlug : undefined}
        projectId={projectId}
        projectName={project?.name}
        expense={voucherExpense}
        financeEnabled={effectiveFinanceEnabled}
        onProposed={resetPagination}
      />

      <ProjectExpensePassthroughDialog
        open={passthroughOpen}
        onOpenChange={setPassthroughOpen}
        slug={resolvedSlug !== '' ? resolvedSlug : undefined}
        projectId={projectId}
        projectClientPartyId={project?.clientPartyId}
        selectedExpenseIds={activeSelectedBillableIds}
        financeEnabled={effectiveFinanceEnabled}
        onCompleted={() => {
          setSelectedBillableIds([]);
          resetPagination();
        }}
      />

      {effectiveCanManage && deletingExpense !== null && (
        <ConfirmDialog
          open={deletingExpense !== null}
          onOpenChange={(next) => {
            if (!next) setDeletingExpense(null);
          }}
          title={t('deleteConfirmTitle')}
          description={t('deleteConfirmDesc')}
          confirm={t('deleteBtn')}
          destructive
          disabled={deleteExpense.isPending}
          onConfirm={() => {
            if (!effectiveCanManage || !deletingExpense) return;
            const originEpoch = getCacheEpoch(queryClient);
            const originLiveOrg = captureCurrentOrg();
            deleteExpense.mutate(
              {
                projectId,
                expenseId: deletingExpense.id,
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (getCacheEpoch(queryClient) !== originEpoch || !isSameProjectOrgContext(originLiveOrg)) return;
                  if (mountedRef.current) {
                    setDeletingExpense(null);
                    paginationEpochRef.current += 1;
                    setExtraExpenses([]);
                  }
                  invalidateExpenseRelatedQueries();
                },
              },
            );
          }}
        />
      )}

      {effectiveCanManage && resettingExpense !== null && (
        <ConfirmDialog
          open={resettingExpense !== null}
          onOpenChange={(next) => {
            if (!next) setResettingExpense(null);
          }}
          title={t('resetProposalConfirmTitle')}
          description={t('resetProposalConfirmDesc')}
          confirm={t('resetProposalBtn')}
          disabled={resetProposal.isPending}
          onConfirm={() => {
            if (!effectiveCanManage || !resettingExpense) return;
            const originEpoch = getCacheEpoch(queryClient);
            const originLiveOrg = captureCurrentOrg();
            resetProposal.mutate(
              {
                projectId,
                expenseId: resettingExpense.id,
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (getCacheEpoch(queryClient) !== originEpoch || !isSameProjectOrgContext(originLiveOrg)) return;
                  if (mountedRef.current) {
                    setResettingExpense(null);
                    paginationEpochRef.current += 1;
                    setExtraExpenses([]);
                  }
                  invalidateExpenseRelatedQueries(true);
                },
              },
            );
          }}
        />
      )}

      {effectiveCanManage && unmarkingExpense !== null && (
        <ConfirmDialog
          open={unmarkingExpense !== null}
          onOpenChange={(next) => {
            if (!next) setUnmarkingExpense(null);
          }}
          title={t('unmarkBilledConfirmTitle')}
          description={t('unmarkBilledConfirmDesc')}
          confirm={t('unmarkBilledBtn')}
          disabled={unmarkBilled.isPending}
          onConfirm={() => {
            if (!effectiveCanManage || !unmarkingExpense) return;
            const originEpoch = getCacheEpoch(queryClient);
            const originLiveOrg = captureCurrentOrg();
            unmarkBilled.mutate(
              {
                projectId,
                expenseIds: [unmarkingExpense.id],
                idempotencyKey: crypto.randomUUID(),
              },
              {
                onSuccess: () => {
                  if (getCacheEpoch(queryClient) !== originEpoch || !isSameProjectOrgContext(originLiveOrg)) return;
                  if (mountedRef.current) {
                    setUnmarkingExpense(null);
                    paginationEpochRef.current += 1;
                    setExtraExpenses([]);
                  }
                  invalidateExpenseRelatedQueries();
                },
              },
            );
          }}
        />
      )}
    </Card>
  );
}
