// SPDX-License-Identifier: AGPL-3.0-only
// Non-labor project expense ledger card with CRUD modal/inline form, category filter, and live margin invalidation (Wave 25 Slice 1, #9539, Refs #9538).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_EXPENSE_CATEGORIES,
  PROJECT_EXPENSE_LIST_LIMIT,
  PROJECT_EXPENSE_NOTE_MAX,
  PROJECT_EXPENSE_TITLE_MAX,
  PROJECT_EXPENSE_VENDOR_MAX,
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectExpense,
  type ProjectExpenseCategory,
  type ProjectExpenseListResult,
  type ProjectMarginSummary,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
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
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ProjectExpenseDraft {
  category: ProjectExpenseCategory;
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

function invalidateExpenseRelatedQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

interface ExpensesFormProps {
  projectId: string;
  projectCurrency: ProjectBudgetCurrency;
  editingExpense: ProjectExpense | null;
  sessionId: number;
  canManage: boolean;
  onSaved: () => void;
  onClose: (sessionId?: number) => void;
}

function ProjectExpenseForm({
  projectId,
  projectCurrency,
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
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  marginSummary,
}: {
  slug?: string | undefined;
  projectId: string;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  marginSummary?: ProjectMarginSummary | undefined;
}) {
  const t = useTranslations('projects.expenses');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';
  const activeSlugRef = useRef(resolvedSlug);
  activeSlugRef.current = resolvedSlug;

  const [categoryFilter, setCategoryFilter] = useState<'' | ProjectExpenseCategory>('');
  const [formSession, setFormSession] = useState<{ open: boolean; editing: ProjectExpense | null; sessionId: number }>({
    open: false,
    editing: null,
    sessionId: 0,
  });
  const [deletingExpense, setDeletingExpense] = useState<ProjectExpense | null>(null);
  const [extraExpenses, setExtraExpenses] = useState<ProjectExpense[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<unknown>(null);
  const paginationEpochRef = useRef(0);
  const mountedRef = useRef(true);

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
    setExtraExpenses([]);
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [projectId]);

  useEffect(() => {
    if (!canManage) {
      setFormSession((curr) => ({ open: false, editing: null, sessionId: curr.sessionId + 1 }));
      setDeletingExpense(null);
    }
  }, [canManage]);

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

  const deleteExpense = useMutation(orpc.projects.expenses.delete.mutationOptions());

  // Internal cost & expense ledger is visible only to managers / project owners.
  if (!canView) {
    return null;
  }

  const data = listQuery.data;
  const effectiveCurrency = data?.projectCurrency ?? marginSummary?.currency ?? projectCurrency;
  const effectiveMargin = data?.marginSummary ?? marginSummary;
  const pageOneExpenses = data?.expenses ?? [];
  const seenIds = new Set(pageOneExpenses.map((e) => e.id));
  const combinedExpenses = [...pageOneExpenses, ...extraExpenses.filter((e) => !seenIds.has(e.id))];
  const totalCount = data?.totalCount ?? 0;
  const hasMore = combinedExpenses.length < totalCount;

  const resetPagination = () => {
    paginationEpochRef.current += 1;
    setExtraExpenses([]);
    setLoadingMore(false);
    setLoadMoreError(null);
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
          {canManage && (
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

      {canManage && formSession.open && (
        <ProjectExpenseForm
          projectId={projectId}
          projectCurrency={effectiveCurrency}
          editingExpense={formSession.editing}
          sessionId={formSession.sessionId}
          canManage={canManage}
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

      {deleteExpense.error && <ErrorText>{errorMessage(deleteExpense.error)}</ErrorText>}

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
            const isBilled = expense.billedAt !== null;
            return (
              <li
                key={expense.id}
                className="flex flex-col gap-2 rounded-lg border border-border/70 bg-muted/15 p-3 sm:flex-row sm:items-start sm:justify-between"
                data-testid={`project-expense-row-${expense.id}`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge variant="outline" className="h-5 px-1.5 text-xs">
                      {t(`categories.${expense.category}`)}
                    </Badge>
                    <Badge variant={expense.billable ? 'success' : 'outline'} className="h-5 px-1.5 text-xs">
                      {expense.billable ? t('billableBadge') : t('internalBadge')}
                    </Badge>
                    {isBilled && (
                      <Badge variant="brand" className="h-5 px-1.5 text-xs">
                        {expense.invoiceRef ? t('billedBadge', { ref: expense.invoiceRef }) : t('billedFallbackBadge')}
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
                </div>

                {canManage && expense.canManage && !isBilled && (
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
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

      {canManage && deletingExpense !== null && (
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
            if (!canManage || !deletingExpense) return;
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
    </Card>
  );
}
