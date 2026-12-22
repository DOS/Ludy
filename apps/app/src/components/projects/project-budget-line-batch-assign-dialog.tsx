// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 2 (#11827): Bulk-assign untagged Expenses, Materials, Work Orders, and Cash Advances
// to a selected Project BOQ Budget Line via projects.budget_line.batch_assign.
// Strict lazy mount: fires zero queries while closed; paginates across pages so older untagged
// items remain reachable and displays a cap notice if a source exceeds the client page window.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_LINE_ASSIGN_KINDS,
  PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectBudgetLineAssignKind,
  type ProjectBudgetLineBatchAssignItem,
  type ProjectBudgetLineBatchAssignResult,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker } from '../../lib/projects-time.ts';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

const PAGE_LIMIT = 100;
const MAX_PAGES_PER_KIND = 5;

const OPEN_WORK_ORDER_STATUSES = new Set([
  'draft',
  'sent',
  'submitted',
  'revision_requested',
]);
const OPEN_CASH_ADVANCE_STATUSES = new Set(['open', 'partially_settled']);

export interface BudgetLineBatchAssignSuggestion {
  kind: ProjectBudgetLineAssignKind;
  id: string;
  suggestedBudgetLineId?: string | null | undefined;
}

export interface ProjectBudgetLineBatchAssignDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectCurrency: ProjectBudgetCurrency;
  budgetLines: readonly ProjectBudgetLine[];
  initialSuggestions?: readonly BudgetLineBatchAssignSuggestion[] | null | undefined;
  onAssigned?: ((result: ProjectBudgetLineBatchAssignResult) => void) | undefined;
}

interface UntaggedCostItem {
  key: string;
  kind: ProjectBudgetLineAssignKind;
  id: string;
  title: string;
  date: string;
  amount: string;
  currency: ProjectBudgetCurrency;
}

interface UntaggedLoadResult {
  items: UntaggedCostItem[];
  capped: boolean;
}

function itemSelectionKey(kind: ProjectBudgetLineAssignKind, id: string): string {
  return `${kind}:${id}`;
}

