// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 2 (#11827): Project BOQ / Cost Budget Lines Manager Card.
// Mounted immediately under ProjectBudgetSection in ProjectTimePanel (manager-gated).
// Displays 6-card KPI strip (Planned/Revised/Actual/Committed/Remaining/Untagged),
// responsive BOQ table with progress bars & 5-state variance status pills,
// add/edit/archive/lock/reorder controls, CSV & XLSX formula-safe exports,
// bulk import dialog, batch-assign dialog, and optional advisorSlot for Wave 37A Slice 3.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX,
  PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN,
  PROJECT_BUDGET_LINE_AMOUNT_MAX,
  PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT,
  PROJECT_BUDGET_LINE_CODE_MAX,
  PROJECT_BUDGET_LINE_NAME_MAX,
  PROJECT_BUDGET_LINE_NOTE_MAX,
  PROJECT_BUDGET_LINE_UNIT_MAX,
  type ProjectBudgetCurrency,
  type ProjectBudgetLineCategoryContract,
  type ProjectBudgetLineVarianceItem,
  type ProjectBudgetLineVarianceSummaryResult,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { CSV_UTF8_BOM, sanitizeCsvCell } from '../../lib/project-csv-export.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker } from '../../lib/projects-time.ts';
import { writeWorkbook } from '../../lib/xlsx.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, RowsSkeleton, focusFirstInvalid } from '../ui.tsx';
import {
  ProjectBudgetLineBatchAssignDialog,
  type BudgetLineBatchAssignSuggestion,
} from './project-budget-line-batch-assign-dialog.tsx';
import {
  ProjectBudgetLineImportDialog,
  type BudgetLineSeedRow,
} from './project-budget-line-import-dialog.tsx';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const AMOUNT_MAX_DEC = new Decimal(PROJECT_BUDGET_LINE_AMOUNT_MAX);
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const POSITIVE_QTY_6_RE =
  /^(?:0\.(?:[1-9]\d{0,5}|0[1-9]\d{0,4}|00[1-9]\d{0,3}|000[1-9]\d{0,2}|0000[1-9]\d?|00000[1-9])|[1-9]\d{0,13}(?:\.\d{1,6})?)$/;
const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;

export const PROJECT_BUDGET_LINE_DISPLAY_STATUSES = [
  'no_budget',
  'under',
  'warning',
  'over_committed',
  'over_budget',
] as const;
export type ProjectBudgetLineDisplayStatus =
  (typeof PROJECT_BUDGET_LINE_DISPLAY_STATUSES)[number];

export function deriveBudgetLineDisplayStatus(
  line: Pick<ProjectBudgetLineVarianceItem, 'varianceStatus' | 'actualAmount' | 'revisedAmount'>,
): ProjectBudgetLineDisplayStatus {
  if (line.varianceStatus === 'no_budget') return 'no_budget';
  if (line.varianceStatus === 'over_budget') {
    return money(line.actualAmount).greaterThan(money(line.revisedAmount))
      ? 'over_budget'
      : 'over_committed';
  }
  if (line.varianceStatus === 'warning') return 'warning';
  return 'under';
}

export function budgetLineBarWidthPct(pct: string | null): string {
  if (pct === null) return '0';
  try {
    const dec = money(pct);
    if (dec.lessThanOrEqualTo(ZERO)) return '0';
    if (dec.greaterThanOrEqualTo(HUNDRED)) return '100';
    return dec.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  } catch {
    return '0';
  }
}

const NUMERIC_EXPORT_COL_INDICES = new Set([4, 5, 6, 7, 8, 9]);
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

export function neutralizeSpreadsheetCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  return needsNeutralize ? `'${raw}` : raw;
}

function sanitizeExportCellForXlsx(raw: string, colIndex: number, isHeaderRow: boolean): string {
  if (!isHeaderRow && NUMERIC_EXPORT_COL_INDICES.has(colIndex) && SAFE_SIGNED_DECIMAL_RE.test(raw)) {
    return raw;
  }
  return neutralizeSpreadsheetCell(raw);
}

function sanitizeExportCellForCsv(raw: string, colIndex: number, isHeaderRow: boolean): string {
  if (!isHeaderRow && NUMERIC_EXPORT_COL_INDICES.has(colIndex) && SAFE_SIGNED_DECIMAL_RE.test(raw)) {
    return raw;
  }
  return sanitizeCsvCell(raw);
}

export interface BudgetLinesExportLabels {
  sheetName: string;
  headers: {
    code: string;
    name: string;
    category: string;
    unit: string;
    planned: string;
    revised: string;
    actual: string;
    committed: string;
    remaining: string;
    utilizationPct: string;
    status: string;
    note: string;
  };
  categoryLabels: Readonly<Record<ProjectBudgetLineCategoryContract, string>>;
  statusLabels: Readonly<Record<ProjectBudgetLineDisplayStatus, string>>;
  untaggedLabel: string;
  totalsLabel: string;
}

function buildExportRows(
  summary: ProjectBudgetLineVarianceSummaryResult,
  labels: BudgetLinesExportLabels,
): string[][] {
  const headerRow = [
    labels.headers.code,
    labels.headers.name,
    labels.headers.category,
    labels.headers.unit,
    labels.headers.planned,
    labels.headers.revised,
    labels.headers.actual,
    labels.headers.committed,
    labels.headers.remaining,
    labels.headers.utilizationPct,
    labels.headers.status,
    labels.headers.note,
  ];

  const rows: string[][] = [headerRow];
  for (const line of summary.lines) {
    const displayStatus = deriveBudgetLineDisplayStatus(line);
    rows.push([
      line.code,
      line.name,
      labels.categoryLabels[line.category] ?? line.category,
      line.unit ?? '',
      line.plannedAmount,
      line.revisedAmount,
      line.actualAmount,
      line.committedAmount,
      line.remainingAmount,
      line.exposureUtilizationPct ?? '',
      labels.statusLabels[displayStatus] ?? displayStatus,
      line.note ?? '',
    ]);
  }

  rows.push([
    '',
    labels.untaggedLabel,
    '',
    '',
    '0.0000',
    '0.0000',
    summary.unallocated.actualAmount,
    summary.unallocated.committedAmount,
    '',
    '',
    '',
    '',
  ]);

  rows.push([
    '',
    labels.totalsLabel,
    '',
    '',
    summary.totals.plannedTotal,
    summary.totals.revisedTotal,
    summary.totals.actualTotal,
    summary.totals.committedTotal,
    summary.totals.remainingTotal,
    '',
    '',
    '',
  ]);

  return rows;
}

