// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 2 (#12614): Site Material Delivery Receipts & BOQ Consumption Studio.
// Mounted in the manager-only `material-receipts` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Features 4-KPI decimal.js summary strip, reserved Wave 41B Slice 3 advisorSlot,
// BOQ consumption variance cards with over-budget badges, status + BOQ + search filters,
// keyset pagination with request-generation fencing, Daily Site Log evidence picker,
// human-approved Approve/Reject decision flow with archived-BOQ & zero-total expense guard,
// optimistic concurrency (`expectedUpdatedAt`) with explicit "Reload latest" recovery, and read-only archived mode.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_MATERIAL_RECEIPT_EDITABLE_STATUSES,
  PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX,
  PROJECT_MATERIAL_RECEIPT_NOTES_MAX,
  PROJECT_MATERIAL_RECEIPT_NUMBER_MAX,
  PROJECT_MATERIAL_RECEIPT_SEARCH_MAX,
  PROJECT_MATERIAL_RECEIPT_STATUSES_CONTRACT,
  PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX,
  PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX,
  PROJECT_MATERIAL_RECEIPT_UNIT_MAX,
  PROJECT_SITE_LOG_LIST_LIMIT_MAX,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectMaterialReceiptCurrencyContract,
  type ProjectMaterialReceiptDetail,
  type ProjectMaterialReceiptEditableStatus,
  type ProjectMaterialReceiptItem,
  type ProjectMaterialReceiptListCursor,
  type ProjectMaterialReceiptListResult,
  type ProjectMaterialReceiptStatusContract,
  type ProjectMaterialReceiptSummary,
  type ProjectSiteLogItem,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import {
  PROJECT_MATERIAL_RECEIPT_DEFAULT_LIMIT,
  boqUtilizationBarPct,
  canDecideMaterialReceipt,
  canDeleteMaterialReceipt,
  canEditMaterialReceipt,
  canMutateMaterialReceipts,
  canRecordExpenseOnMaterialApproval,
  computeMaterialReceiptPreview,
  createMaterialReceiptRequestFence,
  formatMaterialAmount,
  isBoqVarianceNegative,
  isMaterialReceiptArchivedBoqError,
  isMaterialReceiptBudgetLineArchived,
  isMaterialReceiptLocked,
  isMaterialReceiptLockedError,
  isMaterialReceiptStaleError,
  isPositiveDecimalAmount,
  listProjectMaterialReceipts,
  materialReceiptStatusBadgeVariant,
  resolveMaterialReceiptProjectCurrency,
  toInputMaterialAmountString,
  toInputQuantityString,
  type ProjectMaterialReceiptsRpcClient,
} from '../../lib/project-material-receipts.ts';
import { createTimeEntryIdempotencyTracker } from '../../lib/projects-time.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectMaterialReceiptsAdvisorSlotContext {
  projectId: string;
  selectedReceiptId: string | null;
  selectedReceiptLabel: string | null;
  selectedReceiptLoading: boolean;
  selectedReceipt: ProjectMaterialReceiptDetail | null;
  summary: ProjectMaterialReceiptSummary | null;
  onReload: () => void;
}

export interface ProjectMaterialReceiptsPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  projectCurrency?: ProjectBudgetCurrency | null | undefined;
  canManage: boolean;
  onOpenTimeTab?: (() => void) | undefined;
  onOpenSiteLogsTab?: (() => void) | undefined;
  advisorSlot?:
    | ReactNode
    | ((ctx: ProjectMaterialReceiptsAdvisorSlotContext) => ReactNode)
    | undefined;
  /** Deterministic test/SSR overrides. */
  initialListData?: ProjectMaterialReceiptListResult | undefined;
  initialDetailData?: ProjectMaterialReceiptDetail | undefined;
  initialBudgetLines?: readonly ProjectBudgetLine[] | undefined;
  initialSiteLogs?: readonly ProjectSiteLogItem[] | undefined;
  rpcClient?: ProjectMaterialReceiptsRpcClient | undefined;
  searchDebounceMs?: number | undefined;
}

const STATUS_FILTERS: ReadonlyArray<'all' | ProjectMaterialReceiptStatusContract> = [
  'all',
  ...PROJECT_MATERIAL_RECEIPT_STATUSES_CONTRACT,
];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatVietnamIsoDate(
  iso: string | null | undefined,
  formatDate: (d: string) => string,
): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

// ---------------------------------------------------------------------------
// Create / Edit Material Delivery Receipt Dialog
// ---------------------------------------------------------------------------