async function fetchPaginatedUntaggedCosts(
  projectId: string,
  activeLineIds: ReadonlySet<string>,
): Promise<UntaggedLoadResult> {
  const items: UntaggedCostItem[] = [];
  let capped = false;
  const isUnallocatedLine = (budgetLineId: string | null) =>
    budgetLineId === null || !activeLineIds.has(budgetLineId);

  // 1. Expenses
  for (let page = 0; page < MAX_PAGES_PER_KIND; page += 1) {
    const offset = page * PAGE_LIMIT;
    const res = await queryClient.fetchQuery({
      ...orpc.projects.expenses.list.queryOptions({
        input: { projectId, limit: PAGE_LIMIT, offset },
      }),
      staleTime: 0,
    });
    const rows = Array.isArray(res?.expenses) ? res.expenses : [];
    for (const exp of rows) {
      if (isUnallocatedLine(exp.budgetLineId)) {
        items.push({
          key: itemSelectionKey('expense', exp.id),
          kind: 'expense',
          id: exp.id,
          title: exp.title,
          date: exp.incurredOn,
          amount: exp.amount,
          currency: exp.currency,
        });
      }
    }
    const more = Boolean(res?.hasMore) || offset + rows.length < (res?.totalCount ?? 0);
    if (!more || rows.length === 0) break;
    if (page === MAX_PAGES_PER_KIND - 1) capped = true;
  }

  // 2. Materials
  for (let page = 0; page < MAX_PAGES_PER_KIND; page += 1) {
    const offset = page * PAGE_LIMIT;
    const res = await queryClient.fetchQuery({
      ...orpc.projects.materials.list.queryOptions({
        input: { projectId, limit: PAGE_LIMIT, offset },
      }),
      staleTime: 0,
    });
    const rows = Array.isArray(res?.items) ? res.items : [];
    for (const mat of rows) {
      if (isUnallocatedLine(mat.budgetLineId) && mat.status !== 'voided') {
        items.push({
          key: itemSelectionKey('material_issue', mat.id),
          kind: 'material_issue',
          id: mat.id,
          title: mat.itemCode ? `${mat.itemCode} - ${mat.itemName}` : mat.itemName,
          date: mat.issuedOn,
          amount: mat.netCostAmount,
          currency: mat.currency,
        });
      }
    }
    const more = Boolean(res?.hasMore) || offset + rows.length < (res?.totalCount ?? 0);
    if (!more || rows.length === 0) break;
    if (page === MAX_PAGES_PER_KIND - 1) capped = true;
  }

  // 3. Open Work Orders (active commitments only; accepted WOs already produce an Expense row)
  for (let page = 0; page < MAX_PAGES_PER_KIND; page += 1) {
    const offset = page * PAGE_LIMIT;
    const res = await queryClient.fetchQuery({
      ...orpc.projects.workOrders.list.queryOptions({
        input: { projectId, limit: PAGE_LIMIT, offset },
      }),
      staleTime: 0,
    });
    const rows = Array.isArray(res?.items) ? res.items : [];
    for (const wo of rows) {
      if (isUnallocatedLine(wo.budgetLineId) && OPEN_WORK_ORDER_STATUSES.has(wo.status)) {
        items.push({
          key: itemSelectionKey('work_order', wo.id),
          kind: 'work_order',
          id: wo.id,
          title: `${wo.title} (${wo.vendorName})`,
          date: wo.dueOn ?? wo.createdAt.slice(0, 10),
          amount: wo.agreedAmount,
          currency: wo.currency,
        });
      }
    }
    const more = offset + rows.length < (res?.total ?? 0);
    if (!more || rows.length === 0) break;
    if (page === MAX_PAGES_PER_KIND - 1) capped = true;
  }

  // 4. Open Cash Advances (active open exposure only; settled advances have 0 remaining exposure)
  for (let page = 0; page < MAX_PAGES_PER_KIND; page += 1) {
    const offset = page * PAGE_LIMIT;
    const res = await queryClient.fetchQuery({
      ...orpc.projects.cashAdvances.list.queryOptions({
        input: { projectId, limit: PAGE_LIMIT, offset },
      }),
      staleTime: 0,
    });
    const rows = Array.isArray(res?.items) ? res.items : [];
    for (const adv of rows) {
      if (isUnallocatedLine(adv.budgetLineId) && OPEN_CASH_ADVANCE_STATUSES.has(adv.status)) {
        items.push({
          key: itemSelectionKey('cash_advance', adv.id),
          kind: 'cash_advance',
          id: adv.id,
          title: `${adv.purpose} (${adv.recipientName})`,
          date: adv.advanceDate,
          amount: adv.openRemainingAmount,
          currency: adv.currency,
        });
      }
    }
    const more = Boolean(res?.hasMore) || offset + rows.length < (res?.totalCount ?? 0);
    if (!more || rows.length === 0) break;
    if (page === MAX_PAGES_PER_KIND - 1) capped = true;
  }

  const deduped = new Map<string, UntaggedCostItem>();
  for (const item of items) {
    if (!deduped.has(item.key)) deduped.set(item.key, item);
  }
  return {
    items: [...deduped.values()].sort((a, b) => b.date.localeCompare(a.date)),
    capped,
  };
}