export function buildBudgetLinesCsv(
  summary: ProjectBudgetLineVarianceSummaryResult,
  labels: BudgetLinesExportLabels,
): string {
  const rows = buildExportRows(summary, labels);
  const lines = rows.map((row, rowIdx) =>
    row.map((cell, colIdx) => sanitizeExportCellForCsv(cell, colIdx, rowIdx === 0)).join(','),
  );
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function buildBudgetLinesXlsx(
  summary: ProjectBudgetLineVarianceSummaryResult,
  labels: BudgetLinesExportLabels,
): Uint8Array {
  const rows = buildExportRows(summary, labels).map((row, rowIdx) =>
    row.map((cell, colIdx) => sanitizeExportCellForXlsx(cell, colIdx, rowIdx === 0)),
  );
  return writeWorkbook([
    {
      name: labels.sheetName.slice(0, 31) || 'BOQ',
      widths: [14, 34, 18, 10, 18, 18, 18, 18, 18, 14, 18, 28],
      headerRows: 1,
      textColumns: [0, 1, 2, 3, 10, 11],
      amountColumns: [4, 5, 6, 7, 8, 9],
      rows,
    },
  ]);
}

function safeBudgetFilename(projectName: string | undefined, ext: 'csv' | 'xlsx'): string {
  const slug = (projectName ?? 'project')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return `${slug || 'project'}-boq-budget.${ext}`;
}

function downloadBlob(filename: string, data: BlobPart, mimeType: string): void {
  const blob = new Blob([data], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  try {
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) {
    anchor.remove();
    URL.revokeObjectURL(url);
    throw err;
  }
}

function displayStatusBadgeVariant(
  status: ProjectBudgetLineDisplayStatus,
): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'over_budget') return 'destructive';
  if (status === 'over_committed' || status === 'warning') return 'warning';
  if (status === 'under') return 'success';
  return 'outline';
}

function displayStatusBarTone(status: ProjectBudgetLineDisplayStatus): string {
  if (status === 'over_budget') return 'bg-destructive';
  if (status === 'over_committed' || status === 'warning') return 'bg-warning';
  if (status === 'under') return 'bg-primary';
  return 'bg-muted-foreground/30';
}

function invalidateBudgetLineQueries(): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
    queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX }),
  ]).then(() => undefined);
}

interface BudgetLineFormDraft {
  code: string;
  name: string;
  category: ProjectBudgetLineCategoryContract;
  unit: string;
  plannedQuantity: string;
  plannedUnitRate: string;
  plannedAmount: string;
  revisedAmount: string;
  alertThresholdPct: string;
  note: string;
}

type BudgetLineFormValidationKey =
  | 'codeRequiredError'
  | 'nameRequiredError'
  | 'quantityInvalidError'
  | 'unitRateInvalidError'
  | 'plannedAmountInvalidError'
  | 'revisedAmountInvalidError'
  | 'amountRequiredError'
  | 'thresholdInvalidError';

function initialLineDraft(editing: ProjectBudgetLineVarianceItem | null): BudgetLineFormDraft {
  if (editing) {
    return {
      code: editing.code,
      name: editing.name,
      category: editing.category,
      unit: editing.unit ?? '',
      plannedQuantity: editing.plannedQuantity ?? '',
      plannedUnitRate: editing.plannedUnitRate ?? '',
      plannedAmount: editing.plannedAmount,
      revisedAmount: editing.revisedAmount,
      alertThresholdPct: String(editing.alertThresholdPct),
      note: editing.note ?? '',
    };
  }
  return {
    code: '',
    name: '',
    category: 'materials',
    unit: '',
    plannedQuantity: '',
    plannedUnitRate: '',
    plannedAmount: '',
    revisedAmount: '',
    alertThresholdPct: String(PROJECT_BUDGET_LINE_ALERT_THRESHOLD_DEFAULT),
    note: '',
  };
}

function validateLineDraft(
  draft: BudgetLineFormDraft,
  isEditing: boolean,
): BudgetLineFormValidationKey | null {
  if (draft.code.trim() === '') return 'codeRequiredError';
  if (draft.name.trim() === '') return 'nameRequiredError';
  const qty = draft.plannedQuantity.trim();
  const rate = draft.plannedUnitRate.trim();
  const planned = draft.plannedAmount.trim();
  const revised = draft.revisedAmount.trim();

  if (qty !== '' && !POSITIVE_QTY_6_RE.test(qty)) return 'quantityInvalidError';
  if (rate !== '' && !NON_NEGATIVE_MONEY_4_RE.test(rate)) return 'unitRateInvalidError';
  if (planned !== '') {
    if (!NON_NEGATIVE_MONEY_4_RE.test(planned) || money(planned).greaterThan(AMOUNT_MAX_DEC)) {
      return 'plannedAmountInvalidError';
    }
  } else if (qty === '' || rate === '') {
    return 'amountRequiredError';
  }
  if (isEditing) {
    if (
      revised === '' ||
      !NON_NEGATIVE_MONEY_4_RE.test(revised) ||
      money(revised).greaterThan(AMOUNT_MAX_DEC)
    ) {
      return 'revisedAmountInvalidError';
    }
  }
  const pctStr = draft.alertThresholdPct.trim();
  if (!/^\d+$/.test(pctStr)) return 'thresholdInvalidError';
  const pct = Number(pctStr);
  if (
    !Number.isInteger(pct) ||
    pct < PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN ||
    pct > PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX
  ) {
    return 'thresholdInvalidError';
  }
  return null;
}