interface MaterialReceiptFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  currency: ProjectMaterialReceiptCurrencyContract;
  receipt: ProjectMaterialReceiptItem | null;
  budgetLines: readonly ProjectBudgetLine[];
  siteLogs: readonly ProjectSiteLogItem[];
  hasInitialSiteLogs: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (receipt: ProjectMaterialReceiptItem, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function MaterialReceiptFormDialog({
  mode,
  projectId,
  currency,
  receipt,
  budgetLines,
  siteLogs,
  hasInitialSiteLogs,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: MaterialReceiptFormDialogProps) {
  const t = useTranslations('projects.materialReceipts');
  const tc = useTranslations('common');
  const f = useFormat();

  const materialNameId = useId();
  const unitId = useId();
  const quantityId = useId();
  const unitCostId = useId();
  const deliveryDateId = useId();
  const receiptNumberId = useId();
  const statusId = useId();
  const supplierNameId = useId();
  const supplierContactId = useId();
  const budgetLineId = useId();
  const siteLogId = useId();
  const notesId = useId();

  const [materialName, setMaterialName] = useState('');
  const [unit, setUnit] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unitCost, setUnitCost] = useState('');
  const [deliveryDate, setDeliveryDate] = useState(() => vietnamToday(new Date()));
  const [receiptNumber, setReceiptNumber] = useState('');
  const [status, setStatus] = useState<ProjectMaterialReceiptEditableStatus>('submitted');
  const [supplierName, setSupplierName] = useState('');
  const [supplierContact, setSupplierContact] = useState('');
  const [selectedBudgetLineId, setSelectedBudgetLineId] = useState('');
  const [selectedSiteLogId, setSelectedSiteLogId] = useState('');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [conflictNeedsReceiptReload, setConflictNeedsReceiptReload] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  const initKeyRef = useRef<string | null>(null);
  const createIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());
  const createPayloadSignatureRef = useRef<string | null>(null);
  const siteLogSnapshotRef = useRef<Map<string, ProjectSiteLogItem>>(new Map());

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      createIdempotencyRef.current.rotate();
      createPayloadSignatureRef.current = null;
      return;
    }
    const entityKey = `${mode}:${receipt?.id ?? 'new'}`;
    const currentUpdatedAt = receipt?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    if (mode === 'edit' && receipt && waitingReload && isMaterialReceiptLocked(receipt)) {
      setWaitingReload(false);
      toast(t('errors.receiptLocked'), 'error');
      onOpenChange(false);
      return;
    }

    initKeyRef.current = entityKey;
    createIdempotencyRef.current.rotate();
    createPayloadSignatureRef.current = null;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && receipt) {
      setMaterialName(receipt.materialName);
      setUnit(receipt.unit);
      setQuantity(toInputQuantityString(receipt.quantity));
      setUnitCost(toInputMaterialAmountString(receipt.unitCost, receipt.currency));
      setDeliveryDate(receipt.deliveryDate);
      setReceiptNumber(receipt.receiptNumber);
      setStatus(receipt.status === 'submitted' ? 'submitted' : 'draft');
      setSupplierName(receipt.supplierName);
      setSupplierContact(receipt.supplierContact);
      setSelectedBudgetLineId(receipt.budgetLineId ?? '');
      setSelectedSiteLogId(receipt.siteLogId ?? '');
      setNotes(receipt.notes);
    } else {
      setMaterialName('');
      setUnit('');
      setQuantity('');
      setUnitCost('');
      setDeliveryDate(vietnamToday(new Date()));
      setReceiptNumber('');
      setStatus('submitted');
      setSupplierName('');
      setSupplierContact('');
      setSelectedBudgetLineId('');
      setSelectedSiteLogId('');
      setNotes('');
    }
    setFormError(null);
    setStaleConflict(false);
    setConflictNeedsReceiptReload(false);
  }, [open, mode, receipt, waitingReload, snapshotUpdatedAt, onOpenChange, t]);

  const validDeliveryDate = ISO_DATE_RE.test(deliveryDate.trim()) ? deliveryDate.trim() : undefined;

  const dateSiteLogsQuery = useQuery({
    ...orpc.projects.siteLogs.list.queryOptions({
      input: {
        projectId,
        ...(validDeliveryDate ? { fromDate: validDeliveryDate, toDate: validDeliveryDate } : {}),
        limit: PROJECT_SITE_LOG_LIST_LIMIT_MAX,
      },
    }),
    enabled: open && !hasInitialSiteLogs && Boolean(projectId) && Boolean(validDeliveryDate),
    staleTime: 30_000,
    retry: false,
  });

  const mergedSiteLogs = useMemo<readonly ProjectSiteLogItem[]>(() => {
    const datedItems = dateSiteLogsQuery.data?.items ?? [];
    if (datedItems.length === 0) return siteLogs;
    const seen = new Set(datedItems.map((log) => log.id));
    const combined: ProjectSiteLogItem[] = [...datedItems];
    for (const log of siteLogs) {
      if (!seen.has(log.id)) {
        seen.add(log.id);
        combined.push(log);
      }
    }
    return combined;
  }, [dateSiteLogsQuery.data?.items, siteLogs]);

  // Cache seen site logs so changing deliveryDate never leaves a selected siteLogId hidden
  useEffect(() => {
    for (const log of mergedSiteLogs) {
      siteLogSnapshotRef.current.set(log.id, log);
    }
  }, [mergedSiteLogs]);

  // If a chosen BOQ line becomes archived after Reload latest (outside an unchanged edit-mode link),
  // clear it so the dropdown and submitted payload stay in sync.
  useEffect(() => {
    if (!open || !selectedBudgetLineId) return;
    const isUnchangedEditLink =
      mode === 'edit' && receipt?.budgetLineId === selectedBudgetLineId;
    if (isUnchangedEditLink) return;
    const matched = budgetLines.find((line) => line.id === selectedBudgetLineId);
    if (matched && matched.status === 'archived') {
      setSelectedBudgetLineId('');
    }
  }, [open, mode, receipt?.budgetLineId, selectedBudgetLineId, budgetLines]);

  const budgetLineOptions = useMemo(() => {
    const active = budgetLines.filter((line) => line.status !== 'archived');
    const options: Array<{ id: string; label: string }> = active.map((line) => ({
      id: line.id,
      label: `${line.code} - ${line.name}`,
    }));
    const ensureSelectedId =
      selectedBudgetLineId || (mode === 'edit' ? (receipt?.budgetLineId ?? '') : '');
    if (ensureSelectedId && !options.some((opt) => opt.id === ensureSelectedId)) {
      const matched = budgetLines.find((line) => line.id === ensureSelectedId);
      if (matched) {
        options.push({
          id: matched.id,
          label:
            matched.status === 'archived'
              ? t('form.archivedBudgetLineOption', { code: matched.code, name: matched.name })
              : `${matched.code} - ${matched.name}`,
        });
      } else if (
        mode === 'edit' &&
        receipt?.budgetLineId === ensureSelectedId &&
        receipt.budgetLineCode
      ) {
        options.push({
          id: ensureSelectedId,
          label:
            receipt.budgetLineStatus === 'archived'
              ? t('form.archivedBudgetLineOption', {
                  code: receipt.budgetLineCode,
                  name: receipt.budgetLineName ?? '',
                })
              : `${receipt.budgetLineCode} - ${receipt.budgetLineName ?? ''}`,
        });
      } else {
        options.push({
          id: ensureSelectedId,
          label: t('form.archivedBudgetLineFallbackOption'),
        });
      }
    }
    return options;
  }, [budgetLines, selectedBudgetLineId, mode, receipt, t]);

  const siteLogFallbackOption = useMemo(() => {
    if (!selectedSiteLogId) return null;
    if (mergedSiteLogs.some((log) => log.id === selectedSiteLogId)) return null;
    const cached = siteLogSnapshotRef.current.get(selectedSiteLogId);
    if (cached) {
      return {
        id: cached.id,
        label: t('form.siteLogOption', {
          date: f.date(cached.logDate),
          title: cached.title,
          photos: String(cached.photos.length),
        }),
      };
    }
    if (mode === 'edit' && receipt?.siteLogId === selectedSiteLogId) {
      return {
        id: selectedSiteLogId,
        label: t('form.siteLogFallbackOption', {
          date: receipt.siteLogDate ? f.date(receipt.siteLogDate) : '',
          title: receipt.siteLogTitle ?? selectedSiteLogId,
        }),
      };
    }
    return {
      id: selectedSiteLogId,
      label: t('form.siteLogFallbackOption', {
        date: '',
        title: selectedSiteLogId,
      }),
    };
  }, [selectedSiteLogId, mergedSiteLogs, mode, receipt, f, t]);

  const activeCurrency = mode === 'edit' && receipt ? receipt.currency : currency;

  const preview = useMemo(
    () =>
      computeMaterialReceiptPreview({
        quantity,
        unitCost,
        currency: activeCurrency,
      }),
    [quantity, unitCost, activeCurrency],
  );

  const createMutation = useMutation(
    orpc.projects.materialReceipts.create.mutationOptions({
      onSuccess: (res) => {
        createIdempotencyRef.current.rotate();
        createPayloadSignatureRef.current = null;
        toast(t('toasts.receiptCreated'), 'success');
        onSaved(res.receipt, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isMaterialReceiptArchivedBoqError(err)) {
          toast(t('errors.budgetLineArchived'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(false);
          setFormError(t('errors.budgetLineArchived'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.materialReceipts.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.receiptUpdated'), 'success');
        onSaved(res.receipt, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isMaterialReceiptStaleError(err)) {
          toast(t('errors.receiptStale'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(true);
          setFormError(t('errors.receiptStale'));
          return;
        }
        if (isMaterialReceiptArchivedBoqError(err)) {
          toast(t('errors.budgetLineArchived'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(false);
          setFormError(t('errors.budgetLineArchived'));
          return;
        }
        if (isMaterialReceiptLockedError(err)) {
          toast(t('errors.receiptLocked'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(true);
          setFormError(t('errors.receiptLocked'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setStaleConflict(false);

    const trimmedMaterial = materialName.trim();
    const trimmedUnit = unit.trim();
    if (!trimmedMaterial) {
      setFormError(t('errors.materialNameRequired'));
      return;
    }
    if (!trimmedUnit) {
      setFormError(t('errors.unitRequired'));
      return;
    }

    if (!preview.ok) {
      if (preview.reason === 'invalidQuantity') {
        setFormError(t('errors.quantityInvalid'));
      } else if (preview.reason === 'invalidUnitCost') {
        setFormError(t('errors.unitCostInvalid'));
      } else {
        setFormError(t('errors.totalOverflow'));
      }
      return;
    }

    const trimmedDate = deliveryDate.trim();
    if (!ISO_DATE_RE.test(trimmedDate)) {
      setFormError(t('errors.deliveryDateRequired'));
      return;
    }

    const nextBudgetLineId = selectedBudgetLineId.trim() || null;
    const nextSiteLogId = selectedSiteLogId.trim() || null;

    if (mode === 'create') {
      const payload = {
        projectId,
        budgetLineId: nextBudgetLineId,
        siteLogId: nextSiteLogId,
        receiptNumber: receiptNumber.trim(),
        materialName: trimmedMaterial,
        unit: trimmedUnit,
        quantity: preview.quantity,
        unitCost: preview.unitCost,
        currency: activeCurrency,
        supplierName: supplierName.trim(),
        supplierContact: supplierContact.trim(),
        deliveryDate: trimmedDate,
        status,
        notes: notes.trim(),
      };
      const signature = JSON.stringify(payload);
      if (createPayloadSignatureRef.current !== signature) {
        createIdempotencyRef.current.rotate();
        createPayloadSignatureRef.current = signature;
      }
      createMutation.mutate({
        ...payload,
        idempotencyKey: createIdempotencyRef.current.current(),
      });
    } else if (receipt) {
      // Omit unchanged budgetLineId so editing notes/qty on a receipt whose BOQ line was
      // archived later does not trigger PROJECT_BUDGET_LINE_ARCHIVED unexpectedly.
      const budgetLineChanged = nextBudgetLineId !== receipt.budgetLineId;
      const siteLogChanged = nextSiteLogId !== receipt.siteLogId;
      updateMutation.mutate({
        projectId,
        receiptId: receipt.id,
        expectedUpdatedAt: expectedUpdatedAt || receipt.updatedAt,
        ...(budgetLineChanged ? { budgetLineId: nextBudgetLineId } : {}),
        ...(siteLogChanged ? { siteLogId: nextSiteLogId } : {}),
        receiptNumber: receiptNumber.trim(),
        materialName: trimmedMaterial,
        unit: trimmedUnit,
        quantity: preview.quantity,
        unitCost: preview.unitCost,
        supplierName: supplierName.trim(),
        supplierContact: supplierContact.trim(),
        deliveryDate: trimmedDate,
        status,
        notes: notes.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="material-receipt-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('form.createTitle') : t('form.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('form.createDescription') : t('form.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="material-receipt-form-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    if (conflictNeedsReceiptReload) {
                      setWaitingReload(true);
                    }
                    onReloadLatest();
                    setStaleConflict(false);
                    setConflictNeedsReceiptReload(false);
                    setFormError(null);
                  }}
                  data-testid="material-receipt-form-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="material-receipt-form-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={materialNameId}>{t('form.materialNameLabel')}</Label>
              <Input
                id={materialNameId}
                required
                maxLength={PROJECT_MATERIAL_RECEIPT_MATERIAL_NAME_MAX}
                value={materialName}
                placeholder={t('form.materialNamePlaceholder')}
                onChange={(e) => setMaterialName(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-material-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={unitId}>{t('form.unitLabel')}</Label>
              <Input
                id={unitId}
                required
                maxLength={PROJECT_MATERIAL_RECEIPT_UNIT_MAX}
                value={unit}
                placeholder={t('form.unitPlaceholder')}
                onChange={(e) => setUnit(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-unit"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={quantityId}>{t('form.quantityLabel')}</Label>
              <Input
                id={quantityId}
                type="text"
                inputMode="decimal"
                required
                value={quantity}
                placeholder={t('form.quantityPlaceholder')}
                onChange={(e) => setQuantity(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="material-receipt-form-quantity"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={unitCostId}>
                {t('form.unitCostLabel', { currency: activeCurrency })}
              </Label>
              <Input
                id={unitCostId}
                type="text"
                inputMode="decimal"
                required
                value={unitCost}
                placeholder={t('form.unitCostPlaceholder')}
                onChange={(e) => setUnitCost(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="material-receipt-form-unit-cost"
              />
            </div>
          </div>

          {preview.ok && (
            <div
              className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="material-receipt-form-preview"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">{t('form.previewTitle')}</p>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t('form.previewFormula', {
                    qty: f.decimal(preview.quantity, 4),
                    unit: unit.trim() || '-',
                    unitCost: formatMaterialAmount(preview.unitCost, activeCurrency, f.money),
                  })}
                </span>
              </div>
              <p
                className="text-base font-semibold tabular-nums text-primary"
                data-testid="material-receipt-form-preview-total"
              >
                {formatMaterialAmount(preview.totalAmount, activeCurrency, f.money)}
              </p>
              {preview.isZeroTotal && (
                <p className="text-xs text-muted-foreground">{t('form.previewZeroTotalHint')}</p>
              )}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={deliveryDateId}>{t('form.deliveryDateLabel')}</Label>
              <Input
                id={deliveryDateId}
                type="date"
                required
                value={deliveryDate}
                onChange={(e) => setDeliveryDate(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-delivery-date"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={receiptNumberId}>{t('form.receiptNumberLabel')}</Label>
              <Input
                id={receiptNumberId}
                maxLength={PROJECT_MATERIAL_RECEIPT_NUMBER_MAX}
                value={receiptNumber}
                placeholder={t('form.receiptNumberPlaceholder')}
                onChange={(e) => setReceiptNumber(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-receipt-number"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={statusId}>{t('form.statusLabel')}</Label>
              <NativeSelect
                id={statusId}
                value={status}
                onChange={(e) => setStatus(e.target.value as ProjectMaterialReceiptEditableStatus)}
                className="w-full [&>select]:min-h-11"
                data-testid="material-receipt-form-status"
              >
                {PROJECT_MATERIAL_RECEIPT_EDITABLE_STATUSES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {t(`status.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={supplierNameId}>{t('form.supplierNameLabel')}</Label>
              <Input
                id={supplierNameId}
                maxLength={PROJECT_MATERIAL_RECEIPT_SUPPLIER_NAME_MAX}
                value={supplierName}
                placeholder={t('form.supplierNamePlaceholder')}
                onChange={(e) => setSupplierName(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-supplier-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={supplierContactId}>{t('form.supplierContactLabel')}</Label>
              <Input
                id={supplierContactId}
                maxLength={PROJECT_MATERIAL_RECEIPT_SUPPLIER_CONTACT_MAX}
                value={supplierContact}
                placeholder={t('form.supplierContactPlaceholder')}
                onChange={(e) => setSupplierContact(e.target.value)}
                className="min-h-11"
                data-testid="material-receipt-form-supplier-contact"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={budgetLineId}>{t('form.budgetLineLabel')}</Label>
              <NativeSelect
                id={budgetLineId}
                value={selectedBudgetLineId}
                onChange={(e) => setSelectedBudgetLineId(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="material-receipt-form-budget-line"
              >
                <NativeSelectOption value="">{t('form.noBudgetLine')}</NativeSelectOption>
                {budgetLineOptions.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={siteLogId}>{t('form.siteLogLabel')}</Label>
              <NativeSelect
                id={siteLogId}
                value={selectedSiteLogId}
                onChange={(e) => setSelectedSiteLogId(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="material-receipt-form-site-log"
              >
                <NativeSelectOption value="">{t('form.noSiteLogOption')}</NativeSelectOption>
                {siteLogFallbackOption && (
                  <NativeSelectOption value={siteLogFallbackOption.id}>
                    {siteLogFallbackOption.label}
                  </NativeSelectOption>
                )}
                {mergedSiteLogs.map((log) => (
                  <NativeSelectOption key={log.id} value={log.id}>
                    {t('form.siteLogOption', {
                      date: f.date(log.logDate),
                      title: log.title,
                      photos: String(log.photos.length),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={notesId}>{t('form.notesLabel')}</Label>
            <Textarea
              id={notesId}
              rows={3}
              maxLength={PROJECT_MATERIAL_RECEIPT_NOTES_MAX}
              value={notes}
              placeholder={t('form.notesPlaceholder')}
              onChange={(e) => setNotes(e.target.value)}
              data-testid="material-receipt-form-notes"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={busy}
              disabled={busy}
              data-testid="material-receipt-form-submit"
            >
              {mode === 'create' ? t('actions.create') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Human-Approved Decide Material Receipt Dialog (Approve / Reject)
// ---------------------------------------------------------------------------

interface MaterialReceiptDecideDialogProps {
  projectId: string;
  receipt: ProjectMaterialReceiptItem | null;
  budgetLines: readonly ProjectBudgetLine[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDecided: (decidedReceipt: ProjectMaterialReceiptItem, expenseCreated: boolean) => void;
  onReloadLatest: () => void;
}

function MaterialReceiptDecideDialog({
  projectId,
  receipt,
  budgetLines,
  open,
  onOpenChange,
  onDecided,
  onReloadLatest,
}: MaterialReceiptDecideDialogProps) {
  const t = useTranslations('projects.materialReceipts');
  const tc = useTranslations('common');
  const f = useFormat();

  const recordExpenseId = useId();
  const incurredOnId = useId();
  const billableId = useId();
  const notesInputId = useId();

  const [decision, setDecision] = useState<'approve' | 'reject'>('approve');
  const [recordExpense, setRecordExpense] = useState(true);
  const [incurredOn, setIncurredOn] = useState(() => vietnamToday(new Date()));
  const [billable, setBillable] = useState(false);
  const [decisionNotes, setDecisionNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [conflictNeedsReceiptReload, setConflictNeedsReceiptReload] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  const initKeyRef = useRef<string | null>(null);

  const expenseGuard = useMemo(
    () =>
      receipt
        ? canRecordExpenseOnMaterialApproval(receipt, budgetLines)
        : ({ allowed: false, reason: 'zeroTotal' } as const),
    [receipt, budgetLines],
  );

  useEffect(() => {
    if (!open || !receipt) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const shouldInit =
      initKeyRef.current !== receipt.id ||
      (waitingReload && receipt.updatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    if (waitingReload && isMaterialReceiptLocked(receipt)) {
      setWaitingReload(false);
      toast(t('errors.receiptLocked'), 'error');
      onOpenChange(false);
      return;
    }

    initKeyRef.current = receipt.id;
    setSnapshotUpdatedAt(receipt.updatedAt);
    setExpectedUpdatedAt(receipt.updatedAt);
    setWaitingReload(false);

    setDecision('approve');
    setRecordExpense(canRecordExpenseOnMaterialApproval(receipt, budgetLines).allowed);
    setIncurredOn(receipt.deliveryDate || vietnamToday(new Date()));
    setBillable(false);
    setDecisionNotes(receipt.notes);
    setFormError(null);
    setStaleConflict(false);
    setConflictNeedsReceiptReload(false);
  }, [open, receipt, budgetLines, waitingReload, snapshotUpdatedAt, onOpenChange, t]);

  const decideMutation = useMutation(
    orpc.projects.materialReceipts.decide.mutationOptions({
      onSuccess: (res, variables) => {
        if (variables.decision === 'reject') {
          toast(t('toasts.receiptRejected'), 'success');
        } else if (res.expenseId) {
          toast(t('toasts.receiptApprovedWithExpense'), 'success');
        } else {
          toast(t('toasts.receiptApproved'), 'success');
        }
        onDecided(res.receipt, Boolean(res.expenseId));
        onOpenChange(false);
      },
      onError: (err) => {
        if (isMaterialReceiptStaleError(err)) {
          toast(t('errors.receiptStale'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(true);
          setFormError(t('errors.receiptStale'));
          return;
        }
        if (isMaterialReceiptArchivedBoqError(err)) {
          toast(t('errors.budgetLineArchived'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(false);
          setFormError(t('errors.budgetLineArchived'));
          return;
        }
        if (isMaterialReceiptLockedError(err)) {
          toast(t('errors.receiptLocked'), 'error');
          setStaleConflict(true);
          setConflictNeedsReceiptReload(true);
          setFormError(t('errors.receiptLocked'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = decideMutation.isPending;
  const effectiveRecordExpense = decision === 'approve' && expenseGuard.allowed && recordExpense;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!receipt) return;
    setFormError(null);
    setStaleConflict(false);

    if (decision === 'reject') {
      decideMutation.mutate({
        projectId,
        receiptId: receipt.id,
        expectedUpdatedAt: expectedUpdatedAt || receipt.updatedAt,
        decision: 'reject',
        recordExpense: false,
        billable: false,
        notes: decisionNotes.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    decideMutation.mutate({
      projectId,
      receiptId: receipt.id,
      expectedUpdatedAt: expectedUpdatedAt || receipt.updatedAt,
      decision: 'approve',
      recordExpense: effectiveRecordExpense,
      billable: effectiveRecordExpense && billable,
      ...(effectiveRecordExpense && ISO_DATE_RE.test(incurredOn) ? { incurredOn } : {}),
      notes: decisionNotes.trim(),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="material-receipt-decide-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('decideDialog.title')}</DialogTitle>
          <DialogDescription>{t('decideDialog.description')}</DialogDescription>
        </DialogHeader>

        {receipt && (
          <form onSubmit={handleSubmit} className="space-y-4">
            {staleConflict ? (
              <Alert variant="destructive" data-testid="material-receipt-decide-stale-alert">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{formError}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    onClick={() => {
                      if (conflictNeedsReceiptReload) {
                        setWaitingReload(true);
                      }
                      onReloadLatest();
                      setStaleConflict(false);
                      setConflictNeedsReceiptReload(false);
                      setFormError(null);
                    }}
                    data-testid="material-receipt-decide-reload-btn"
                  >
                    {t('actions.refreshLatest')}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : formError ? (
              <div data-testid="material-receipt-decide-error">
                <ErrorText>{formError}</ErrorText>
              </div>
            ) : null}

            {/* Frozen receipt snapshot */}
            <div
              className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3.5"
              data-testid="material-receipt-decide-snapshot"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">
                  {t('decideDialog.snapshotTitle')}
                </p>
                {receipt.receiptNumber && (
                  <span className="font-mono text-xs text-muted-foreground">
                    {receipt.receiptNumber}
                  </span>
                )}
              </div>

              <p className="text-sm font-semibold text-foreground">{receipt.materialName}</p>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">{t('detail.quantityLabel')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground">
                    {`${f.decimal(receipt.quantity, 4)} ${receipt.unit}`}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('detail.unitCostLabel')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground">
                    {formatMaterialAmount(receipt.unitCost, receipt.currency, f.money)}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('detail.totalAmountLabel')}</dt>
                  <dd
                    className="font-semibold tabular-nums text-primary"
                    data-testid="material-receipt-decide-total"
                  >
                    {formatMaterialAmount(receipt.totalAmount, receipt.currency, f.money)}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('detail.deliveryDateLabel')}</dt>
                  <dd className="font-medium tabular-nums text-foreground">
                    {f.date(receipt.deliveryDate)}
                  </dd>
                </div>
              </dl>

              <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2 text-xs">
                {receipt.budgetLineCode ? (
                  <Badge variant="secondary">
                    {`${receipt.budgetLineCode} - ${receipt.budgetLineName ?? ''}`}
                  </Badge>
                ) : (
                  <span className="text-muted-foreground">{t('detail.noBoqLinked')}</span>
                )}
                {isMaterialReceiptBudgetLineArchived(receipt, budgetLines) && (
                  <Badge variant="destructive">{t('detail.archivedBoqBadge')}</Badge>
                )}
                {receipt.siteLogId && receipt.siteLogTitle ? (
                  <Badge variant="outline" className="gap-1 font-normal">
                    <ProjectIcon name="calendar" className="size-3" />
                    <span>
                      {t('detail.siteLogEvidence', {
                        date: receipt.siteLogDate ? f.date(receipt.siteLogDate) : '',
                        title: receipt.siteLogTitle,
                      })}
                    </span>
                  </Badge>
                ) : null}
              </div>
            </div>

            {/* Decision mode toggle */}
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-foreground">{t('decideDialog.modeLabel')}</p>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={decision === 'approve' ? 'default' : 'outline'}
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => {
                    setDecision('approve');
                    setFormError(null);
                  }}
                  data-testid="material-receipt-decide-mode-approve"
                >
                  <ProjectIcon name="check" />
                  <span>{t('decideDialog.approveTab')}</span>
                </Button>
                <Button
                  type="button"
                  variant={decision === 'reject' ? 'destructive' : 'outline'}
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => {
                    setDecision('reject');
                    setFormError(null);
                  }}
                  data-testid="material-receipt-decide-mode-reject"
                >
                  <ProjectIcon name="remove" />
                  <span>{t('decideDialog.rejectTab')}</span>
                </Button>
              </div>
            </div>

            {decision === 'approve' ? (
              <div className="space-y-3 rounded-lg border border-border bg-card p-3.5">
                <div className="flex min-h-11 items-start gap-2.5">
                  <Checkbox
                    id={recordExpenseId}
                    checked={effectiveRecordExpense}
                    disabled={!expenseGuard.allowed || busy}
                    onCheckedChange={(checked) => setRecordExpense(Boolean(checked))}
                    className="mt-0.5"
                    data-testid="material-receipt-decide-record-expense"
                  />
                  <div className="space-y-1">
                    <Label htmlFor={recordExpenseId} className="cursor-pointer text-sm font-medium">
                      {t('decideDialog.recordExpenseLabel')}
                    </Label>
                    {!expenseGuard.allowed ? (
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="material-receipt-decide-expense-disabled-reason"
                      >
                        {expenseGuard.reason === 'archivedBudgetLine'
                          ? t('decideDialog.recordExpenseArchivedBoqHint')
                          : t('decideDialog.recordExpenseZeroTotalHint')}
                      </p>
                    ) : null}
                  </div>
                </div>

                {effectiveRecordExpense && (
                  <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={incurredOnId}>{t('decideDialog.incurredOnLabel')}</Label>
                      <Input
                        id={incurredOnId}
                        type="date"
                        value={incurredOn}
                        onChange={(e) => setIncurredOn(e.target.value)}
                        className="min-h-11"
                        data-testid="material-receipt-decide-incurred-on"
                      />
                    </div>
                    <div className="flex min-h-11 items-center gap-2.5 pt-4">
                      <Checkbox
                        id={billableId}
                        checked={billable}
                        disabled={busy}
                        onCheckedChange={(checked) => setBillable(Boolean(checked))}
                        data-testid="material-receipt-decide-billable"
                      />
                      <Label htmlFor={billableId} className="cursor-pointer text-xs">
                        {t('decideDialog.billableLabel')}
                      </Label>
                    </div>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">
                  {t('decideDialog.freezeNoticeHelp')}
                </p>
              </div>
            ) : (
              <Alert>
                <AlertDescription className="text-xs">
                  {t('decideDialog.rejectHint')}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={notesInputId}>{t('decideDialog.notesLabel')}</Label>
              <Textarea
                id={notesInputId}
                rows={2}
                maxLength={PROJECT_MATERIAL_RECEIPT_NOTES_MAX}
                value={decisionNotes}
                placeholder={t('decideDialog.notesPlaceholder')}
                onChange={(e) => setDecisionNotes(e.target.value)}
                data-testid="material-receipt-decide-notes"
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
                disabled={busy}
              >
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                variant={decision === 'reject' ? 'destructive' : 'default'}
                className="min-h-11"
                loading={busy}
                disabled={busy}
                data-testid="material-receipt-decide-submit"
              >
                {decision === 'reject' ? t('actions.confirmReject') : t('actions.confirmApprove')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Panel: ProjectMaterialReceiptsPanel
// ---------------------------------------------------------------------------

export function ProjectMaterialReceiptsPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  projectCurrency,
  canManage,
  onOpenTimeTab,
  onOpenSiteLogsTab,
  advisorSlot,
  initialListData,
  initialDetailData,
  initialBudgetLines,
  initialSiteLogs,
  rpcClient,
  searchDebounceMs = 150,
}: ProjectMaterialReceiptsPanelProps) {
  const t = useTranslations('projects.materialReceipts');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();

  const statusFilterId = useId();
  const budgetLineFilterId = useId();
  const searchFilterId = useId();

  const [statusFilter, setStatusFilter] = useState<'all' | ProjectMaterialReceiptStatusContract>(
    'all',
  );
  const [budgetLineFilter, setBudgetLineFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [extraItems, setExtraItems] = useState<ProjectMaterialReceiptItem[]>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<
    ProjectMaterialReceiptListCursor | null | undefined
  >(undefined);
  const [loadMoreBusy, setLoadMoreBusy] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [selectedReceiptId, setSelectedReceiptId] = useState<string>(
    () => initialDetailData?.receipt.id ?? initialListData?.items[0]?.id ?? '',
  );
  const [recentSavedReceipt, setRecentSavedReceipt] = useState<ProjectMaterialReceiptItem | null>(
    null,
  );

  const [formDialogOpen, setFormDialogOpen] = useState(false);
  const [formDialogMode, setFormDialogMode] = useState<'create' | 'edit'>('create');
  const [editingReceiptId, setEditingReceiptId] = useState<string | null>(null);
  const [decidingReceiptId, setDecidingReceiptId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectMaterialReceiptItem | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteStaleConflict, setDeleteStaleConflict] = useState(false);

  const listFenceRef = useRef(createMaterialReceiptRequestFence());
  const scopeKeyRef = useRef(`${slug}:${projectId}`);
  const filterKeyRef = useRef(`${statusFilter}|${budgetLineFilter}|${debouncedSearch}`);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const fence = listFenceRef.current;
    return () => {
      mountedRef.current = false;
      fence.invalidate();
    };
  }, []);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === '' || searchDebounceMs <= 0) {
      setDebouncedSearch(trimmed);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, searchDebounceMs);
    return () => clearTimeout(timer);
  }, [searchInput, searchDebounceMs]);

  // Reset all project-scoped state & invalidate in-flight pagination on project or org switch
  useEffect(() => {
    const nextScope = `${slug}:${projectId}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    listFenceRef.current.invalidate();
    setStatusFilter('all');
    setBudgetLineFilter('');
    setSearchInput('');
    setDebouncedSearch('');
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
    setRecentSavedReceipt(null);
    setSelectedReceiptId(
      initialDetailData?.receipt.projectId === projectId
        ? initialDetailData.receipt.id
        : initialListData?.projectId === projectId
          ? (initialListData.items[0]?.id ?? '')
          : '',
    );
    setFormDialogOpen(false);
    setEditingReceiptId(null);
    setDecidingReceiptId(null);
    setDeleteTarget(null);
    setDeleteError(null);
    setDeleteStaleConflict(false);
  }, [slug, projectId, initialDetailData, initialListData]);

  // Reset keyset pagination & invalidate in-flight Load More when filters change
  useEffect(() => {
    const nextFilterKey = `${statusFilter}|${budgetLineFilter}|${debouncedSearch}`;
    if (filterKeyRef.current === nextFilterKey) return;
    filterKeyRef.current = nextFilterKey;
    listFenceRef.current.invalidate();
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
    setRecentSavedReceipt(null);
    setSelectedReceiptId('');
  }, [statusFilter, budgetLineFilter, debouncedSearch]);

  const resolvedCurrency = resolveMaterialReceiptProjectCurrency(projectCurrency);
  const hasActiveFilters =
    statusFilter !== 'all' || budgetLineFilter !== '' || debouncedSearch !== '';

  const listInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(budgetLineFilter ? { budgetLineId: budgetLineFilter } : {}),
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      limit: PROJECT_MATERIAL_RECEIPT_DEFAULT_LIMIT,
    }),
    [projectId, statusFilter, budgetLineFilter, debouncedSearch],
  );

  const listQuery = useQuery({
    ...orpc.projects.materialReceipts.list.queryOptions({ input: listInput }),
    enabled: canManage && Boolean(projectId),
    ...(initialListData && initialListData.projectId === projectId && !hasActiveFilters
      ? { initialData: initialListData }
      : {}),
    retry: false,
  });

  const summaryQuery = useQuery({
    ...orpc.projects.materialReceipts.summary.queryOptions({ input: { projectId } }),
    enabled: canManage && Boolean(projectId) && !initialListData,
    retry: false,
  });

  const budgetLinesQuery = useQuery({
    ...orpc.projects.budgetLines.list.queryOptions({
      input: { projectId, includeArchived: true },
    }),
    enabled: canManage && Boolean(projectId) && initialBudgetLines === undefined,
    staleTime: 60_000,
    retry: false,
  });

  const siteLogsQuery = useQuery({
    ...orpc.projects.siteLogs.list.queryOptions({
      input: { projectId, limit: PROJECT_SITE_LOG_LIST_LIMIT_MAX },
    }),
    enabled: canManage && Boolean(projectId) && initialSiteLogs === undefined,
    staleTime: 30_000,
    retry: false,
  });

  const scopedListData =
    listQuery.data && listQuery.data.projectId === projectId ? listQuery.data : undefined;

  // Reset keyset pagination chain whenever page 1 refreshes in the background
  const lastListUpdatedAtRef = useRef<number>(listQuery.dataUpdatedAt);
  useEffect(() => {
    if (listQuery.dataUpdatedAt === 0 || listQuery.dataUpdatedAt === lastListUpdatedAtRef.current) {
      return;
    }
    lastListUpdatedAtRef.current = listQuery.dataUpdatedAt;
    listFenceRef.current.invalidate();
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
  }, [listQuery.dataUpdatedAt]);

  const combinedItems = useMemo(() => {
    const firstPage = scopedListData?.items ?? [];
    if (extraItems.length === 0) return firstPage;
    const seen = new Set(firstPage.map((item) => item.id));
    const merged = [...firstPage];
    for (const item of extraItems) {
      if (!seen.has(item.id) && item.projectId === projectId) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [scopedListData?.items, extraItems, projectId]);

  const activeNextCursor =
    extraNextCursor !== undefined ? extraNextCursor : (scopedListData?.nextCursor ?? null);

  const detailQuery = useQuery({
    ...orpc.projects.materialReceipts.get.queryOptions({
      input: { projectId, receiptId: selectedReceiptId },
    }),
    enabled: canManage && Boolean(projectId) && Boolean(selectedReceiptId),
    ...(initialDetailData &&
    initialDetailData.receipt.projectId === projectId &&
    initialDetailData.receipt.id === selectedReceiptId
      ? { initialData: initialDetailData }
      : {}),
    retry: false,
  });

  const scopedDetail: ProjectMaterialReceiptDetail | null = useMemo(() => {
    if (
      detailQuery.data?.receipt &&
      detailQuery.data.receipt.projectId === projectId &&
      detailQuery.data.receipt.id === selectedReceiptId
    ) {
      return detailQuery.data;
    }
    return null;
  }, [detailQuery.data, projectId, selectedReceiptId]);

  // Keep selectedReceiptId valid across pagination & refetches without dropping page-2 selection
  useEffect(() => {
    if (!scopedListData) return;
    if (selectedReceiptId === '') {
      if (combinedItems.length > 0) {
        setSelectedReceiptId(combinedItems[0]!.id);
      }
      return;
    }
    const inList = combinedItems.some((item) => item.id === selectedReceiptId);
    const matchesRecent =
      recentSavedReceipt?.projectId === projectId && recentSavedReceipt.id === selectedReceiptId;
    if (inList || matchesRecent) return;
    if (scopedDetail !== null || detailQuery.isLoading || detailQuery.isFetching) return;
    setSelectedReceiptId(combinedItems[0]?.id ?? '');
  }, [
    scopedListData,
    combinedItems,
    selectedReceiptId,
    recentSavedReceipt,
    projectId,
    scopedDetail,
    detailQuery.isLoading,
    detailQuery.isFetching,
  ]);

  const resolveReceiptById = useCallback(
    (id: string | null): ProjectMaterialReceiptItem | null => {
      if (!id) return null;
      const recentMatch =
        recentSavedReceipt &&
        recentSavedReceipt.projectId === projectId &&
        recentSavedReceipt.id === id
          ? recentSavedReceipt
          : null;
      const detailMatch =
        scopedDetail && scopedDetail.receipt.id === id ? scopedDetail.receipt : null;
      if (recentMatch && detailMatch) {
        return recentMatch.updatedAt >= detailMatch.updatedAt ? recentMatch : detailMatch;
      }
      if (recentMatch) return recentMatch;
      if (detailMatch) return detailMatch;
      const fromList = combinedItems.find((item) => item.id === id);
      if (fromList) return fromList;
      return null;
    },
    [scopedDetail, combinedItems, recentSavedReceipt, projectId],
  );

  const activeReceipt = useMemo(
    () => resolveReceiptById(selectedReceiptId || null),
    [resolveReceiptById, selectedReceiptId],
  );
  const editingReceipt = useMemo(
    () => resolveReceiptById(editingReceiptId),
    [resolveReceiptById, editingReceiptId],
  );
  const decidingReceipt = useMemo(
    () => resolveReceiptById(decidingReceiptId),
    [resolveReceiptById, decidingReceiptId],
  );

  const summary: ProjectMaterialReceiptSummary | null = useMemo(() => {
    const fromSummaryQuery =
      summaryQuery.data?.summary.projectId === projectId ? summaryQuery.data.summary : null;
    const fromListQuery = scopedListData?.summary ?? null;
    if (fromListQuery && fromSummaryQuery) {
      return listQuery.dataUpdatedAt >= summaryQuery.dataUpdatedAt
        ? fromListQuery
        : fromSummaryQuery;
    }
    return fromSummaryQuery ?? fromListQuery ?? null;
  }, [
    summaryQuery.data,
    summaryQuery.dataUpdatedAt,
    scopedListData?.summary,
    listQuery.dataUpdatedAt,
    projectId,
  ]);

  const budgetLines = useMemo<readonly ProjectBudgetLine[]>(
    () => initialBudgetLines ?? budgetLinesQuery.data?.lines ?? [],
    [initialBudgetLines, budgetLinesQuery.data?.lines],
  );

  const siteLogs = useMemo<readonly ProjectSiteLogItem[]>(
    () => initialSiteLogs ?? siteLogsQuery.data?.items ?? [],
    [initialSiteLogs, siteLogsQuery.data?.items],
  );

  const isArchived = projectStatus === 'archived';
  const canMutate = canMutateMaterialReceipts(canManage, projectStatus);
  const canCreateReceipt = canMutate && resolvedCurrency !== null;
  const displayCurrency: ProjectBudgetCurrency = summary?.currency ?? projectCurrency ?? 'VND';

  const reloadAll = useCallback(
    (excludeReceiptId?: string) => {
      listFenceRef.current.invalidate();
      setExtraItems([]);
      setExtraNextCursor(undefined);
      setLoadMoreBusy(false);
      setLoadMoreError(null);
      void queryClient.invalidateQueries({ queryKey: orpc.projects.materialReceipts.list.key() });
      void queryClient.invalidateQueries({
        queryKey: orpc.projects.materialReceipts.get.key(),
        ...(excludeReceiptId
          ? {
              predicate: (query) => {
                const key = query.queryKey;
                const meta = key[1] as { input?: { receiptId?: string } } | undefined;
                return meta?.input?.receiptId !== excludeReceiptId;
              },
            }
          : {}),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.projects.materialReceipts.summary.key(),
      });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.budgetLines.list.key() });
    },
    [queryClient],
  );

  const handleLoadMore = async () => {
    if (!activeNextCursor || loadMoreBusy) return;
    const token = listFenceRef.current.next();
    setLoadMoreBusy(true);
    setLoadMoreError(null);
    try {
      const page = await listProjectMaterialReceipts(
        {
          ...listInput,
          cursor: activeNextCursor,
        },
        rpcClient,
      );
      if (!mountedRef.current || !listFenceRef.current.isCurrent(token)) return;
      if (page.projectId !== projectId) return;
      setExtraItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const next = [...prev];
        for (const item of page.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            next.push(item);
          }
        }
        return next;
      });
      setExtraNextCursor(page.nextCursor);
    } catch (err) {
      if (!mountedRef.current || !listFenceRef.current.isCurrent(token)) return;
      setLoadMoreError(errorMessage(err) || t('errors.loadMoreFailed'));
    } finally {
      if (mountedRef.current && listFenceRef.current.isCurrent(token)) {
        setLoadMoreBusy(false);
      }
    }
  };

  const deleteMutation = useMutation(
    orpc.projects.materialReceipts.delete.mutationOptions({
      onSuccess: (res) => {
        const deletedId = res.receiptId;
        const nextSelectedId =
          selectedReceiptId === deletedId
            ? (combinedItems.find((item) => item.id !== deletedId)?.id ?? '')
            : selectedReceiptId;

        setDeleteTarget(null);
        setDeleteError(null);
        setDeleteStaleConflict(false);
        setRecentSavedReceipt((prev) => (prev?.id === deletedId ? null : prev));
        setExtraItems((prev) => prev.filter((item) => item.id !== deletedId));
        queryClient.setQueriesData<ProjectMaterialReceiptListResult>(
          { queryKey: orpc.projects.materialReceipts.list.key() },
          (prev) => {
            if (!prev || !prev.items.some((item) => item.id === deletedId)) return prev;
            return {
              ...prev,
              items: prev.items.filter((item) => item.id !== deletedId),
            };
          },
        );
        if (selectedReceiptId === deletedId) {
          setSelectedReceiptId(nextSelectedId);
        }
        toast(t('toasts.receiptDeleted'), 'success');
        const deletedGetKey = orpc.projects.materialReceipts.get.queryOptions({
          input: { projectId, receiptId: deletedId },
        }).queryKey;
        void queryClient.cancelQueries({ queryKey: deletedGetKey });
        queryClient.removeQueries({ queryKey: deletedGetKey });
        reloadAll(deletedId);
      },
      onError: (err) => {
        if (isMaterialReceiptStaleError(err)) {
          toast(t('errors.receiptStale'), 'error');
          setDeleteStaleConflict(true);
          setDeleteError(t('errors.receiptStale'));
          return;
        }
        if (isMaterialReceiptLockedError(err)) {
          toast(t('errors.receiptLocked'), 'error');
          setDeleteStaleConflict(true);
          setDeleteError(t('errors.receiptLocked'));
          return;
        }
        setDeleteError(errorMessage(err));
      },
    }),
  );

  const selectedListReceipt = useMemo(() => {
    if (!selectedReceiptId) return null;
    if (scopedDetail && scopedDetail.receipt.id === selectedReceiptId) {
      return scopedDetail.receipt;
    }
    return combinedItems.find((item) => item.id === selectedReceiptId) ?? null;
  }, [selectedReceiptId, scopedDetail, combinedItems]);

  const selectedReceiptLabel = selectedListReceipt
    ? selectedListReceipt.receiptNumber
      ? `${selectedListReceipt.receiptNumber} - ${selectedListReceipt.materialName}`
      : selectedListReceipt.materialName
    : null;

  const renderedAdvisorSlot = useMemo(() => {
    if (!advisorSlot) return null;
    if (typeof advisorSlot === 'function') {
      return advisorSlot({
        projectId,
        selectedReceiptId: selectedReceiptId || null,
        selectedReceiptLabel,
        selectedReceiptLoading: Boolean(selectedReceiptId) && scopedDetail === null && detailQuery.isFetching,
        selectedReceipt: scopedDetail,
        summary,
        onReload: reloadAll,
      });
    }
    return advisorSlot;
  }, [
    advisorSlot,
    projectId,
    selectedReceiptId,
    selectedReceiptLabel,
    detailQuery.isFetching,
    scopedDetail,
    summary,
    reloadAll,
  ]);

  // Strict RBAC defense in depth: never render financial data or fire queries for non-managers.
  if (!canManage) {
    return (
      <div className="space-y-4" data-testid="project-material-receipts-restricted">
        <Alert>
          <AlertDescription>{t('restrictedNotice')}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const hasUnallocatedSpend =
    summary !== null &&
    (isPositiveDecimalAmount(summary.unallocatedApprovedSpend) ||
      isPositiveDecimalAmount(summary.unallocatedPendingSpend));
  const summaryError =
    summary === null && listQuery.isError && !summaryQuery.isLoading
      ? (listQuery.error ?? summaryQuery.error)
      : null;

  return (
    <div className="space-y-5" data-testid="project-material-receipts-panel">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle', { project: projectName })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenSiteLogsTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={onOpenSiteLogsTab}
              data-testid="material-receipts-open-site-logs-btn"
            >
              <ProjectIcon name="calendar" />
              <span>{t('actions.openSiteLogs')}</span>
            </Button>
          )}
          {onOpenTimeTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={onOpenTimeTab}
              data-testid="material-receipts-open-expenses-btn"
            >
              <ProjectIcon name="trendingUp" />
              <span>{t('actions.openExpenses')}</span>
            </Button>
          )}
          {canCreateReceipt && (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              onClick={() => {
                setFormDialogMode('create');
                setEditingReceiptId(null);
                setFormDialogOpen(true);
              }}
              data-testid="material-receipts-create-btn"
            >
              <ProjectIcon name="plus" />
              <span>{t('actions.newReceipt')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Archived read-only banner */}
      {isArchived && (
        <Alert data-testid="material-receipts-archived-banner">
          <AlertDescription>{t('archivedBanner')}</AlertDescription>
        </Alert>
      )}

      {/* Unsupported currency notice (e.g. EUR projects) */}
      {resolvedCurrency === null && projectCurrency && (
        <Alert data-testid="material-receipts-unsupported-currency-banner">
          <AlertDescription>
            {t('unsupportedCurrencyBanner', { currency: projectCurrency })}
          </AlertDescription>
        </Alert>
      )}

      {/* KPI Strip + Reserved Wave 41B Slice 3 Advisor Slot */}
      <div>
        {summary === null ? (
          <div data-testid="material-receipts-kpi-strip">
            {summaryError ? (
              <ErrorText>{errorMessage(summaryError)}</ErrorText>
            ) : (
              <ListSkeleton rows={2} />
            )}
          </div>
        ) : (
          <section
            aria-label={t('kpi.sectionAria')}
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
            data-testid="material-receipts-kpi-strip"
          >
            <Card>
              <CardContent className="space-y-1 p-3.5">
                <p className="text-xs font-medium text-muted-foreground">{t('kpi.approvedSpend')}</p>
                <p
                  className="text-lg font-semibold tabular-nums text-primary"
                  data-testid="material-receipts-kpi-approved-spend"
                >
                  {formatMaterialAmount(summary.approvedSpend, displayCurrency, f.money)}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="space-y-1 p-3.5">
                <p className="text-xs font-medium text-muted-foreground">{t('kpi.pendingSpend')}</p>
                <p
                  className="text-lg font-semibold tabular-nums text-foreground"
                  data-testid="material-receipts-kpi-pending-spend"
                >
                  {formatMaterialAmount(summary.pendingSpend, displayCurrency, f.money)}
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('kpi.pendingCountHint', {
                    draft: String(summary.draftCount),
                    submitted: String(summary.submittedCount),
                  })}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="space-y-1 p-3.5">
                <p className="text-xs font-medium text-muted-foreground">{t('kpi.totalReceipts')}</p>
                <p
                  className="text-lg font-semibold tabular-nums text-foreground"
                  data-testid="material-receipts-kpi-total-count"
                >
                  {summary.receiptCount}
                </p>
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('kpi.receiptBreakdownHint', {
                    approved: String(summary.approvedCount),
                    rejected: String(summary.rejectedCount),
                  })}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardContent className="space-y-1 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-muted-foreground">{t('kpi.overrunLines')}</p>
                  <Badge variant={summary.overrunBoqLineCount > 0 ? 'destructive' : 'outline'}>
                    {summary.overrunBoqLineCount > 0
                      ? t('kpi.overrunBadge')
                      : t('kpi.withinBudgetBadge')}
                  </Badge>
                </div>
                <p
                  className={cn(
                    'text-lg font-semibold tabular-nums',
                    summary.overrunBoqLineCount > 0 ? 'text-destructive' : 'text-foreground',
                  )}
                  data-testid="material-receipts-kpi-overrun-count"
                >
                  {summary.overrunBoqLineCount}
                </p>
              </CardContent>
            </Card>
          </section>
        )}

        {/* Wave 41B Slice 3 Advisor Slot: always mounted & empty until Slice 3 */}
        <div
          data-testid="material-receipts-advisor-slot"
          className={renderedAdvisorSlot ? 'mt-5' : undefined}
        >
          {renderedAdvisorSlot}
        </div>
      </div>

      {/* BOQ Material Consumption Variance Cards */}
      {summary !== null && (
      <section aria-label={t('boq.sectionTitle')} data-testid="material-receipts-boq-variance">
        <Card>
          <CardContent className="space-y-3 p-4">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('boq.sectionTitle')}</h3>
              <p className="text-xs text-muted-foreground">{t('boq.sectionSubtitle')}</p>
            </div>

            {summary.boqBreakdown.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="material-boq-empty-hint">
                {t('boq.emptyHint')}
              </p>
            ) : (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {summary.boqBreakdown.map((item) => {
                  const barPct = boqUtilizationBarPct(item.utilizationPercent);
                  const varianceNegative = isBoqVarianceNegative(item.varianceAmount);
                  const isFiltered = budgetLineFilter === item.budgetLineId;
                  return (
                    <div
                      key={item.budgetLineId}
                      data-testid={`material-boq-card-${item.budgetLineId}`}
                      className={cn(
                        'flex flex-col justify-between gap-2.5 rounded-lg border p-3',
                        item.overrun ? 'border-destructive/50 bg-destructive/5' : 'border-border bg-card',
                      )}
                    >
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-mono text-xs font-semibold text-foreground">
                            {item.code}
                          </span>
                          <div className="flex flex-wrap items-center gap-1">
                            {item.status === 'archived' && (
                              <Badge variant="outline">{t('boq.archivedLineBadge')}</Badge>
                            )}
                            {item.overrun ? (
                              <Badge
                                variant="destructive"
                                className="gap-1"
                                data-testid={`material-boq-overrun-badge-${item.budgetLineId}`}
                              >
                                <ProjectIcon name="alertTriangle" className="size-3" />
                                <span>{t('boq.overrunBadge')}</span>
                              </Badge>
                            ) : (
                              <Badge variant="success">{t('boq.withinBudgetBadge')}</Badge>
                            )}
                          </div>
                        </div>

                        <h4 className="truncate text-sm font-medium text-foreground">{item.name}</h4>

                        <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                          <div>
                            <dt className="text-muted-foreground">{t('boq.plannedLabel')}</dt>
                            <dd className="font-semibold tabular-nums text-foreground">
                              {formatMaterialAmount(item.revisedAmount, displayCurrency, f.money)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-muted-foreground">{t('boq.approvedLabel')}</dt>
                            <dd className="font-semibold tabular-nums text-foreground">
                              {formatMaterialAmount(item.approvedSpend, displayCurrency, f.money)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-muted-foreground">{t('boq.pendingLabel')}</dt>
                            <dd className="font-medium tabular-nums text-foreground">
                              {formatMaterialAmount(item.pendingSpend, displayCurrency, f.money)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-muted-foreground">{t('boq.varianceLabel')}</dt>
                            <dd
                              className={cn(
                                'font-semibold tabular-nums',
                                varianceNegative ? 'text-destructive' : 'text-foreground',
                              )}
                              data-testid={`material-boq-variance-${item.budgetLineId}`}
                            >
                              {formatMaterialAmount(item.varianceAmount, displayCurrency, f.money)}
                            </dd>
                          </div>
                        </dl>
                      </div>

                      <div className="space-y-2">
                        <div className="space-y-1">
                          <div className="flex items-center justify-between text-xs text-muted-foreground">
                            <span className="tabular-nums">
                              {t('boq.utilizationLabel', {
                                pct: f.decimal(item.utilizationPercent, 1),
                              })}
                            </span>
                            <span className="tabular-nums">
                              {t('boq.receiptsCount', { count: String(item.receiptCount) })}
                            </span>
                          </div>
                          <div
                            role="progressbar"
                            aria-label={`${item.code} ${t('boq.utilizationLabel', { pct: f.decimal(item.utilizationPercent, 1) })}`}
                            aria-valuenow={Math.round(Number(barPct))}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          >
                            <div
                              className={cn(
                                'h-full rounded-full transition-all',
                                item.overrun ? 'bg-destructive' : 'bg-primary',
                              )}
                              style={{ width: `${barPct}%` }}
                            />
                          </div>
                        </div>

                        <Button
                          type="button"
                          variant={isFiltered ? 'secondary' : 'outline'}
                          size="sm"
                          className="min-h-11 w-full"
                          onClick={() =>
                            setBudgetLineFilter((prev) =>
                              prev === item.budgetLineId ? '' : item.budgetLineId,
                            )
                          }
                          data-testid={`material-boq-filter-btn-${item.budgetLineId}`}
                        >
                          {isFiltered ? t('actions.filteringByBoq') : t('actions.filterByBoq')}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {hasUnallocatedSpend && (
              <p
                className="text-xs text-muted-foreground tabular-nums"
                data-testid="material-boq-unallocated-notice"
              >
                {t('boq.unallocatedNotice', {
                  approved: formatMaterialAmount(
                    summary.unallocatedApprovedSpend,
                    displayCurrency,
                    f.money,
                  ),
                  pending: formatMaterialAmount(
                    summary.unallocatedPendingSpend,
                    displayCurrency,
                    f.money,
                  ),
                })}
              </p>
            )}
          </CardContent>
        </Card>
      </section>
      )}

      {/* Filters */}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-3.5">
          <div className="min-w-0 w-full space-y-1 sm:w-auto sm:min-w-40 sm:flex-1">
            <Label htmlFor={statusFilterId}>{t('filters.statusLabel')}</Label>
            <NativeSelect
              id={statusFilterId}
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'all' | ProjectMaterialReceiptStatusContract)
              }
              className="w-full [&>select]:min-h-11"
              data-testid="material-receipts-filter-status"
            >
              {STATUS_FILTERS.map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {s === 'all' ? t('filters.allStatuses') : t(`status.${s}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="min-w-0 w-full space-y-1 sm:w-auto sm:min-w-48 sm:flex-1">
            <Label htmlFor={budgetLineFilterId}>{t('filters.budgetLineLabel')}</Label>
            <NativeSelect
              id={budgetLineFilterId}
              value={budgetLineFilter}
              onChange={(e) => setBudgetLineFilter(e.target.value)}
              className="w-full [&>select]:min-h-11"
              data-testid="material-receipts-filter-budget-line"
            >
              <NativeSelectOption value="">{t('filters.allBudgetLines')}</NativeSelectOption>
              {budgetLines.map((line) => (
                <NativeSelectOption key={line.id} value={line.id}>
                  {`${line.code} - ${line.name}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="min-w-0 w-full space-y-1 sm:w-auto sm:min-w-56 sm:flex-[1.5]">
            <Label htmlFor={searchFilterId}>{t('filters.searchLabel')}</Label>
            <Input
              id={searchFilterId}
              type="search"
              maxLength={PROJECT_MATERIAL_RECEIPT_SEARCH_MAX}
              value={searchInput}
              placeholder={t('filters.searchPlaceholder')}
              onChange={(e) => setSearchInput(e.target.value)}
              className="min-h-11"
              data-testid="material-receipts-filter-search"
            />
          </div>

          {(hasActiveFilters || searchInput !== '') && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={() => {
                setStatusFilter('all');
                setBudgetLineFilter('');
                setSearchInput('');
                setDebouncedSearch('');
              }}
              data-testid="material-receipts-clear-filters-btn"
            >
              {t('actions.clearFilters')}
            </Button>
          )}
        </CardContent>
      </Card>

      {/* Master-Detail Studio */}
      {listQuery.error ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : listQuery.isLoading && !scopedListData ? (
        <ListSkeleton rows={4} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,25rem)_minmax(0,1fr)]">
          {/* Left Column: Material Receipts List */}
          <Card className="h-fit">
            <CardContent className="space-y-3 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('list.sectionTitle')}</h3>
                <Badge variant="secondary" className="tabular-nums">
                  {combinedItems.length}
                </Badge>
              </div>

              {combinedItems.length === 0 ? (
                <Empty
                  title={hasActiveFilters ? t('list.emptyFilteredTitle') : t('list.emptyTitle')}
                  hint={
                    hasActiveFilters
                      ? t('list.emptyFilteredDescription')
                      : t('list.emptyDescription')
                  }
                />
              ) : (
                <ul className="space-y-2" data-testid="material-receipts-list">
                  {combinedItems.map((item) => {
                    const isSelected = item.id === selectedReceiptId;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedReceiptId(item.id)}
                          data-testid={`material-receipt-row-${item.id}`}
                          className={cn(
                            'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            isSelected
                              ? 'border-primary bg-primary/5'
                              : 'border-border bg-card hover:bg-accent/50',
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="font-mono text-xs font-medium text-muted-foreground">
                              {item.receiptNumber || t('list.noReceiptCode')}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {item.expenseId && (
                                <Badge variant="success" className="text-xs">
                                  {t('detail.expenseLinkedBadge')}
                                </Badge>
                              )}
                              <Badge variant={materialReceiptStatusBadgeVariant(item.status)}>
                                {t(`status.${item.status}`)}
                              </Badge>
                            </div>
                          </div>

                          <div className="min-w-0 space-y-0.5">
                            <p className="truncate text-sm font-medium text-foreground">
                              {item.materialName}
                            </p>
                            <p className="truncate text-xs text-muted-foreground">
                              {item.supplierName || t('list.noSupplier')}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="tabular-nums text-muted-foreground">
                              {t('list.qtyUnitCostLine', {
                                qty: f.decimal(item.quantity, 4),
                                unit: item.unit,
                                unitCost: formatMaterialAmount(
                                  item.unitCost,
                                  item.currency,
                                  f.money,
                                ),
                              })}
                            </span>
                            <span className="font-semibold tabular-nums text-foreground">
                              {formatMaterialAmount(item.totalAmount, item.currency, f.money)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                            <span className="truncate">
                              {item.budgetLineCode
                                ? `${item.budgetLineCode} - ${item.budgetLineName ?? ''}`
                                : t('list.noBoqLinked')}
                            </span>
                            <span className="shrink-0 tabular-nums">
                              {f.date(item.deliveryDate)}
                            </span>
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              {loadMoreError && <ErrorText>{loadMoreError}</ErrorText>}

              {activeNextCursor && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 w-full"
                  loading={loadMoreBusy}
                  disabled={loadMoreBusy}
                  onClick={() => void handleLoadMore()}
                  data-testid="material-receipts-load-more-btn"
                >
                  {t('actions.loadMore')}
                </Button>
              )}
            </CardContent>
          </Card>

          {/* Right Column: Selected Receipt Detail Panel */}
          <div className="min-w-0 space-y-4" data-testid="material-receipts-detail-panel">
            {!activeReceipt ? (
              <Card>
                <CardContent className="p-6">
                  <Empty
                    title={t('detail.selectPromptTitle')}
                    hint={t('detail.selectPromptDescription')}
                  />
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardContent className="space-y-4 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {activeReceipt.receiptNumber && (
                          <span className="font-mono text-xs font-semibold text-muted-foreground">
                            {activeReceipt.receiptNumber}
                          </span>
                        )}
                        <Badge
                          variant={materialReceiptStatusBadgeVariant(activeReceipt.status)}
                          data-testid="material-receipt-detail-status"
                        >
                          {t(`status.${activeReceipt.status}`)}
                        </Badge>
                        {isMaterialReceiptLocked(activeReceipt) && (
                          <Badge variant="outline" data-testid="material-receipt-locked-badge">
                            {t('detail.lockedBadge')}
                          </Badge>
                        )}
                        {activeReceipt.expenseId && (
                          <Badge variant="success" data-testid="material-receipt-expense-badge">
                            {t('detail.expenseLinkedBadge')}
                          </Badge>
                        )}
                      </div>
                      <h3
                        className="text-base font-semibold text-foreground"
                        data-testid="material-receipt-detail-title"
                      >
                        {activeReceipt.materialName}
                      </h3>
                    </div>

                    {canMutate && !isMaterialReceiptLocked(activeReceipt) && (
                      <div className="flex flex-wrap items-center gap-2">
                        {canEditMaterialReceipt(activeReceipt, canMutate) && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            onClick={() => {
                              setFormDialogMode('edit');
                              setEditingReceiptId(activeReceipt.id);
                              setFormDialogOpen(true);
                            }}
                            data-testid="material-receipt-edit-btn"
                          >
                            <ProjectIcon name="edit" />
                            <span>{t('actions.editReceipt')}</span>
                          </Button>
                        )}
                        {canDecideMaterialReceipt(activeReceipt, canMutate) && (
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11"
                            onClick={() => setDecidingReceiptId(activeReceipt.id)}
                            data-testid="material-receipt-decide-btn"
                          >
                            <ProjectIcon name="check" />
                            <span>{t('actions.decideReceipt')}</span>
                          </Button>
                        )}
                        {canDeleteMaterialReceipt(activeReceipt, canMutate) && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 text-destructive hover:text-destructive"
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteStaleConflict(false);
                              setDeleteTarget(activeReceipt);
                            }}
                            data-testid="material-receipt-delete-btn"
                          >
                            <ProjectIcon name="trash" />
                            <span>{t('actions.deleteReceipt')}</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  {isMaterialReceiptLocked(activeReceipt) && (
                    <Alert data-testid="material-receipt-locked-notice">
                      <AlertDescription className="text-xs">
                        {t('detail.lockedNotice')}
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Financial Summary Strip */}
                  <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-3">
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('detail.quantityLabel')}</dt>
                      <dd className="text-sm font-semibold tabular-nums text-foreground">
                        {`${f.decimal(activeReceipt.quantity, 4)} ${activeReceipt.unit}`}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('detail.unitCostLabel')}</dt>
                      <dd className="text-sm font-semibold tabular-nums text-foreground">
                        {formatMaterialAmount(
                          activeReceipt.unitCost,
                          activeReceipt.currency,
                          f.money,
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">
                        {t('detail.totalAmountLabel')}
                      </dt>
                      <dd
                        className="text-sm font-semibold tabular-nums text-primary"
                        data-testid="material-receipt-detail-total"
                      >
                        {formatMaterialAmount(
                          activeReceipt.totalAmount,
                          activeReceipt.currency,
                          f.money,
                        )}
                      </dd>
                    </div>
                  </dl>

                  {/* Metadata Grid */}
                  <dl className="grid gap-3 text-xs sm:grid-cols-2">
                    <div>
                      <dt className="text-muted-foreground">{t('detail.deliveryDateLabel')}</dt>
                      <dd className="font-medium tabular-nums text-foreground">
                        {f.date(activeReceipt.deliveryDate)}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-muted-foreground">{t('detail.receiptNumberLabel')}</dt>
                      <dd className="font-mono font-medium text-foreground">
                        {activeReceipt.receiptNumber || t('list.noReceiptCode')}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-muted-foreground">{t('detail.supplierLabel')}</dt>
                      <dd className="font-medium text-foreground">
                        {activeReceipt.supplierName || t('list.noSupplier')}
                      </dd>
                    </div>

                    {activeReceipt.supplierContact && (
                      <div>
                        <dt className="text-muted-foreground">
                          {t('detail.supplierContactLabel')}
                        </dt>
                        <dd className="font-medium text-foreground">
                          {activeReceipt.supplierContact}
                        </dd>
                      </div>
                    )}

                    <div>
                      <dt className="text-muted-foreground">{t('detail.budgetLineLabel')}</dt>
                      <dd
                        className="mt-0.5 flex flex-wrap items-center gap-1.5 font-medium text-foreground"
                        data-testid="material-receipt-detail-boq"
                      >
                        {activeReceipt.budgetLineCode ? (
                          <Badge variant="secondary">
                            {`${activeReceipt.budgetLineCode} - ${activeReceipt.budgetLineName ?? ''}`}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">{t('detail.noBoqLinked')}</span>
                        )}
                        {isMaterialReceiptBudgetLineArchived(activeReceipt, budgetLines) && (
                          <Badge variant="destructive">{t('detail.archivedBoqBadge')}</Badge>
                        )}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-muted-foreground">{t('detail.siteLogLabel')}</dt>
                      <dd className="mt-0.5 font-medium text-foreground">
                        {activeReceipt.siteLogId && activeReceipt.siteLogTitle ? (
                          <Badge
                            variant="secondary"
                            className="gap-1 font-normal"
                            data-testid="material-receipt-detail-site-log"
                          >
                            <ProjectIcon name="calendar" className="size-3" />
                            <span>
                              {t('detail.siteLogEvidence', {
                                date: activeReceipt.siteLogDate
                                  ? f.date(activeReceipt.siteLogDate)
                                  : '',
                                title: activeReceipt.siteLogTitle,
                              })}
                            </span>
                            {activeReceipt.siteLogPhotoCount > 0 && (
                              <span className="tabular-nums">
                                {`(${t('detail.siteLogPhotos', { count: String(activeReceipt.siteLogPhotoCount) })})`}
                              </span>
                            )}
                          </Badge>
                        ) : (
                          <span className="text-muted-foreground">{t('detail.noSiteLog')}</span>
                        )}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-muted-foreground">{t('detail.updatedAtLabel')}</dt>
                      <dd
                        className="font-medium tabular-nums text-foreground"
                        data-testid="material-receipt-detail-updated-at"
                      >
                        {formatVietnamIsoDate(activeReceipt.updatedAt, f.date)}
                      </dd>
                    </div>

                    {activeReceipt.decidedAt && (
                      <div>
                        <dt className="text-muted-foreground">{t('detail.decidedAtLabel')}</dt>
                        <dd
                          className="font-medium tabular-nums text-foreground"
                          data-testid="material-receipt-detail-decided-at"
                        >
                          {activeReceipt.decidedByName
                            ? t('detail.decidedByMeta', {
                                name: activeReceipt.decidedByName,
                                date: formatVietnamIsoDate(activeReceipt.decidedAt, f.date),
                              })
                            : formatVietnamIsoDate(activeReceipt.decidedAt, f.date)}
                        </dd>
                      </div>
                    )}
                  </dl>

                  {activeReceipt.notes && (
                    <div className="space-y-1 rounded-md border border-border bg-muted/20 p-3">
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('detail.notesLabel')}
                      </p>
                      <p className="whitespace-pre-wrap text-sm text-foreground">
                        {activeReceipt.notes}
                      </p>
                    </div>
                  )}

                  <p className="text-xs text-muted-foreground">
                    {activeReceipt.createdByName
                      ? t('detail.createdMeta', {
                          name: activeReceipt.createdByName,
                          date: formatVietnamIsoDate(activeReceipt.createdAt, f.date),
                        })
                      : t('detail.createdMetaNoName', {
                          date: formatVietnamIsoDate(activeReceipt.createdAt, f.date),
                        })}
                  </p>

                  {detailQuery.error && <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>}
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {/* Create / Edit Receipt Dialog */}
      {(resolvedCurrency !== null || (formDialogMode === 'edit' && editingReceipt !== null)) && (
        <MaterialReceiptFormDialog
          mode={formDialogMode}
          projectId={projectId}
          currency={resolvedCurrency ?? editingReceipt?.currency ?? 'VND'}
          receipt={formDialogMode === 'edit' ? editingReceipt : null}
          budgetLines={budgetLines}
          siteLogs={siteLogs}
          hasInitialSiteLogs={initialSiteLogs !== undefined}
          open={formDialogOpen && (formDialogMode === 'create' || editingReceipt !== null)}
          onOpenChange={(next) => {
            setFormDialogOpen(next);
            if (!next) setEditingReceiptId(null);
          }}
          onSaved={(savedReceipt) => {
            setRecentSavedReceipt(savedReceipt);
            setSelectedReceiptId(savedReceipt.id);
            queryClient.setQueryData<ProjectMaterialReceiptDetail>(
              orpc.projects.materialReceipts.get.queryOptions({
                input: { projectId, receiptId: savedReceipt.id },
              }).queryKey,
              (prev) => (prev ? { ...prev, receipt: savedReceipt } : prev),
            );
            queryClient.setQueriesData<ProjectMaterialReceiptListResult>(
              { queryKey: orpc.projects.materialReceipts.list.key() },
              (prev) => {
                if (!prev || !prev.items.some((item) => item.id === savedReceipt.id)) return prev;
                return {
                  ...prev,
                  items: prev.items.map((item) =>
                    item.id === savedReceipt.id ? savedReceipt : item,
                  ),
                };
              },
            );
            reloadAll();
          }}
          onReloadLatest={reloadAll}
        />
      )}

      {/* Decide (Approve / Reject) Dialog */}
      <MaterialReceiptDecideDialog
        projectId={projectId}
        receipt={decidingReceipt}
        budgetLines={budgetLines}
        open={decidingReceipt !== null}
        onOpenChange={(next) => {
          if (!next) setDecidingReceiptId(null);
        }}
        onDecided={(decidedReceipt, expenseCreated) => {
          setRecentSavedReceipt(decidedReceipt);
          queryClient.setQueryData<ProjectMaterialReceiptDetail>(
            orpc.projects.materialReceipts.get.queryOptions({
              input: { projectId, receiptId: decidedReceipt.id },
            }).queryKey,
            (prev) => (prev ? { ...prev, receipt: decidedReceipt } : prev),
          );
          queryClient.setQueriesData<ProjectMaterialReceiptListResult>(
            { queryKey: orpc.projects.materialReceipts.list.key() },
            (prev) => {
              if (!prev || !prev.items.some((item) => item.id === decidedReceipt.id)) return prev;
              return {
                ...prev,
                items: prev.items.map((item) =>
                  item.id === decidedReceipt.id ? decidedReceipt : item,
                ),
              };
            },
          );
          reloadAll();
          if (expenseCreated) {
            void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          }
        }}
        onReloadLatest={reloadAll}
      />

      {/* Delete Receipt Confirmation Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            setDeleteTarget(null);
            setDeleteError(null);
            setDeleteStaleConflict(false);
          }
        }}
      >
        <DialogContent
          variant="destructive"
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="material-receipt-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deleteDialog.title', { name: deleteTarget?.materialName ?? '' })}
            </DialogTitle>
            <DialogDescription>{t('deleteDialog.description')}</DialogDescription>
          </DialogHeader>
          {deleteStaleConflict ? (
            <Alert variant="destructive" data-testid="material-receipt-delete-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{deleteError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    reloadAll();
                    setDeleteTarget(null);
                    setDeleteError(null);
                    setDeleteStaleConflict(false);
                  }}
                  data-testid="material-receipt-delete-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : deleteError ? (
            <ErrorText>{deleteError}</ErrorText>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={deleteMutation.isPending}
              onClick={() => setDeleteTarget(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={deleteMutation.isPending}
              disabled={deleteMutation.isPending || !deleteTarget}
              onClick={() => {
                if (!deleteTarget) return;
                deleteMutation.mutate({
                  projectId,
                  receiptId: deleteTarget.id,
                  expectedUpdatedAt: deleteTarget.updatedAt,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="material-receipt-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
