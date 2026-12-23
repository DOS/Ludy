// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 3 (#11828): On-demand metered @Vy BOQ Starter and Line-Level Variance /
// Batch Re-Tagging Advisor card.
// Zero auto-spend on mount: executes orpc.projects.budgetLines.vyAdvise strictly on explicit
// user click (Starter BOQ or Variance & Re-Tagging). Clicking Apply pre-populates S2 BOQ import
// or batch-assign dialogs for explicit human confirmation with zero automatic DB writes.
// Strictly Vy (gm) only, fenced against org/project/cache-epoch staleness, decimal.js money
// formatting, semantic tokens, >= 44px (min-h-11) mobile targets, accessible table regions.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectBoqAdvisorActionKind,
  ProjectBoqAdvisorAiState,
  ProjectBoqAdvisorConfidence,
  ProjectBoqAdvisorFlagCode,
  ProjectBoqAdvisorMode,
  ProjectBoqAdvisorPriority,
  ProjectBoqAdvisorResult,
  ProjectBoqAdvisorRetagSuggestion,
  ProjectBoqAdvisorSeverity,
  ProjectBoqAdvisorStarterRow,
  ProjectBudgetLineAssignKind,
  ProjectBudgetLineCategoryContract,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { minorUnitsOf, normalizeAmount } from '../../lib/vouchers.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectBoqVyAdvisorCardProps {
  projectId: string;
  hasBudgetLines?: boolean | undefined;
  canWrite?: boolean | undefined;
  onApplyStarterRows?: ((rows: ProjectBoqAdvisorStarterRow[]) => void) | undefined;
  onApplyRetagSuggestions?:
    | ((suggestions: ProjectBoqAdvisorRetagSuggestion[]) => void)
    | undefined;
  initialResult?: ProjectBoqAdvisorResult | null | undefined;
  disabled?: boolean | undefined;
}

class PartialBatchAssignError extends Error {
  readonly completedKeys: readonly string[];
  readonly totalUpdated: number;
  readonly totalRequested: number;
  readonly causeError: unknown;

  constructor(args: {
    completedKeys: readonly string[];
    totalUpdated: number;
    totalRequested: number;
    causeError: unknown;
  }) {
    super('Partial batch assign failure');
    this.completedKeys = args.completedKeys;
    this.totalUpdated = args.totalUpdated;
    this.totalRequested = args.totalRequested;
    this.causeError = args.causeError;
  }
}

const WHOLE_MONEY_RE = /^(?:0|[1-9]\d{0,13})$/;
const DECIMAL_MONEY_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

function formatEditableAmountSeed(
  raw: string,
  currency: string,
  locale: 'vi' | 'en',
): string {
  try {
    const val = money(raw.trim() || '0');
    const minor = minorUnitsOf(currency);
    if (minor === 0) {
      return val.toDecimalPlaces(0, Decimal.ROUND_DOWN).toFixed(0);
    }
    const fixed = val.toDecimalPlaces(minor, Decimal.ROUND_DOWN).toFixed(minor).replace(/\.?0+$/, '');
    const normalized = fixed === '' ? '0' : fixed;
    return locale === 'vi' ? normalized.replace('.', ',') : normalized;
  } catch {
    return '0';
  }
}

function seedEditableStarterRows(
  rows: readonly ProjectBoqAdvisorStarterRow[],
  currency: string,
  locale: 'vi' | 'en',
): ProjectBoqAdvisorStarterRow[] {
  return rows.map((row) => ({
    ...row,
    plannedAmount: formatEditableAmountSeed(row.plannedAmount, currency, locale),
  }));
}

function parseEditablePlannedAmount(
  raw: string,
  currency: string,
  locale: 'vi' | 'en',
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeAmount(trimmed, currency, locale);
  if (minorUnitsOf(currency) === 0) {
    return WHOLE_MONEY_RE.test(normalized) ? normalized : null;
  }
  return DECIMAL_MONEY_RE.test(normalized) ? normalized : null;
}

function formatEditableAmountDisplay(
  raw: string,
  currency: string,
  locale: 'vi' | 'en',
): string {
  const parsed = parseEditablePlannedAmount(raw, currency, locale);
  if (parsed === null) return raw;
  return formatMoneyAmount(parsed, currency, locale);
}