function ProjectBudgetLineBatchAssignDialogContent({
  onOpenChange,
  projectId,
  projectCurrency,
  budgetLines,
  initialSuggestions,
  onAssigned,
}: Omit<ProjectBudgetLineBatchAssignDialogProps, 'open'>) {
  const t = useTranslations('projects.budgetLines');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();
  const mountedRef = useRef(true);
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const assignableLines = useMemo(
    () => budgetLines.filter((line) => line.status !== 'archived'),
    [budgetLines],
  );

  const initialTargetLineId = useMemo(() => {
    if (initialSuggestions && initialSuggestions.length > 0) {
      const suggestedIds = new Set(
        initialSuggestions
          .map((s) => s.suggestedBudgetLineId ?? '')
          .filter((id) => id !== '' && assignableLines.some((l) => l.id === id)),
      );
      if (suggestedIds.size === 1) {
        return [...suggestedIds][0] ?? '';
      }
    }
    return assignableLines[0]?.id ?? '';
  }, [initialSuggestions, assignableLines]);

  const [targetBudgetLineId, setTargetBudgetLineId] = useState<string>(initialTargetLineId);
  const [kindFilter, setKindFilter] = useState<'' | ProjectBudgetLineAssignKind>('');
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => {
    if (!initialSuggestions || initialSuggestions.length === 0) return new Set();
    return new Set(
      initialSuggestions
        .slice(0, PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX)
        .map((s) => itemSelectionKey(s.kind, s.id)),
    );
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    idempotencyRef.current.rotate();
    setTargetBudgetLineId(initialTargetLineId);
    setKindFilter('');
    if (initialSuggestions && initialSuggestions.length > 0) {
      setSelectedKeys(
        new Set(
          initialSuggestions
            .slice(0, PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX)
            .map((s) => itemSelectionKey(s.kind, s.id)),
        ),
      );
    } else {
      setSelectedKeys(new Set());
    }
  }, [projectId, initialTargetLineId, initialSuggestions]);

  const assignableLineIds = useMemo(
    () => new Set(assignableLines.map((line) => line.id)),
    [assignableLines],
  );
  const assignableLineKey = useMemo(
    () => assignableLines.map((line) => line.id).sort().join(','),
    [assignableLines],
  );

  const untaggedQuery = useQuery<UntaggedLoadResult>({
    queryKey: [...orpc.projects.key(), 'budgetLines', 'batchAssignUntagged', projectId, assignableLineKey],
    queryFn: () => fetchPaginatedUntaggedCosts(projectId, assignableLineIds),
    enabled: projectId !== '',
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
  });

  const batchAssignMutation = useMutation(orpc.projects.budgetLines.batchAssign.mutationOptions());

  const untaggedItems = useMemo<UntaggedCostItem[]>(
    () => untaggedQuery.data?.items ?? [],
    [untaggedQuery.data?.items],
  );
  const isCapped = untaggedQuery.data?.capped === true;

  const visibleItems = useMemo(
    () => (kindFilter === '' ? untaggedItems : untaggedItems.filter((item) => item.kind === kindFilter)),
    [untaggedItems, kindFilter],
  );

  const untaggedKeyMap = useMemo(() => {
    const map = new Map<string, UntaggedCostItem>();
    for (const item of untaggedItems) map.set(item.key, item);
    return map;
  }, [untaggedItems]);

  const activeSelectedItems = useMemo<ProjectBudgetLineBatchAssignItem[]>(() => {
    const out: ProjectBudgetLineBatchAssignItem[] = [];
    for (const key of selectedKeys) {
      const found = untaggedKeyMap.get(key);
      if (found) {
        out.push({ kind: found.kind, id: found.id });
        if (out.length >= PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX) break;
      }
    }
    return out;
  }, [selectedKeys, untaggedKeyMap]);

  const toggleItem = (key: string, checked: boolean) => {
    idempotencyRef.current.rotate();
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (checked) {
        if (next.size >= PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX) return prev;
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  };

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((item) => selectedKeys.has(item.key));

  const toggleSelectAllVisible = (checked: boolean) => {
    idempotencyRef.current.rotate();
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (checked) {
        for (const item of visibleItems) {
          if (next.size >= PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX) break;
          next.add(item.key);
        }
      } else {
        for (const item of visibleItems) {
          next.delete(item.key);
        }
      }
      return next;
    });
  };

  const handleSubmit = () => {
    if (
      batchAssignMutation.isPending ||
      targetBudgetLineId === '' ||
      activeSelectedItems.length === 0
    ) {
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();

    batchAssignMutation.mutate(
      {
        projectId,
        budgetLineId: targetBudgetLineId,
        items: activeSelectedItems,
        idempotencyKey: idempotencyRef.current.current(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          idempotencyRef.current.rotate();
          void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          void queryClient.invalidateQueries({
            queryKey: ['projects', 'budgetLines', 'batchAssignUntagged', projectId],
          });
          void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
          onAssigned?.(res);
          if (mountedRef.current) {
            onOpenChange(false);
          }
        },
      },
    );
  };

  return (
    <DialogContent
      closeLabel={common('close')}
      className="sm:max-w-2xl"
      data-testid="budget-line-batch-assign-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t('batchAssign.title')}</DialogTitle>
        <DialogDescription>{t('batchAssign.desc')}</DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-target-line`} className="text-xs">
              {t('batchAssign.targetLineLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-target-line`}
              value={targetBudgetLineId}
              onChange={(e) => {
                idempotencyRef.current.rotate();
                setTargetBudgetLineId(e.target.value);
              }}
              className="w-full text-xs [&>select]:min-h-11"
              data-testid="batch-assign-target-line-select"
            >
              <NativeSelectOption value="">{t('batchAssign.targetLinePlaceholder')}</NativeSelectOption>
              {assignableLines.map((line) => (
                <NativeSelectOption key={line.id} value={line.id}>
                  {line.code} - {line.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${idPrefix}-kind-filter`} className="text-xs">
              {t('batchAssign.filterKindLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-kind-filter`}
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as '' | ProjectBudgetLineAssignKind)}
              className="w-full text-xs [&>select]:min-h-11"
              data-testid="batch-assign-kind-filter"
            >
              <NativeSelectOption value="">{t('batchAssign.filterAllKinds')}</NativeSelectOption>
              {PROJECT_BUDGET_LINE_ASSIGN_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`assignKinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {isCapped && (
          <Alert className="border-warning/40 bg-warning/10" data-testid="batch-assign-capped-notice">
            <AlertDescription className="text-xs text-foreground">
              {t('batchAssign.cappedNotice', { max: String(PAGE_LIMIT * MAX_PAGES_PER_KIND) })}
            </AlertDescription>
          </Alert>
        )}

        {untaggedQuery.error && <ErrorText>{errorMessage(untaggedQuery.error)}</ErrorText>}

        {untaggedQuery.isPending ? (
          <RowsSkeleton rows={3} />
        ) : visibleItems.length === 0 ? (
          <p className="rounded-lg border border-border bg-muted/20 p-4 text-xs text-muted-foreground" data-testid="batch-assign-empty">
            {t('batchAssign.emptyHint')}
          </p>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-foreground md:min-h-8">
                <Checkbox
                  checked={allVisibleSelected}
                  onCheckedChange={(c) => toggleSelectAllVisible(c === true)}
                  data-testid="batch-assign-select-all"
                />
                <span>
                  {t('batchAssign.selectAllVisible', { count: String(visibleItems.length) })}
                </span>
              </label>
              <span className="text-muted-foreground tabular-nums">
                {t('batchAssign.selectedCount', {
                  count: String(activeSelectedItems.length),
                  max: String(PROJECT_BUDGET_LINE_BATCH_ASSIGN_MAX),
                })}
              </span>
            </div>

            <ul
              className="max-h-72 space-y-1.5 overflow-y-auto pr-1"
              data-testid="batch-assign-items-list"
            >
              {visibleItems.map((item) => {
                const checked = selectedKeys.has(item.key);
                return (
                  <li
                    key={item.key}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/15 px-3 py-2 text-xs"
                  >
                    <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2.5 md:min-h-8">
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(c) => toggleItem(item.key, c === true)}
                        data-testid={`batch-assign-item-${item.kind}-${item.id}`}
                      />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="h-5 px-1.5 text-xs">
                            {t(`assignKinds.${item.kind}`)}
                          </Badge>
                          <span className="truncate font-medium text-foreground">{item.title}</span>
                        </div>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {f.date(`${item.date}T00:00:00Z`)}
                        </p>
                      </div>
                    </label>
                    <span className="shrink-0 font-semibold text-foreground tabular-nums">
                      {f.money(item.amount, item.currency || projectCurrency)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {batchAssignMutation.error && <ErrorText>{errorMessage(batchAssignMutation.error)}</ErrorText>}
      </div>

      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={batchAssignMutation.isPending}
          onClick={() => onOpenChange(false)}
        >
          {t('cancelBtn')}
        </Button>
        <Button
          type="button"
          className="min-h-11"
          disabled={
            batchAssignMutation.isPending ||
            targetBudgetLineId === '' ||
            activeSelectedItems.length === 0
          }
          loading={batchAssignMutation.isPending}
          onClick={handleSubmit}
          data-testid="batch-assign-submit-btn"
        >
          {batchAssignMutation.isPending
            ? t('batchAssign.submittingBtn')
            : t('batchAssign.confirmBtn', { count: String(activeSelectedItems.length) })}
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function ProjectBudgetLineBatchAssignDialog(props: ProjectBudgetLineBatchAssignDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && (
        <ProjectBudgetLineBatchAssignDialogContent
          onOpenChange={props.onOpenChange}
          projectId={props.projectId}
          projectCurrency={props.projectCurrency}
          budgetLines={props.budgetLines}
          initialSuggestions={props.initialSuggestions}
          onAssigned={props.onAssigned}
        />
      )}
    </Dialog>
  );
}