function ProjectBudgetLineFormDialog({
  open,
  onOpenChange,
  projectId,
  projectCurrency,
  editingLine,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectCurrency: ProjectBudgetCurrency;
  editingLine: ProjectBudgetLineVarianceItem | null;
}) {
  const t = useTranslations('projects.budgetLines');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const mountedRef = useRef(true);
  const idempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [draft, setDraft] = useState<BudgetLineFormDraft>(() => initialLineDraft(editingLine));
  const [revisedTouched, setRevisedTouched] = useState(false);
  const [validationError, setValidationError] = useState<{
    key: BudgetLineFormValidationKey;
    seq: number;
  } | null>(null);
  const validationSeqRef = useRef(0);

  const createMutation = useMutation(orpc.projects.budgetLines.create.mutationOptions());
  const updateMutation = useMutation(orpc.projects.budgetLines.update.mutationOptions());
  const { reset: resetCreate } = createMutation;
  const { reset: resetUpdate } = updateMutation;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    idempotencyRef.current.rotate();
    setDraft(initialLineDraft(editingLine));
    setRevisedTouched(false);
    setValidationError(null);
    resetCreate();
    resetUpdate();
  }, [open, editingLine, resetCreate, resetUpdate]);

  useEffect(() => {
    if (validationError) {
      focusFirstInvalid(formRef.current);
    }
  }, [validationError]);

  const isEditing = editingLine !== null;
  const submitting = createMutation.isPending || updateMutation.isPending;
  const mutationError = createMutation.error ?? updateMutation.error;

  const computeProduct = (rawQty: string, rawRate: string): string | null => {
    const qty = rawQty.trim();
    const rate = rawRate.trim();
    if (!POSITIVE_QTY_6_RE.test(qty) || !NON_NEGATIVE_MONEY_4_RE.test(rate)) return null;
    try {
      const product = money(qty).mul(money(rate)).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      if (!product.isFinite() || product.isNegative() || product.greaterThan(AMOUNT_MAX_DEC)) {
        return null;
      }
      return product.toFixed(4);
    } catch {
      return null;
    }
  };

  const computedPreview = useMemo(
    () => computeProduct(draft.plannedQuantity, draft.plannedUnitRate),
    [draft.plannedQuantity, draft.plannedUnitRate],
  );

  const shouldMirrorRevisedFromPlanned =
    editingLine !== null &&
    !revisedTouched &&
    editingLine.revisedAmount === editingLine.plannedAmount;

  const willRecomputeFromQtyRate = useMemo(() => {
    if (computedPreview === null) return false;
    const planned = draft.plannedAmount.trim();
    if (planned === '') return true;
    if (!editingLine) return false;
    const initial = initialLineDraft(editingLine);
    const qtyChanged = draft.plannedQuantity.trim() !== initial.plannedQuantity.trim();
    const rateChanged = draft.plannedUnitRate.trim() !== initial.plannedUnitRate.trim();
    const plannedChanged = planned !== initial.plannedAmount.trim();
    return (qtyChanged || rateChanged) && !plannedChanged;
  }, [
    computedPreview,
    draft.plannedAmount,
    draft.plannedQuantity,
    draft.plannedUnitRate,
    editingLine,
  ]);

  const updateDraft = (updater: (prev: BudgetLineFormDraft) => BudgetLineFormDraft) => {
    idempotencyRef.current.rotate();
    setValidationError(null);
    setDraft(updater);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const err = validateLineDraft(draft, isEditing);
    if (err) {
      setValidationError({ key: err, seq: ++validationSeqRef.current });
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    const code = draft.code.trim();
    const name = draft.name.trim();
    const unit = draft.unit.trim();
    const qty = draft.plannedQuantity.trim();
    const rate = draft.plannedUnitRate.trim();
    const planned = draft.plannedAmount.trim();
    const revised = draft.revisedAmount.trim();
    const note = draft.note.trim();
    const alertThresholdPct = Number(draft.alertThresholdPct.trim());

    const onSuccess = () => {
      if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
      idempotencyRef.current.rotate();
      invalidateBudgetLineQueries();
      if (mountedRef.current) onOpenChange(false);
    };

    if (editingLine) {
      const initial = initialLineDraft(editingLine);
      const qtyChanged = qty !== initial.plannedQuantity.trim();
      const rateChanged = rate !== initial.plannedUnitRate.trim();
      const plannedChanged = planned !== initial.plannedAmount.trim();
      const revisedChanged = revised !== initial.revisedAmount.trim();
      const clearedPlannedToRecompute = planned === '' && qty !== '' && rate !== '';
      const canRecomputeFromQtyRate =
        (clearedPlannedToRecompute || ((qtyChanged || rateChanged) && !plannedChanged)) &&
        qty !== '' &&
        rate !== '';

      const patch: {
        code?: string;
        name?: string;
        category?: ProjectBudgetLineCategoryContract;
        unit?: string | null;
        plannedQuantity?: string | null;
        plannedUnitRate?: string | null;
        plannedAmount?: string;
        revisedAmount?: string;
        alertThresholdPct?: number;
        note?: string | null;
      } = {};

      if (code !== initial.code.trim()) patch.code = code;
      if (name !== initial.name.trim()) patch.name = name;
      if (draft.category !== initial.category) patch.category = draft.category;
      if (unit !== initial.unit.trim()) patch.unit = unit === '' ? null : unit;
      if (canRecomputeFromQtyRate) {
        patch.plannedQuantity = qty;
        patch.plannedUnitRate = rate;
      } else {
        if (qtyChanged) patch.plannedQuantity = qty === '' ? null : qty;
        if (rateChanged) patch.plannedUnitRate = rate === '' ? null : rate;
        if (plannedChanged && planned !== '') {
          patch.plannedAmount = planned;
        }
      }
      if (revisedTouched || (revisedChanged && !shouldMirrorRevisedFromPlanned)) {
        patch.revisedAmount = revised;
      }
      if (alertThresholdPct !== editingLine.alertThresholdPct) {
        patch.alertThresholdPct = alertThresholdPct;
      }
      if (note !== initial.note.trim()) patch.note = note === '' ? null : note;

      if (Object.keys(patch).length === 0) {
        onOpenChange(false);
        return;
      }

      updateMutation.mutate(
        {
          projectId,
          budgetLineId: editingLine.id,
          ...patch,
          idempotencyKey: idempotencyRef.current.current(),
        },
        { onSuccess },
      );
      return;
    }

    createMutation.mutate(
      {
        projectId,
        code,
        name,
        category: draft.category,
        ...(unit !== '' ? { unit } : {}),
        ...(qty !== '' ? { plannedQuantity: qty } : {}),
        ...(rate !== '' ? { plannedUnitRate: rate } : {}),
        ...(planned !== '' ? { plannedAmount: planned } : {}),
        alertThresholdPct,
        ...(note !== '' ? { note } : {}),
        idempotencyKey: idempotencyRef.current.current(),
      },
      { onSuccess },
    );
  };

  const errId = `${idPrefix}-err`;
  const errKey = validationError?.key ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent
          closeLabel={common('close')}
          className="sm:max-w-lg"
          data-testid="budget-line-form-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {isEditing
                ? t('form.editTitle', { code: editingLine.code })
                : t('form.createTitle')}
            </DialogTitle>
            <DialogDescription>{t('form.desc')}</DialogDescription>
          </DialogHeader>

          <form ref={formRef} noValidate onSubmit={handleSubmit} className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-code`} className="text-xs">
                  {t('columns.code')}
                </Label>
                <Input
                  id={`${idPrefix}-code`}
                  type="text"
                  maxLength={PROJECT_BUDGET_LINE_CODE_MAX}
                  value={draft.code}
                  placeholder={t('form.codePlaceholder')}
                  aria-invalid={errKey === 'codeRequiredError' || undefined}
                  aria-describedby={errKey === 'codeRequiredError' ? errId : undefined}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, code: e.target.value }))}
                  className="min-h-11 text-xs"
                  data-testid="budget-line-code-input"
                  required
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-category`} className="text-xs">
                  {t('columns.category')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-category`}
                  value={draft.category}
                  onChange={(e) =>
                    updateDraft((prev) => ({
                      ...prev,
                      category: e.target.value as ProjectBudgetLineCategoryContract,
                    }))
                  }
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="budget-line-category-select"
                >
                  {PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT.map((cat) => (
                    <NativeSelectOption key={cat} value={cat}>
                      {t(`categories.${cat}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-name`} className="text-xs">
                  {t('columns.name')}
                </Label>
                <Input
                  id={`${idPrefix}-name`}
                  type="text"
                  maxLength={PROJECT_BUDGET_LINE_NAME_MAX}
                  value={draft.name}
                  placeholder={t('form.namePlaceholder')}
                  aria-invalid={errKey === 'nameRequiredError' || undefined}
                  aria-describedby={errKey === 'nameRequiredError' ? errId : undefined}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, name: e.target.value }))}
                  className="min-h-11 text-xs"
                  data-testid="budget-line-name-input"
                  required
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-unit`} className="text-xs">
                  {t('form.unitLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-unit`}
                  type="text"
                  maxLength={PROJECT_BUDGET_LINE_UNIT_MAX}
                  value={draft.unit}
                  placeholder={t('form.unitPlaceholder')}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, unit: e.target.value }))}
                  className="min-h-11 text-xs"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-threshold`} className="text-xs">
                  {t('form.thresholdLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-threshold`}
                  type="number"
                  min={PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MIN}
                  max={PROJECT_BUDGET_LINE_ALERT_THRESHOLD_MAX}
                  value={draft.alertThresholdPct}
                  aria-invalid={errKey === 'thresholdInvalidError' || undefined}
                  aria-describedby={errKey === 'thresholdInvalidError' ? errId : undefined}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, alertThresholdPct: e.target.value }))
                  }
                  className="min-h-11 text-xs tabular-nums"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-qty`} className="text-xs">
                  {t('form.quantityLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-qty`}
                  type="text"
                  inputMode="decimal"
                  value={draft.plannedQuantity}
                  placeholder={t('form.quantityPlaceholder')}
                  aria-invalid={errKey === 'quantityInvalidError' || undefined}
                  aria-describedby={errKey === 'quantityInvalidError' ? errId : undefined}
                  onChange={(e) => {
                    const nextQty = e.target.value;
                    updateDraft((prev) => {
                      const next: BudgetLineFormDraft = { ...prev, plannedQuantity: nextQty };
                      if (
                        shouldMirrorRevisedFromPlanned &&
                        (prev.plannedAmount.trim() === '' ||
                          prev.plannedAmount.trim() === editingLine.plannedAmount.trim())
                      ) {
                        const prod = computeProduct(nextQty, prev.plannedUnitRate);
                        if (prod !== null) next.revisedAmount = prod;
                      }
                      return next;
                    });
                  }}
                  className="min-h-11 text-xs tabular-nums"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-rate`} className="text-xs">
                  {t('form.unitRateLabel', { currency: projectCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-rate`}
                  type="text"
                  inputMode="decimal"
                  value={draft.plannedUnitRate}
                  placeholder={t('form.unitRatePlaceholder')}
                  aria-invalid={errKey === 'unitRateInvalidError' || undefined}
                  aria-describedby={errKey === 'unitRateInvalidError' ? errId : undefined}
                  onChange={(e) => {
                    const nextRate = e.target.value;
                    updateDraft((prev) => {
                      const next: BudgetLineFormDraft = { ...prev, plannedUnitRate: nextRate };
                      if (
                        shouldMirrorRevisedFromPlanned &&
                        (prev.plannedAmount.trim() === '' ||
                          prev.plannedAmount.trim() === editingLine.plannedAmount.trim())
                      ) {
                        const prod = computeProduct(prev.plannedQuantity, nextRate);
                        if (prod !== null) next.revisedAmount = prod;
                      }
                      return next;
                    });
                  }}
                  className="min-h-11 text-xs tabular-nums"
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-planned`} className="text-xs">
                  {t('form.plannedAmountLabel', { currency: projectCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-planned`}
                  type="text"
                  inputMode="decimal"
                  value={draft.plannedAmount}
                  placeholder={
                    computedPreview !== null
                      ? f.money(computedPreview, projectCurrency)
                      : t('form.plannedAmountPlaceholder')
                  }
                  aria-invalid={
                    errKey === 'plannedAmountInvalidError' ||
                    errKey === 'amountRequiredError' ||
                    undefined
                  }
                  aria-describedby={
                    errKey === 'plannedAmountInvalidError' || errKey === 'amountRequiredError'
                      ? errId
                      : undefined
                  }
                  onChange={(e) => {
                    const nextPlanned = e.target.value;
                    updateDraft((prev) => {
                      const next: BudgetLineFormDraft = { ...prev, plannedAmount: nextPlanned };
                      if (shouldMirrorRevisedFromPlanned) {
                        if (nextPlanned.trim() !== '') {
                          next.revisedAmount = nextPlanned;
                        } else {
                          const prod = computeProduct(prev.plannedQuantity, prev.plannedUnitRate);
                          if (prod !== null) next.revisedAmount = prod;
                        }
                      }
                      return next;
                    });
                  }}
                  className="min-h-11 text-xs tabular-nums"
                  data-testid="budget-line-planned-amount-input"
                />
                {computedPreview !== null && willRecomputeFromQtyRate && (
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('form.autoComputedHint', {
                      amount: f.money(computedPreview, projectCurrency),
                    })}
                  </p>
                )}
              </div>

              {isEditing && (
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-revised`} className="text-xs">
                    {t('form.revisedAmountLabel', { currency: projectCurrency })}
                  </Label>
                  <Input
                    id={`${idPrefix}-revised`}
                    type="text"
                    inputMode="decimal"
                    value={draft.revisedAmount}
                    aria-invalid={errKey === 'revisedAmountInvalidError' || undefined}
                    aria-describedby={errKey === 'revisedAmountInvalidError' ? errId : undefined}
                    onChange={(e) => {
                      setRevisedTouched(true);
                      updateDraft((prev) => ({ ...prev, revisedAmount: e.target.value }));
                    }}
                    className="min-h-11 text-xs tabular-nums"
                    data-testid="budget-line-revised-amount-input"
                  />
                </div>
              )}

              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-note`} className="text-xs">
                  {t('form.noteLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-note`}
                  rows={2}
                  maxLength={PROJECT_BUDGET_LINE_NOTE_MAX}
                  value={draft.note}
                  placeholder={t('form.notePlaceholder')}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, note: e.target.value }))}
                  className="text-xs"
                />
              </div>
            </div>

            {errKey && <ErrorText id={errId}>{t(`form.errors.${errKey}`)}</ErrorText>}
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={submitting}
                disabled={submitting}
                data-testid="budget-line-form-submit-btn"
              >
                {submitting ? t('savingBtn') : t('saveBtn')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}