function computeParsedStarterTotal(
  rows: readonly ProjectBoqAdvisorStarterRow[],
  currency: string,
  locale: 'vi' | 'en',
): { valid: boolean; total: InstanceType<typeof Decimal>; normalizedAmounts: string[] } {
  if (rows.length === 0) {
    return { valid: false, total: new Decimal(0), normalizedAmounts: [] };
  }
  let total = new Decimal(0);
  const normalizedAmounts: string[] = [];
  for (const row of rows) {
    if (row.name.trim().length === 0) {
      return { valid: false, total: new Decimal(0), normalizedAmounts: [] };
    }
    const parsed = parseEditablePlannedAmount(row.plannedAmount, currency, locale);
    if (parsed === null) {
      return { valid: false, total: new Decimal(0), normalizedAmounts: [] };
    }
    normalizedAmounts.push(parsed);
    total = total.plus(money(parsed));
  }
  return { valid: true, total, normalizedAmounts };
}

function defaultSelectedRetagKeys(
  suggestions: readonly ProjectBoqAdvisorRetagSuggestion[],
): Set<string> {
  const next = new Set<string>();
  for (const s of suggestions) {
    if (s.confidence !== 'low') {
      next.add(`${s.itemKind}:${s.itemId}`);
    }
  }
  return next;
}

function formatMoneyAmount(raw: string, currency: string, locale: 'vi' | 'en'): string {
  const trimmed = raw.trim();
  if (!trimmed) return `0 ${currency}`;
  try {
    const val = money(trimmed);
    const sign = val.isNegative() ? '-' : '';
    const absStr = val.abs().toFixed(currency === 'VND' ? 0 : 2);
    return `${sign}${formatDecimalMoney(absStr, locale)} ${currency}`;
  } catch {
    return `${trimmed} ${currency}`;
  }
}

function flagSeverityVariant(
  severity: ProjectBoqAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function priorityVariant(
  priority: ProjectBoqAdvisorPriority,
): 'destructive' | 'warning' | 'secondary' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'secondary';
}

function confidenceVariant(
  confidence: ProjectBoqAdvisorConfidence,
): 'success' | 'warning' | 'secondary' {
  if (confidence === 'high') return 'success';
  if (confidence === 'medium') return 'warning';
  return 'secondary';
}

type AiNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable';

function aiStateNoticeKey(aiState: ProjectBoqAdvisorAiState): AiNoticeKey | null {
  switch (aiState) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'refused':
      return 'stateRefused';
    case 'unavailable':
      return 'stateUnavailable';
    default:
      return null;
  }
}

const FLAG_LABEL_KEYS: Record<ProjectBoqAdvisorFlagCode, `flags.${ProjectBoqAdvisorFlagCode}`> = {
  LINE_OVER_BUDGET: 'flags.LINE_OVER_BUDGET',
  LINE_NEAR_THRESHOLD: 'flags.LINE_NEAR_THRESHOLD',
  COMMITTED_EXPOSURE_SPIKE: 'flags.COMMITTED_EXPOSURE_SPIKE',
  UNALLOCATED_COST_POOL: 'flags.UNALLOCATED_COST_POOL',
  BUDGET_ALLOCATION_MISMATCH: 'flags.BUDGET_ALLOCATION_MISMATCH',
  NO_BUDGET_LINES: 'flags.NO_BUDGET_LINES',
};

const ACTION_KIND_KEYS: Record<
  ProjectBoqAdvisorActionKind,
  `actionKinds.${ProjectBoqAdvisorActionKind}`
> = {
  create_starter_boq: 'actionKinds.create_starter_boq',
  retag_unallocated_costs: 'actionKinds.retag_unallocated_costs',
  review_overrun_lines: 'actionKinds.review_overrun_lines',
  review_warning_lines: 'actionKinds.review_warning_lines',
  review_committed_exposure: 'actionKinds.review_committed_exposure',
  reconcile_project_budget: 'actionKinds.reconcile_project_budget',
  keep_monitoring: 'actionKinds.keep_monitoring',
};

const CATEGORY_KEYS: Record<
  ProjectBudgetLineCategoryContract,
  `categories.${ProjectBudgetLineCategoryContract}`
> = {
  materials: 'categories.materials',
  subcontractor: 'categories.subcontractor',
  labor: 'categories.labor',
  equipment: 'categories.equipment',
  travel: 'categories.travel',
  software: 'categories.software',
  overhead: 'categories.overhead',
  other: 'categories.other',
};

const ITEM_KIND_KEYS: Record<
  ProjectBudgetLineAssignKind,
  `itemKinds.${ProjectBudgetLineAssignKind}`
> = {
  expense: 'itemKinds.expense',
  material_issue: 'itemKinds.material_issue',
  work_order: 'itemKinds.work_order',
  cash_advance: 'itemKinds.cash_advance',
};