export interface ProjectBudgetLinesCardProject {
  id: string;
  name: string;
  status: ProjectStatus;
}

export interface ProjectBudgetLinesAdvisorSlotContext {
  openImportWithRows: (rows: readonly BudgetLineSeedRow[]) => void;
  openBatchAssignWithSuggestions: (suggestions: readonly BudgetLineBatchAssignSuggestion[]) => void;
}

export interface ProjectBudgetLinesCardProps {
  slug?: string | undefined;
  projectId: string;
  project?: ProjectBudgetLinesCardProject | undefined;
  canManage: boolean;
  canView?: boolean | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  /** Optional slot for Wave 37A Slice 3 (@Vy BOQ Cost Advisor). */
  advisorSlot?: ReactNode | ((ctx: ProjectBudgetLinesAdvisorSlotContext) => ReactNode) | undefined;
  onOpenImportWithRows?: ((rows: readonly BudgetLineSeedRow[]) => void) | undefined;
  onOpenBatchAssignWithSuggestions?:
    | ((suggestions: readonly BudgetLineBatchAssignSuggestion[]) => void)
    | undefined;
  initialVarianceSummary?: ProjectBudgetLineVarianceSummaryResult | undefined;
}

export function ProjectBudgetLinesCard({
  slug,
  projectId,
  project,
  canManage,
  canView = canManage,
  projectCurrency = 'VND',
  advisorSlot,
  onOpenImportWithRows,
  onOpenBatchAssignWithSuggestions,
  initialVarianceSummary,
}: ProjectBudgetLinesCardProps) {
  const t = useTranslations('projects.budgetLines');
  const f = useFormat();
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';
  const mountedRef = useRef(true);

  const isArchivedProject = project?.status === 'archived';
  const effectiveCanManage = canManage && !isArchivedProject;

  const [categoryFilter, setCategoryFilter] = useState<'' | ProjectBudgetLineCategoryContract>('');
  const [statusFilter, setStatusFilter] = useState<'' | ProjectBudgetLineDisplayStatus>('');
  const [includeArchived, setIncludeArchived] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [editingLine, setEditingLine] = useState<ProjectBudgetLineVarianceItem | null>(null);
  const [archivingLine, setArchivingLine] = useState<ProjectBudgetLineVarianceItem | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importSeedRows, setImportSeedRows] = useState<readonly BudgetLineSeedRow[] | null>(null);
  const [batchAssignOpen, setBatchAssignOpen] = useState(false);
  const [batchAssignSuggestions, setBatchAssignSuggestions] = useState<
    readonly BudgetLineBatchAssignSuggestion[] | null
  >(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCategoryFilter('');
    setStatusFilter('');
    setIncludeArchived(false);
    setFormOpen(false);
    setEditingLine(null);
    setArchivingLine(null);
    setImportOpen(false);
    setImportSeedRows(null);
    setBatchAssignOpen(false);
    setBatchAssignSuggestions(null);
  }, [projectId]);

  const varianceQueryOptions = orpc.projects.budgetLines.varianceSummary.queryOptions({
    input: { projectId, includeArchived },
  });
  const varianceQuery = useQuery<ProjectBudgetLineVarianceSummaryResult>({
    queryKey: varianceQueryOptions.queryKey,
    queryFn: varianceQueryOptions.queryFn,
    enabled: canView && projectId !== '' && initialVarianceSummary === undefined,
    ...(initialVarianceSummary !== undefined ? { initialData: initialVarianceSummary } : {}),
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () =>
      readLiveOrgSlug(),
    ),
  });

  const reorderOriginRef = useRef<{ epoch: number; liveOrg: string | null } | null>(null);
  const updateLineMutation = useMutation(orpc.projects.budgetLines.update.mutationOptions());
  const reorderMutation = useMutation(
    orpc.projects.budgetLines.reorder.mutationOptions({
      onSuccess: async () => {
        const origin = reorderOriginRef.current;
        if (origin && (getCacheEpoch(queryClient) !== origin.epoch || !isSameOrgContext(origin.liveOrg))) {
          return;
        }
        await invalidateBudgetLineQueries();
      },
    }),
  );

  const summary = varianceQuery.data ?? initialVarianceSummary;
  const effectiveCurrency = summary?.projectCurrency ?? projectCurrency;
  const allLines = useMemo(() => summary?.lines ?? [], [summary?.lines]);

  const reorderableLines = useMemo(
    () => allLines.filter((line) => line.status !== 'archived'),
    [allLines],
  );

  const filteredLines = useMemo(() => {
    return allLines.filter((line) => {
      if (categoryFilter !== '' && line.category !== categoryFilter) return false;
      if (statusFilter !== '' && deriveBudgetLineDisplayStatus(line) !== statusFilter) return false;
      return true;
    });
  }, [allLines, categoryFilter, statusFilter]);

  const untaggedItemCount = summary
    ? summary.unallocated.expenseCount +
      summary.unallocated.materialIssueCount +
      summary.unallocated.openWorkOrderCount +
      summary.unallocated.openAdvanceCount
    : 0;

  if (!canView) return null;

  const openImportWithRows = (rows: readonly BudgetLineSeedRow[]) => {
    setImportSeedRows(rows);
    setImportOpen(true);
    onOpenImportWithRows?.(rows);
  };

  const openBatchAssignWithSuggestions = (
    suggestions: readonly BudgetLineBatchAssignSuggestion[],
  ) => {
    setBatchAssignSuggestions(suggestions);
    setBatchAssignOpen(true);
    onOpenBatchAssignWithSuggestions?.(suggestions);
  };

  const buildExportLabels = (): BudgetLinesExportLabels => ({
    sheetName: t('export.sheetName'),
    headers: {
      code: t('columns.code'),
      name: t('columns.name'),
      category: t('columns.category'),
      unit: t('columns.unit'),
      planned: t('kpiPlannedLabel'),
      revised: t('kpiRevisedLabel'),
      actual: t('kpiActualLabel'),
      committed: t('kpiCommittedLabel'),
      remaining: t('kpiRemainingLabel'),
      utilizationPct: t('columns.utilization'),
      status: t('columns.status'),
      note: t('columns.note'),
    },
    categoryLabels: {
      materials: t('categories.materials'),
      subcontractor: t('categories.subcontractor'),
      labor: t('categories.labor'),
      equipment: t('categories.equipment'),
      travel: t('categories.travel'),
      software: t('categories.software'),
      overhead: t('categories.overhead'),
      other: t('categories.other'),
    },
    statusLabels: {
      no_budget: t('statuses.no_budget'),
      under: t('statuses.under'),
      warning: t('statuses.warning'),
      over_committed: t('statuses.over_committed'),
      over_budget: t('statuses.over_budget'),
    },
    untaggedLabel: t('untaggedRowLabel'),
    totalsLabel: t('totalsRowLabel'),
  });

  const handleExportCsv = () => {
    if (!summary) return;
    const csv = buildBudgetLinesCsv(summary, buildExportLabels());
    downloadBlob(safeBudgetFilename(project?.name, 'csv'), csv, 'text/csv;charset=utf-8');
  };

  const handleExportXlsx = () => {
    if (!summary) return;
    const bytes = buildBudgetLinesXlsx(summary, buildExportLabels());
    downloadBlob(
      safeBudgetFilename(project?.name, 'xlsx'),
      bytes as Uint8Array<ArrayBuffer>,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  };

  const handleMoveLine = (lineId: string, direction: -1 | 1) => {
    if (!effectiveCanManage || reorderMutation.isPending) return;
    const ids = reorderableLines.map((l) => l.id);
    const idx = ids.indexOf(lineId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
    const nextIds = [...ids];
    const currentId = nextIds[idx]!;
    nextIds[idx] = nextIds[targetIdx]!;
    nextIds[targetIdx] = currentId;

    reorderOriginRef.current = {
      epoch: getCacheEpoch(queryClient),
      liveOrg: captureCurrentOrg(),
    };
    reorderMutation.mutate({
      projectId,
      orderedIds: nextIds,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleToggleLock = (line: ProjectBudgetLineVarianceItem) => {
    if (!effectiveCanManage || updateLineMutation.isPending || line.status === 'archived') return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    updateLineMutation.mutate(
      {
        projectId,
        budgetLineId: line.id,
        status: line.status === 'locked' ? 'active' : 'locked',
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateBudgetLineQueries();
        },
      },
    );
  };

  const handleRestoreLine = (line: ProjectBudgetLineVarianceItem) => {
    if (!effectiveCanManage || updateLineMutation.isPending) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    updateLineMutation.mutate(
      {
        projectId,
        budgetLineId: line.id,
        status: 'active',
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateBudgetLineQueries();
        },
      },
    );
  };

  const handleConfirmArchive = () => {
    if (!effectiveCanManage || !archivingLine || updateLineMutation.isPending) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    updateLineMutation.mutate(
      {
        projectId,
        budgetLineId: archivingLine.id,
        status: 'archived',
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          if (mountedRef.current) setArchivingLine(null);
          invalidateBudgetLineQueries();
        },
      },
    );
  };

  const canReorderVisible =
    effectiveCanManage && categoryFilter === '' && statusFilter === '' && reorderableLines.length > 1;
  const mutationError = updateLineMutation.error ?? reorderMutation.error;
  const remainingIsNegative = summary ? money(summary.totals.remainingTotal).isNegative() : false;
  const hasExportData =
    summary !== undefined &&
    (summary.lines.length > 0 || money(summary.unallocated.totalExposureAmount).greaterThan(ZERO));

  const renderedAdvisorSlot =
    typeof advisorSlot === 'function'
      ? advisorSlot({ openImportWithRows, openBatchAssignWithSuggestions })
      : advisorSlot;

  const tableTitleId = `${idPrefix}-boq-title`;

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-budget-lines-card">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={tableTitleId} className="text-sm font-semibold text-foreground">
              {t('sectionTitle')}
            </h3>
            {summary && summary.totals.overBudgetLineCount > 0 && (
              <Badge
                variant="destructive"
                className="text-xs tabular-nums"
                data-testid="budget-lines-over-count-badge"
              >
                {t('overBudgetCountBadge', { count: String(summary.totals.overBudgetLineCount) })}
              </Badge>
            )}
            {summary && summary.totals.warningLineCount > 0 && (
              <Badge
                variant="warning"
                className="text-xs tabular-nums"
                data-testid="budget-lines-warning-count-badge"
              >
                {t('warningCountBadge', { count: String(summary.totals.warningLineCount) })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {effectiveCanManage && (
            <>
              <Button
                type="button"
                size="sm"
                className="min-h-11 text-xs md:min-h-8"
                onClick={() => {
                  setEditingLine(null);
                  setFormOpen(true);
                }}
                data-testid="budget-lines-add-btn"
              >
                {t('addLineBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs md:min-h-8"
                disabled={!summary}
                onClick={() => {
                  setImportSeedRows(null);
                  setImportOpen(true);
                }}
                data-testid="budget-lines-import-btn"
              >
                {t('importBtn')}
              </Button>
              {reorderableLines.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 text-xs md:min-h-8"
                  onClick={() => {
                    setBatchAssignSuggestions(null);
                    setBatchAssignOpen(true);
                  }}
                  data-testid="budget-lines-batch-assign-btn"
                >
                  {untaggedItemCount > 0
                    ? t('batchAssignCountBtn', { count: String(untaggedItemCount) })
                    : t('batchAssignBtn')}
                </Button>
              )}
            </>
          )}

          {hasExportData && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs md:min-h-8"
                onClick={handleExportCsv}
                data-testid="budget-lines-export-csv-btn"
              >
                {t('exportCsvBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 text-xs md:min-h-8"
                onClick={handleExportXlsx}
                data-testid="budget-lines-export-xlsx-btn"
              >
                {t('exportXlsxBtn')}
              </Button>
            </>
          )}
        </div>
      </div>

      {renderedAdvisorSlot && (
        <div data-testid="budget-lines-advisor-slot">{renderedAdvisorSlot}</div>
      )}

      {summary && (
        <dl
          className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
          data-testid="budget-lines-kpi-strip"
        >
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiPlannedLabel')}</dt>
            <dd
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="budget-lines-kpi-planned"
            >
              {f.money(summary.totals.plannedTotal, effectiveCurrency)}
            </dd>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiRevisedLabel')}</dt>
            <dd
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="budget-lines-kpi-revised"
            >
              {f.money(summary.totals.revisedTotal, effectiveCurrency)}
            </dd>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiActualLabel')}</dt>
            <dd
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="budget-lines-kpi-actual"
            >
              {f.money(summary.totals.actualTotal, effectiveCurrency)}
            </dd>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiCommittedLabel')}</dt>
            <dd
              className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
              data-testid="budget-lines-kpi-committed"
            >
              {f.money(summary.totals.committedTotal, effectiveCurrency)}
            </dd>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiRemainingLabel')}</dt>
            <dd
              className={cn(
                'mt-0.5 text-sm font-semibold tabular-nums',
                remainingIsNegative ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="budget-lines-kpi-remaining"
            >
              {f.money(summary.totals.remainingTotal, effectiveCurrency)}
            </dd>
          </div>
          <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
            <dt className="text-xs text-muted-foreground">{t('kpiUntaggedLabel')}</dt>
            <dd
              className={cn(
                'mt-0.5 text-sm font-semibold tabular-nums',
                untaggedItemCount > 0 ? 'text-warning' : 'text-foreground',
              )}
              data-testid="budget-lines-kpi-untagged"
            >
              {f.money(summary.unallocated.totalExposureAmount, effectiveCurrency)}
            </dd>
            {untaggedItemCount > 0 && (
              <dd className="text-xs text-muted-foreground tabular-nums">
                {t('kpiUntaggedCount', { count: String(untaggedItemCount) })}
              </dd>
            )}
          </div>
        </dl>
      )}

      {(allLines.length > 0 ||
        categoryFilter !== '' ||
        statusFilter !== '' ||
        includeArchived ||
        summary !== undefined) && (
        <div className="flex flex-wrap items-center gap-2">
          {(allLines.length > 0 || categoryFilter !== '' || statusFilter !== '' || includeArchived) && (
            <>
              <NativeSelect
                aria-label={t('filterCategoryLabel')}
                value={categoryFilter}
                onChange={(e) =>
                  setCategoryFilter(e.target.value as '' | ProjectBudgetLineCategoryContract)
                }
                className="w-44 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
                data-testid="budget-lines-category-filter"
              >
                <NativeSelectOption value="">{t('filterAllCategories')}</NativeSelectOption>
                {PROJECT_BUDGET_LINE_CATEGORIES_CONTRACT.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>

              <NativeSelect
                aria-label={t('filterStatusLabel')}
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as '' | ProjectBudgetLineDisplayStatus)
                }
                className="w-44 text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
                data-testid="budget-lines-status-filter"
              >
                <NativeSelectOption value="">{t('filterAllStatuses')}</NativeSelectOption>
                {PROJECT_BUDGET_LINE_DISPLAY_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`statuses.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </>
          )}

          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
            <Checkbox
              checked={includeArchived}
              onCheckedChange={(c) => setIncludeArchived(c === true)}
              data-testid="budget-lines-include-archived-checkbox"
            />
            <span>{t('includeArchivedLabel')}</span>
          </label>
        </div>
      )}

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

      {varianceQuery.error && !summary ? (
        <ErrorText>
          <div
            className="flex flex-wrap items-center justify-between gap-2 text-xs"
            data-testid="budget-lines-error"
          >
            <span>
              {t('loadError')} {errorMessage(varianceQuery.error)}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 text-xs md:min-h-8"
              onClick={() => void varianceQuery.refetch()}
            >
              {t('retryBtn')}
            </Button>
          </div>
        </ErrorText>
      ) : varianceQuery.isPending && !summary ? (
        <RowsSkeleton rows={3} />
      ) : filteredLines.length === 0 ? (
        <p
          className="rounded-lg border border-border/60 bg-muted/10 p-4 text-xs text-muted-foreground"
          data-testid="budget-lines-empty"
        >
          {allLines.length === 0 ? t('emptyHint') : t('emptyFilterHint')}
        </p>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={tableTitleId}
          className="overflow-x-auto rounded-lg border border-border"
        >
          <Table className="text-xs" data-testid="budget-lines-table">
            <TableHeader className="bg-muted/40">
              <TableRow>
                <TableHead scope="col" className="min-w-48 px-3 py-2">
                  {t('columns.line')}
                </TableHead>
                <TableHead scope="col" className="px-3 py-2 text-right">
                  {t('kpiPlannedLabel')}
                </TableHead>
                <TableHead scope="col" className="px-3 py-2 text-right">
                  {t('kpiRevisedLabel')}
                </TableHead>
                <TableHead scope="col" className="px-3 py-2 text-right">
                  {t('kpiActualLabel')}
                </TableHead>
                <TableHead scope="col" className="px-3 py-2 text-right">
                  {t('kpiCommittedLabel')}
                </TableHead>
                <TableHead scope="col" className="px-3 py-2 text-right">
                  {t('kpiRemainingLabel')}
                </TableHead>
                <TableHead scope="col" className="min-w-36 px-3 py-2">
                  {t('columns.status')}
                </TableHead>
                {effectiveCanManage && (
                  <TableHead scope="col" className="px-3 py-2 text-right">
                    {t('columns.actions')}
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody className="tabular-nums">
              {filteredLines.map((line) => {
                const displayStatus = deriveBudgetLineDisplayStatus(line);
                const widthPct = budgetLineBarWidthPct(line.exposureUtilizationPct);
                const lineRemainingNeg = money(line.remainingAmount).isNegative();
                const reorderIdx = reorderableLines.findIndex((item) => item.id === line.id);

                return (
                  <TableRow
                    key={line.id}
                    className={cn(line.status === 'archived' && 'opacity-65')}
                    data-testid={`budget-line-row-${line.id}`}
                  >
                    <th scope="row" className="px-3 py-2.5 text-left font-normal">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="secondary"
                            className="h-5 px-1.5 font-mono text-xs"
                            data-testid={`budget-line-code-${line.id}`}
                          >
                            {line.code}
                          </Badge>
                          <span className="font-medium text-foreground">{line.name}</span>
                          {line.status === 'locked' && (
                            <Badge variant="outline" className="h-5 px-1.5 text-xs">
                              {t('lineStatuses.locked')}
                            </Badge>
                          )}
                          {line.status === 'archived' && (
                            <Badge variant="outline" className="h-5 px-1.5 text-xs">
                              {t('lineStatuses.archived')}
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <span>{t(`categories.${line.category}`)}</span>
                          {line.plannedQuantity !== null && line.plannedUnitRate !== null && (
                            <span>
                              · {line.plannedQuantity}
                              {line.unit ? ` ${line.unit}` : ''} x{' '}
                              {f.money(line.plannedUnitRate, line.currency)}
                            </span>
                          )}
                        </div>
                      </div>
                    </th>
                    <TableCell className="px-3 py-2.5 text-right text-muted-foreground">
                      {f.money(line.plannedAmount, line.currency)}
                    </TableCell>
                    <TableCell className="px-3 py-2.5 text-right font-medium text-foreground">
                      {f.money(line.revisedAmount, line.currency)}
                    </TableCell>
                    <TableCell className="px-3 py-2.5 text-right text-foreground">
                      {f.money(line.actualAmount, line.currency)}
                    </TableCell>
                    <TableCell className="px-3 py-2.5 text-right text-muted-foreground">
                      {f.money(line.committedAmount, line.currency)}
                    </TableCell>
                    <TableCell
                      className={cn(
                        'px-3 py-2.5 text-right font-medium',
                        lineRemainingNeg ? 'text-destructive' : 'text-foreground',
                      )}
                    >
                      {f.money(line.remainingAmount, line.currency)}
                    </TableCell>
                    <TableCell className="px-3 py-2.5">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-1.5">
                          <Badge
                            variant={displayStatusBadgeVariant(displayStatus)}
                            className="h-5 px-1.5 text-xs"
                            data-testid={`budget-line-status-${line.id}`}
                          >
                            {t(`statuses.${displayStatus}`)}
                          </Badge>
                          {line.exposureUtilizationPct !== null && (
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {line.exposureUtilizationPct}%
                            </span>
                          )}
                        </div>
                        <div
                          role="progressbar"
                          aria-label={t('progressAria', { code: line.code })}
                          aria-valuenow={Math.round(Number(widthPct))}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                        >
                          <div
                            className={cn('h-full rounded-full', displayStatusBarTone(displayStatus))}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                      </div>
                    </TableCell>
                    {effectiveCanManage && (
                      <TableCell className="px-3 py-2.5 text-right">
                        <div className="flex flex-wrap items-center justify-end gap-1">
                          {canReorderVisible && line.status !== 'archived' && (
                            <>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 px-2 text-xs md:min-h-8"
                                disabled={reorderIdx <= 0 || reorderMutation.isPending}
                                aria-label={t('moveUpAria', { code: line.code })}
                                onClick={() => handleMoveLine(line.id, -1)}
                                data-testid={`budget-line-move-up-${line.id}`}
                              >
                                {t('moveUpBtn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 px-2 text-xs md:min-h-8"
                                disabled={
                                  reorderIdx < 0 ||
                                  reorderIdx >= reorderableLines.length - 1 ||
                                  reorderMutation.isPending
                                }
                                aria-label={t('moveDownAria', { code: line.code })}
                                onClick={() => handleMoveLine(line.id, 1)}
                                data-testid={`budget-line-move-down-${line.id}`}
                              >
                                {t('moveDownBtn')}
                              </Button>
                            </>
                          )}
                          {line.status === 'active' && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 px-2.5 text-xs md:min-h-8"
                              onClick={() => {
                                setEditingLine(line);
                                setFormOpen(true);
                              }}
                              data-testid={`budget-line-edit-${line.id}`}
                            >
                              {t('editBtn')}
                            </Button>
                          )}
                          {line.status !== 'archived' && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="min-h-11 px-2 text-xs md:min-h-8"
                              disabled={updateLineMutation.isPending}
                              onClick={() => handleToggleLock(line)}
                              data-testid={`budget-line-lock-toggle-${line.id}`}
                            >
                              {line.status === 'locked' ? t('unlockBtn') : t('lockBtn')}
                            </Button>
                          )}
                          {line.status === 'archived' ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 px-2.5 text-xs md:min-h-8"
                              disabled={updateLineMutation.isPending}
                              onClick={() => handleRestoreLine(line)}
                              data-testid={`budget-line-restore-${line.id}`}
                            >
                              {t('restoreBtn')}
                            </Button>
                          ) : (
                            line.status === 'active' && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 px-2 text-xs text-destructive hover:text-destructive md:min-h-8"
                                disabled={updateLineMutation.isPending}
                                onClick={() => setArchivingLine(line)}
                                data-testid={`budget-line-archive-${line.id}`}
                              >
                                {t('archiveBtn')}
                              </Button>
                            )
                          )}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}

              {summary && (
                <TableRow className="bg-muted/20" data-testid="budget-lines-untagged-row">
                  <th scope="row" className="px-3 py-2 text-left font-medium text-muted-foreground">
                    {t('untaggedRowLabel')}
                  </th>
                  <TableCell className="px-3 py-2 text-right text-muted-foreground">-</TableCell>
                  <TableCell className="px-3 py-2 text-right text-muted-foreground">-</TableCell>
                  <TableCell className="px-3 py-2 text-right text-foreground">
                    {f.money(summary.unallocated.actualAmount, effectiveCurrency)}
                  </TableCell>
                  <TableCell className="px-3 py-2 text-right text-muted-foreground">
                    {f.money(summary.unallocated.committedAmount, effectiveCurrency)}
                  </TableCell>
                  <TableCell className="px-3 py-2 text-right text-muted-foreground">-</TableCell>
                  <TableCell className="px-3 py-2 text-muted-foreground">
                    {untaggedItemCount > 0
                      ? t('kpiUntaggedCount', { count: String(untaggedItemCount) })
                      : '-'}
                  </TableCell>
                  {effectiveCanManage && <TableCell className="px-3 py-2" />}
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      )}

      {effectiveCanManage && (
        <>
          <ProjectBudgetLineFormDialog
            open={formOpen}
            onOpenChange={(next) => {
              setFormOpen(next);
              if (!next) setEditingLine(null);
            }}
            projectId={projectId}
            projectCurrency={effectiveCurrency}
            editingLine={editingLine}
          />

          <ProjectBudgetLineImportDialog
            open={importOpen}
            onOpenChange={(next) => {
              setImportOpen(next);
              if (!next) setImportSeedRows(null);
            }}
            projectId={projectId}
            projectCurrency={effectiveCurrency}
            existingLines={reorderableLines}
            initialRows={importSeedRows}
          />

          <ProjectBudgetLineBatchAssignDialog
            open={batchAssignOpen}
            onOpenChange={(next) => {
              setBatchAssignOpen(next);
              if (!next) setBatchAssignSuggestions(null);
            }}
            projectId={projectId}
            projectCurrency={effectiveCurrency}
            budgetLines={allLines}
            initialSuggestions={batchAssignSuggestions}
          />

          <ConfirmDialog
            open={archivingLine !== null}
            onOpenChange={(next) => {
              if (!next) setArchivingLine(null);
            }}
            title={
              archivingLine
                ? t('archiveConfirmTitle', { code: archivingLine.code })
                : t('archiveBtn')
            }
            description={t('archiveConfirmDesc')}
            confirm={t('archiveBtn')}
            destructive
            disabled={updateLineMutation.isPending}
            onConfirm={handleConfirmArchive}
          />
        </>
      )}
    </Card>
  );
}