export function ProjectBoqVyAdvisorCard({
  projectId,
  hasBudgetLines = false,
  canWrite = true,
  onApplyStarterRows,
  onApplyRetagSuggestions,
  initialResult = null,
  disabled = false,
}: ProjectBoqVyAdvisorCardProps) {
  const t = useTranslations('projects.boqVyAdvisor');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const prevProjectIdRef = useRef(projectId);
  const requestSeqRef = useRef(0);

  const [result, setResult] = useState<ProjectBoqAdvisorResult | null>(initialResult);
  const [editableStarterRows, setEditableStarterRows] = useState<ProjectBoqAdvisorStarterRow[]>(
    () =>
      initialResult
        ? seedEditableStarterRows(
            initialResult.starterRows,
            initialResult.metrics.currency,
            initialResult.locale,
          )
        : [],
  );
  const [selectedRetagKeys, setSelectedRetagKeys] = useState<ReadonlySet<string>>(() =>
    initialResult ? defaultSelectedRetagKeys(initialResult.retagSuggestions) : new Set(),
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [appliedNotice, setAppliedNotice] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<'starter' | 'retag' | null>(null);
  const [starterSaved, setStarterSaved] = useState(false);
  const [completedRetagKeys, setCompletedRetagKeys] = useState<ReadonlySet<string>>(() => new Set());

  const runAdvisor = useMutation(
    orpc.projects.budgetLines.vyAdvise.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: activeProjectIdRef.current,
          originEpoch: getCacheEpoch(queryClient),
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setResult(res);
        setEditableStarterRows(
          seedEditableStarterRows(res.starterRows, res.metrics.currency, res.locale),
        );
        setSelectedRetagKeys(defaultSelectedRetagKeys(res.retagSuggestions));
        setActionError(null);
        setAppliedNotice(null);
        setPendingConfirm(null);
        setStarterSaved(false);
        setCompletedRetagKeys(new Set());
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originProjectId = context?.originProjectId ?? '';
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          (originProjectId !== '' && activeProjectIdRef.current !== originProjectId) ||
          getCacheEpoch(queryClient) !== originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const saveStarterMutation = useMutation({
    mutationFn: async (args: {
      rows: ProjectBoqAdvisorStarterRow[];
      normalizedAmounts: string[];
      expectedCurrency: ProjectBoqAdvisorResult['metrics']['currency'];
    }) => {
      const res = await client.projects.budgetLines.bulkUpsert({
        projectId,
        idempotencyKey: crypto.randomUUID(),
        expectedCurrency: args.expectedCurrency,
        onConflict: 'skip',
        items: args.rows.map((row, idx) => ({
          code: row.code,
          name: row.name.trim(),
          category: row.category,
          unit: row.unit && row.unit.trim().length > 0 ? row.unit.trim() : null,
          plannedAmount: args.normalizedAmounts[idx]!,
          sourceKind: 'template' as const,
          alertThresholdPct: row.alertThresholdPct,
          note: row.rationale,
        })),
      });
      const skippedCodes = res.skippedCodes ?? [];
      const skippedSet = new Set(skippedCodes.map((c) => c.trim().toLowerCase()));
      const savedCodes = args.rows
        .filter((row) => !skippedSet.has(row.code.trim().toLowerCase()))
        .map((row) => row.code);
      return {
        savedCount: res.createdCount + res.updatedCount,
        skippedCodes,
        savedCodes,
      };
    },
    onMutate: () => {
      // Invalidate any stale in-flight advisor run so it cannot overwrite post-save state.
      requestSeqRef.current += 1;
      return {
        originOrg: captureCurrentOrg(),
        originProjectId: activeProjectIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
      };
    },
    onSuccess: (res, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        activeProjectIdRef.current !== context?.originProjectId ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      setPendingConfirm(null);
      setActionError(null);
      if (res.skippedCodes.length > 0) {
        const savedCodeSet = new Set(res.savedCodes);
        setEditableStarterRows((prev) => prev.filter((r) => !savedCodeSet.has(r.code)));
        setStarterSaved(false);
        const codesList = res.skippedCodes.join(', ');
        setAppliedNotice(
          res.savedCount === 0
            ? t('starterDuplicateSkippedNotice', { codes: codesList })
            : t('savedStarterWithSkippedNotice', {
                count: String(res.savedCount),
                codes: codesList,
              }),
        );
        return;
      }
      setStarterSaved(true);
      setAppliedNotice(t('savedStarterNotice', { count: String(res.savedCount) }));
    },
    onError: (err, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        activeProjectIdRef.current !== context?.originProjectId ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      setActionError(errorMessage(err));
    },
    onSettled: (_data, _err, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
    },
  });

  const batchAssignMutation = useMutation({
    mutationFn: async (suggestions: ProjectBoqAdvisorRetagSuggestion[]) => {
      const grouped = new Map<
        string,
        Array<{ key: string; kind: ProjectBudgetLineAssignKind; id: string }>
      >();
      for (const s of suggestions) {
        const key = `${s.itemKind}:${s.itemId}`;
        if (completedRetagKeys.has(key)) continue;
        const list = grouped.get(s.suggestedBudgetLineId) ?? [];
        list.push({ key, kind: s.itemKind, id: s.itemId });
        grouped.set(s.suggestedBudgetLineId, list);
      }
      const totalRequested = [...grouped.values()].reduce((acc, list) => acc + list.length, 0);
      const newlyCompletedKeys: string[] = [];
      let totalUpdated = 0;
      let totalSkipped = 0;
      for (const [budgetLineId, entries] of grouped.entries()) {
        try {
          const res = await client.projects.budgetLines.batchAssign({
            projectId,
            budgetLineId,
            onlyIfUnallocated: true,
            items: entries.map(({ kind, id }) => ({ kind, id })),
            idempotencyKey: crypto.randomUUID(),
          });
          totalUpdated += res.updatedCount;
          totalSkipped += res.skippedCount ?? 0;
          for (const entry of entries) newlyCompletedKeys.push(entry.key);
        } catch (causeError: unknown) {
          if (newlyCompletedKeys.length > 0) {
            throw new PartialBatchAssignError({
              completedKeys: newlyCompletedKeys,
              totalUpdated,
              totalRequested,
              causeError,
            });
          }
          throw causeError;
        }
      }
      return { totalUpdated, totalSkipped, completedKeys: newlyCompletedKeys };
    },
    onMutate: () => {
      // Invalidate any stale in-flight advisor run so it cannot overwrite post-save state.
      requestSeqRef.current += 1;
      return {
        originOrg: captureCurrentOrg(),
        originProjectId: activeProjectIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
      };
    },
    onSuccess: (res, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        activeProjectIdRef.current !== context?.originProjectId ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      setCompletedRetagKeys((prev) => {
        const next = new Set(prev);
        for (const k of res.completedKeys) next.add(k);
        return next;
      });
      setPendingConfirm(null);
      setActionError(null);
      if (res.totalSkipped > 0) {
        setAppliedNotice(
          res.totalUpdated === 0
            ? t('retagAllSkippedNotice', { skipped: String(res.totalSkipped) })
            : t('savedRetagWithSkippedNotice', {
                count: String(res.totalUpdated),
                skipped: String(res.totalSkipped),
              }),
        );
        return;
      }
      setAppliedNotice(t('savedRetagNotice', { count: String(res.totalUpdated) }));
    },
    onError: (err, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        activeProjectIdRef.current !== context?.originProjectId ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      if (err instanceof PartialBatchAssignError) {
        setCompletedRetagKeys((prev) => {
          const next = new Set(prev);
          for (const k of err.completedKeys) next.add(k);
          return next;
        });
        setActionError(
          t('partialRetagError', {
            done: String(err.totalUpdated),
            total: String(err.totalRequested),
            error: errorMessage(err.causeError),
          }),
        );
        return;
      }
      setActionError(errorMessage(err));
    },
    onSettled: (_data, _err, _vars, context) => {
      if (
        !isSameOrgContext(context?.originOrg) ||
        getCacheEpoch(queryClient) !== context?.originEpoch
      ) {
        return;
      }
      void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
    },
  });

  useEffect(() => {
    if (prevProjectIdRef.current !== projectId) {
      prevProjectIdRef.current = projectId;
      requestSeqRef.current += 1;
      setResult(null);
      setEditableStarterRows([]);
      setSelectedRetagKeys(new Set());
      setActionError(null);
      setAppliedNotice(null);
      setPendingConfirm(null);
      setStarterSaved(false);
      setCompletedRetagKeys(new Set());
    }
  }, [projectId]);

  const isSaving = saveStarterMutation.isPending || batchAssignMutation.isPending;
  const isBusy = runAdvisor.isPending || isSaving;

  const handleRun = (mode: ProjectBoqAdvisorMode) => {
    if (disabled || isBusy) return;
    setActionError(null);
    setAppliedNotice(null);
    setPendingConfirm(null);
    runAdvisor.mutate({ projectId, mode, locale });
  };

  const activeResult =
    result && result.projectId === projectId && result.locale === locale ? result : null;
  const noticeKey = activeResult ? aiStateNoticeKey(activeResult.aiState) : null;
  const currency = activeResult?.metrics.currency ?? 'VND';
  const effectiveHasBudgetLines =
    hasBudgetLines ||
    (activeResult !== null &&
      activeResult.metrics.activeLineCount + activeResult.metrics.lockedLineCount > 0);
  const canEditStarterInline = canWrite && !disabled && !isBusy && !starterSaved;
  const selectedRemainingRetagSuggestions = activeResult
    ? activeResult.retagSuggestions.filter((s) => {
        const key = `${s.itemKind}:${s.itemId}`;
        return selectedRetagKeys.has(key) && !completedRetagKeys.has(key);
      })
    : [];

  const handleStarterRowChange = (
    code: string,
    field: 'name' | 'unit' | 'plannedAmount',
    value: string,
  ) => {
    setEditableStarterRows((prev) =>
      prev.map((row) =>
        row.code === code
          ? {
              ...row,
              [field]: field === 'unit' ? (value.trim() === '' ? null : value) : value,
            }
          : row,
      ),
    );
  };

  const handleRemoveStarterRow = (code: string) => {
    setEditableStarterRows((prev) => prev.filter((row) => row.code !== code));
  };

  const handleToggleRetagSelection = (key: string, checked: boolean) => {
    setSelectedRetagKeys((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const parsedStarter = computeParsedStarterTotal(editableStarterRows, currency, locale);
  const formattedStarterTotal = formatMoneyAmount(
    parsedStarter.total.toFixed(4),
    currency,
    locale,
  );

  const handleApplyStarter = () => {
    if (!canWrite || starterSaved || !activeResult || editableStarterRows.length === 0 || isBusy) {
      return;
    }
    if (!parsedStarter.valid) {
      setActionError(t('invalidAmountError'));
      return;
    }
    setActionError(null);
    const normalizedRows = editableStarterRows.map((row, idx) => ({
      ...row,
      name: row.name.trim(),
      unit: row.unit && row.unit.trim().length > 0 ? row.unit.trim() : null,
      plannedAmount: parsedStarter.normalizedAmounts[idx]!,
    }));
    if (onApplyStarterRows) {
      onApplyStarterRows(normalizedRows);
      setAppliedNotice(t('appliedStarterNotice', { count: String(normalizedRows.length) }));
      return;
    }
    setPendingConfirm('starter');
  };

  const handleConfirmSaveStarter = () => {
    if (!canWrite || starterSaved || !activeResult || editableStarterRows.length === 0 || isBusy) {
      return;
    }
    if (!parsedStarter.valid) {
      setActionError(t('invalidAmountError'));
      return;
    }
    setActionError(null);
    saveStarterMutation.mutate({
      rows: editableStarterRows,
      normalizedAmounts: parsedStarter.normalizedAmounts,
      expectedCurrency: activeResult.metrics.currency,
    });
  };

  const handleApplyRetag = () => {
    if (
      !canWrite ||
      !activeResult ||
      selectedRemainingRetagSuggestions.length === 0 ||
      isBusy
    ) {
      return;
    }
    setActionError(null);
    if (onApplyRetagSuggestions) {
      onApplyRetagSuggestions(selectedRemainingRetagSuggestions);
      setAppliedNotice(
        t('appliedRetagNotice', { count: String(selectedRemainingRetagSuggestions.length) }),
      );
      return;
    }
    setPendingConfirm('retag');
  };

  const handleConfirmBatchAssign = () => {
    if (
      !canWrite ||
      !activeResult ||
      selectedRemainingRetagSuggestions.length === 0 ||
      isBusy
    ) {
      return;
    }
    setActionError(null);
    batchAssignMutation.mutate(selectedRemainingRetagSuggestions);
  };

  return (
    <Card padding="md" className="space-y-4" data-testid="project-boq-vy-advisor-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={effectiveHasBudgetLines ? 'outline' : 'default'}
            className="min-h-11 shrink-0 gap-1.5 px-3"
            disabled={disabled || runAdvisor.isPending || isSaving}
            onClick={() => handleRun('starter')}
            data-testid="project-boq-vy-run-starter"
          >
            <ProjectIcon name="sparkles" />
            <span>{runAdvisor.isPending ? t('loadingBtn') : t('starterBtn')}</span>
          </Button>

          <Button
            type="button"
            size="sm"
            variant={effectiveHasBudgetLines ? 'default' : 'outline'}
            className="min-h-11 shrink-0 gap-1.5 px-3"
            disabled={disabled || runAdvisor.isPending || isSaving}
            onClick={() => handleRun('variance_retag')}
            data-testid="project-boq-vy-run-variance"
          >
            <ProjectIcon name="sparkles" />
            <span>{runAdvisor.isPending ? t('loadingBtn') : t('varianceBtn')}</span>
          </Button>
        </div>
      </div>

      {actionError && (
        <div data-testid="project-boq-vy-error">
          <ErrorText>{actionError}</ErrorText>
        </div>
      )}

      {!activeResult && !runAdvisor.isPending && (
        <p className="text-xs text-muted-foreground" data-testid="project-boq-vy-idle">
          {t('idleHint')}
        </p>
      )}

      {runAdvisor.isPending && !activeResult && (
        <div data-testid="project-boq-vy-loading">
          <RowsSkeleton rows={3} />
        </div>
      )}

      {activeResult && (
        <ProposalSurface
          as="section"
          proposed={activeResult.source === 'ai'}
          className="space-y-4"
          data-testid="project-boq-vy-surface"
          data-advisor-mode={activeResult.mode}
          data-advisor-source={activeResult.source}
          data-advisor-ai-state={activeResult.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={
              activeResult.mode === 'starter'
                ? t('surfaceTitleStarter')
                : t('surfaceTitleVariance')
            }
            titleAs="h3"
            badgeLabel={activeResult.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={activeResult.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-boq-vy-source-badge"
            source={t('humanApprovalNote')}
          />

          {noticeKey && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-boq-vy-state-notice"
            >
              {t(noticeKey)}
            </div>
          )}

          {activeResult.truncated && (
            <div
              role="status"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning"
              data-testid="project-boq-vy-truncated"
            >
              {t('truncatedNotice')}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-foreground" data-testid="project-boq-vy-summary">
                {activeResult.summary}
              </p>
              <Badge variant="outline" className="tabular-nums text-xs">
                {t('asOfLabel', { date: activeResult.asOfDate })}
              </Badge>
            </div>

            {activeResult.highlights.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  {t('highlightsHeading')}
                </h4>
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-foreground"
                  data-testid="project-boq-vy-highlights"
                >
                  {activeResult.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="space-y-2" data-testid="project-boq-vy-flags">
            <h4 className="text-xs font-semibold text-muted-foreground">
              {t('flagsHeading', { count: String(activeResult.flags.length) })}
            </h4>
            {activeResult.flags.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="project-boq-vy-no-flags">
                {t('noFlagsNotice')}
              </p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {activeResult.flags.map((flag) => (
                  <li key={flag.code}>
                    <Badge
                      variant={flagSeverityVariant(flag.severity)}
                      className="h-auto py-1 text-xs"
                      data-testid={`project-boq-vy-flag-${flag.code}`}
                    >
                      <span>{t(FLAG_LABEL_KEYS[flag.code])}</span>
                      <span className="tabular-nums opacity-80">({flag.count})</span>
                      {flag.amount && (
                        <span className="tabular-nums opacity-90">
                          {formatMoneyAmount(flag.amount, currency, locale)}
                        </span>
                      )}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {activeResult.mode === 'starter' && editableStarterRows.length > 0 && (
            <div className="space-y-2" data-testid="project-boq-vy-starter-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  {t('starterTableHeading', { count: String(editableStarterRows.length) })}
                </h4>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="min-h-11 shrink-0 px-3"
                  disabled={!canWrite || disabled || isBusy || starterSaved}
                  onClick={handleApplyStarter}
                  data-testid="project-boq-vy-apply-starter"
                >
                  {t('applyStarterBtn', { count: String(editableStarterRows.length) })}
                </Button>
              </div>
              {pendingConfirm === 'starter' && (
                <div
                  role="region"
                  aria-label={t('confirmStarterTitle', {
                    count: String(editableStarterRows.length),
                    total: formattedStarterTotal,
                  })}
                  className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
                  data-testid="project-boq-vy-confirm-starter"
                >
                  {parsedStarter.valid && parsedStarter.total.isZero() && (
                    <p
                      className="text-warning font-medium"
                      data-testid="project-boq-vy-zero-amount-warning"
                    >
                      {t('zeroAmountWarning')}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      {t('confirmStarterTitle', {
                        count: String(editableStarterRows.length),
                        total: formattedStarterTotal,
                      })}
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className="min-h-11 px-3"
                        disabled={!canWrite || isBusy}
                        onClick={handleConfirmSaveStarter}
                        data-testid="project-boq-vy-confirm-starter-btn"
                      >
                        {isSaving
                          ? t('savingBtn')
                          : t('confirmStarterBtn', {
                              count: String(editableStarterRows.length),
                            })}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 px-3"
                        disabled={isBusy}
                        onClick={() => setPendingConfirm(null)}
                        data-testid="project-boq-vy-cancel-confirm"
                      >
                        {t('cancelConfirmBtn')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
              <div className="rounded-lg border border-border bg-background/80">
                <Table
                  className="min-w-[680px] text-xs"
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': t('starterTableRegionLabel'),
                  }}
                >
                  <TableHeader>
                    <TableRow className="bg-muted/40 text-muted-foreground">
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colCode')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colName')}</TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colCategory')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">{t('colUnit')}</TableHead>
                      <TableHead className="px-3 py-2 text-right text-xs font-medium">
                        {t('colPlanned')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-right text-xs font-medium">
                        {t('colThreshold')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colRationale')}
                      </TableHead>
                      {canEditStarterInline && (
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colAction')}
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {editableStarterRows.map((row) => (
                      <TableRow key={row.code} className="align-top">
                        <TableCell className="px-3 py-2 font-mono font-medium whitespace-nowrap">
                          {row.code}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-normal font-medium text-foreground">
                          {canEditStarterInline ? (
                            <Input
                              type="text"
                              value={row.name}
                              aria-label={t('editNameLabel', { code: row.code })}
                              className="min-h-11 min-w-[160px] text-xs"
                              data-testid={`project-boq-vy-starter-name-${row.code}`}
                              onChange={(e) =>
                                handleStarterRowChange(row.code, 'name', e.target.value)
                              }
                            />
                          ) : (
                            row.name
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          <Badge variant="outline" className="text-xs">
                            {t(CATEGORY_KEYS[row.category])}
                          </Badge>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {canEditStarterInline ? (
                            <Input
                              type="text"
                              value={row.unit ?? ''}
                              aria-label={t('editUnitLabel', { code: row.code })}
                              className="min-h-11 w-20 text-xs"
                              data-testid={`project-boq-vy-starter-unit-${row.code}`}
                              onChange={(e) =>
                                handleStarterRowChange(row.code, 'unit', e.target.value)
                              }
                            />
                          ) : (
                            (row.unit ?? '-')
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right whitespace-nowrap tabular-nums font-medium">
                          {canEditStarterInline ? (
                            <Input
                              type="text"
                              inputMode="decimal"
                              value={row.plannedAmount}
                              aria-label={t('editPlannedLabel', { code: row.code })}
                              className="min-h-11 w-32 text-right font-mono text-xs tabular-nums"
                              data-testid={`project-boq-vy-starter-amount-${row.code}`}
                              onChange={(e) =>
                                handleStarterRowChange(row.code, 'plannedAmount', e.target.value)
                              }
                            />
                          ) : (
                            <span data-testid={`project-boq-vy-starter-amount-readonly-${row.code}`}>
                              {formatEditableAmountDisplay(row.plannedAmount, currency, locale)}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="px-3 py-2 text-right whitespace-nowrap tabular-nums text-muted-foreground">
                          {row.alertThresholdPct}%
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-normal text-muted-foreground">
                          {row.rationale}
                        </TableCell>
                        {canEditStarterInline && (
                          <TableCell className="px-3 py-2 whitespace-nowrap">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11 px-2 text-xs text-muted-foreground"
                              onClick={() => handleRemoveStarterRow(row.code)}
                              data-testid={`project-boq-vy-remove-${row.code}`}
                            >
                              {t('removeRowBtn')}
                            </Button>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          {activeResult.mode === 'variance_retag' && (
            <div className="space-y-2" data-testid="project-boq-vy-retag-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  {t('retagTableHeading', {
                    count: String(activeResult.retagSuggestions.length),
                  })}
                </h4>
                {activeResult.retagSuggestions.length > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="min-h-11 shrink-0 px-3"
                    disabled={
                      !canWrite ||
                      disabled ||
                      isBusy ||
                      selectedRemainingRetagSuggestions.length === 0
                    }
                    onClick={handleApplyRetag}
                    data-testid="project-boq-vy-apply-retag"
                  >
                    {t('applyRetagBtn', {
                      count: String(selectedRemainingRetagSuggestions.length),
                    })}
                  </Button>
                )}
              </div>
              {pendingConfirm === 'retag' && selectedRemainingRetagSuggestions.length > 0 && (
                <div
                  role="region"
                  aria-label={t('confirmRetagTitle', {
                    count: String(selectedRemainingRetagSuggestions.length),
                    lines: String(
                      new Set(
                        selectedRemainingRetagSuggestions.map((s) => s.suggestedBudgetLineId),
                      ).size,
                    ),
                  })}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"
                  data-testid="project-boq-vy-confirm-retag"
                >
                  <span className="font-medium text-foreground">
                    {t('confirmRetagTitle', {
                      count: String(selectedRemainingRetagSuggestions.length),
                      lines: String(
                        new Set(
                          selectedRemainingRetagSuggestions.map((s) => s.suggestedBudgetLineId),
                        ).size,
                      ),
                    })}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      className="min-h-11 px-3"
                      disabled={!canWrite || isBusy}
                      onClick={handleConfirmBatchAssign}
                      data-testid="project-boq-vy-confirm-retag-btn"
                    >
                      {isSaving
                        ? t('savingBtn')
                        : t('confirmRetagBtn', {
                            count: String(selectedRemainingRetagSuggestions.length),
                          })}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 px-3"
                      disabled={isBusy}
                      onClick={() => setPendingConfirm(null)}
                      data-testid="project-boq-vy-cancel-confirm"
                    >
                      {t('cancelConfirmBtn')}
                    </Button>
                  </div>
                </div>
              )}

              {activeResult.retagSuggestions.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="project-boq-vy-no-retag">
                  {t('noRetagNotice')}
                </p>
              ) : (
                <div className="rounded-lg border border-border bg-background/80">
                  <Table
                    className="min-w-[680px] text-xs"
                    container={{
                      tabIndex: 0,
                      role: 'region',
                      'aria-label': t('retagTableRegionLabel'),
                    }}
                  >
                    <TableHeader>
                      <TableRow className="bg-muted/40 text-muted-foreground">
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colSelect')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colItemKind')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colItemLabel')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-right text-xs font-medium">
                          {t('colItemAmount')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colSuggestedLine')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colConfidence')}
                        </TableHead>
                        <TableHead className="px-3 py-2 text-xs font-medium">
                          {t('colReason')}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {activeResult.retagSuggestions.map((s) => {
                        const rowKey = `${s.itemKind}:${s.itemId}`;
                        const isDone = completedRetagKeys.has(rowKey);
                        const isChecked = selectedRetagKeys.has(rowKey) && !isDone;
                        return (
                          <TableRow key={rowKey} className="align-top">
                            <TableCell className="px-3 py-2 whitespace-nowrap">
                              <Checkbox
                                checked={isChecked}
                                disabled={!canWrite || disabled || isBusy || isDone}
                                aria-label={t('selectSuggestionLabel', { item: s.itemLabel })}
                                data-testid={`project-boq-vy-retag-check-${s.itemId}`}
                                onCheckedChange={(nextChecked) =>
                                  handleToggleRetagSelection(rowKey, nextChecked === true)
                                }
                              />
                            </TableCell>
                            <TableCell className="px-3 py-2 whitespace-nowrap">
                              <Badge variant="outline" className="text-xs">
                                {t(ITEM_KIND_KEYS[s.itemKind])}
                              </Badge>
                            </TableCell>
                            <TableCell className="px-3 py-2 whitespace-normal font-medium text-foreground">
                              {s.itemLabel}
                            </TableCell>
                            <TableCell className="px-3 py-2 text-right whitespace-nowrap tabular-nums">
                              {formatMoneyAmount(s.itemAmount, currency, locale)}
                            </TableCell>
                            <TableCell className="px-3 py-2 whitespace-normal">
                              <span className="font-mono font-medium">
                                {s.suggestedBudgetLineCode}
                              </span>{' '}
                              <span className="text-muted-foreground">
                                {s.suggestedBudgetLineName}
                              </span>
                            </TableCell>
                            <TableCell className="px-3 py-2 whitespace-nowrap">
                              <Badge variant={confidenceVariant(s.confidence)} className="text-xs">
                                {t(`confidence.${s.confidence}`)}
                              </Badge>
                            </TableCell>
                            <TableCell className="px-3 py-2 whitespace-normal text-muted-foreground">
                              {s.reason}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}

          {appliedNotice && (
            <div
              role="status"
              className="rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs text-success"
              data-testid="project-boq-vy-applied-notice"
            >
              {appliedNotice}
            </div>
          )}

          {activeResult.recommendedActions.length > 0 && (
            <div className="space-y-2" data-testid="project-boq-vy-actions">
              <h4 className="text-xs font-semibold text-muted-foreground">{t('actionsHeading')}</h4>
              <ul className="space-y-2">
                {activeResult.recommendedActions.map((action, idx) => (
                  <li
                    key={`${action.kind}-${idx}`}
                    className="rounded-lg border border-border bg-background/80 p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={priorityVariant(action.priority)} className="text-xs">
                        {t(`priority.${action.priority}`)}
                      </Badge>
                      <Badge variant="outline" className="text-xs">
                        {t(ACTION_KIND_KEYS[action.kind])}
                      </Badge>
                      <span className="font-medium text-foreground">{action.label}</span>
                    </div>
                    <p className="mt-1 text-muted-foreground">{action.rationale}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </ProposalSurface>
      )}
    </Card>
  );
}
