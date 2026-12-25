// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 2: Project Equipment, Machinery & Shared Tool Check-Out / Return Studio.
// Mounted in the `equipment` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Features:
// - KPI summary strip (active checkouts, overdue highlight, returned, lost/damaged, currency-formatted rental spend)
// - Reserved Wave 43B Slice 3 `advisorSlot` (`data-testid="equipment-advisor-slot"`) with zero auto AI calls
// - Check-Outs tab (status filter, overdue toggle, search, load-more pagination, create/edit/return/cancel,
//   condition photo upload/lazy thumbnail preview/lightbox/download/delete with strict URL.revokeObjectURL cleanup)
// - Equipment Catalog tab (org-scope filters, admin CRUD, read-only with check-out CTA for project managers)
// - Explicit human-confirmed Return / Lost-Damaged dialog with decimal.js rental preview and unchecked-by-default
//   `recordExpense` handoff gated by positive total, matching project currency, and active non-template project.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT,
  PROJECT_EQUIPMENT_ASSET_CODE_MAX,
  PROJECT_EQUIPMENT_ASSET_NAME_MAX,
  PROJECT_EQUIPMENT_ASSET_NOTES_MAX,
  PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT,
  PROJECT_EQUIPMENT_ASSET_SERIAL_MAX,
  PROJECT_EQUIPMENT_ASSET_STATUSES_CONTRACT,
  PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT,
  PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_RETURN_OUTCOMES_CONTRACT,
  PROJECT_EQUIPMENT_CHECKOUT_STATUSES_CONTRACT,
  PROJECT_EQUIPMENT_CONDITIONS_CONTRACT,
  PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX,
  PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT,
  PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT,
  vietnamToday,
  type ProjectEquipmentAssetCategoryContract,
  type ProjectEquipmentAssetDetail,
  type ProjectEquipmentAssetListResult,
  type ProjectEquipmentAssetMutateResult,
  type ProjectEquipmentAssetOwnershipKindContract,
  type ProjectEquipmentAssetStatusContract,
  type ProjectEquipmentAssetUpdatableStatusContract,
  type ProjectEquipmentAssetView,
  type ProjectEquipmentCheckoutDetail,
  type ProjectEquipmentCheckoutListResult,
  type ProjectEquipmentCheckoutMutateResult,
  type ProjectEquipmentCheckoutReturnOutcomeContract,
  type ProjectEquipmentCheckoutStatusContract,
  type ProjectEquipmentCheckoutSummary,
  type ProjectEquipmentCheckoutView,
  type ProjectEquipmentConditionContract,
  type ProjectEquipmentPhotoItem,
  type ProjectEquipmentPhotoKindContract,
  type ProjectMemberView,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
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
import { triggerBlobDownload } from '../../lib/attachments.ts';
import {
  PROJECT_EQUIPMENT_ASSET_INITIAL_LIMIT,
  PROJECT_EQUIPMENT_ASSET_MAX_LIMIT,
  PROJECT_EQUIPMENT_ASSET_PAGE_STEP,
  PROJECT_EQUIPMENT_CHECKOUT_INITIAL_LIMIT,
  PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT,
  PROJECT_EQUIPMENT_CHECKOUT_PAGE_STEP,
  PROJECT_EQUIPMENT_CURRENCIES,
  PROJECT_EQUIPMENT_PHOTO_ACCEPT_ATTR,
  canCancelEquipmentCheckout,
  canCreateEquipmentCheckout,
  canDeleteEquipmentAsset,
  canDeleteEquipmentPhoto,
  canEditEquipmentAssetStatus,
  canEditEquipmentCheckout,
  canReturnEquipmentCheckout,
  canUploadEquipmentPhoto,
  computeElapsedRentalDaysClient,
  computeRentalTotalPreview,
  defaultPostReturnAssetStatus,
  equipmentAssetStatusBadgeVariant,
  equipmentCheckoutStatusBadgeVariant,
  equipmentConditionBadgeVariant,
  equipmentPhotoKindBadgeVariant,
  evaluateRecordExpenseGate,
  fetchProjectEquipmentPhotoBlob,
  isEquipmentAssetCheckedOutError,
  isEquipmentAssetCodeExistsError,
  isEquipmentAssetHasCheckoutsError,
  isEquipmentAssetNotAvailableError,
  isEquipmentAssetStaleError,
  isEquipmentCheckoutLockedError,
  isEquipmentCheckoutNumberExistsError,
  isEquipmentCheckoutStaleError,
  isEquipmentExpenseCurrencyMismatchError,
  isEquipmentExpenseZeroTotalError,
  isEquipmentPhotoLimitError,
  isEquipmentReturnBeforeCheckoutError,
  isPostReturnAssetStatusAllowed,
  isValidEquipmentDailyRate,
  normalizeEquipmentMoney,
  uploadProjectEquipmentPhoto,
  validateProjectEquipmentPhotoFile,
  type AuthenticatedEquipmentPhotoApiFetch,
  type ProjectEquipmentPhotoValidationReason,
} from '../../lib/project-equipment.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectEquipmentAdvisorSlotContext {
  projectId: string;
  selectedCheckoutId: string | null;
  selectedAssetId: string | null;
  summary: ProjectEquipmentCheckoutSummary | null;
  onReload: () => void;
}

export interface ProjectEquipmentPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  projectCurrency?: string | undefined;
  isTemplate?: boolean | undefined;
  canManage: boolean;
  members?: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email' | 'role'>[] | undefined;
  onOpenExpensesTab?: (() => void) | undefined;
  advisorSlot?:
    | ReactNode
    | ((ctx: ProjectEquipmentAdvisorSlotContext) => ReactNode)
    | undefined;
  /** Deterministic test/SSR overrides. */
  initialCheckoutListData?: ProjectEquipmentCheckoutListResult | undefined;
  initialCheckoutDetailData?: ProjectEquipmentCheckoutDetail | undefined;
  initialAssetListData?: ProjectEquipmentAssetListResult | undefined;
  initialAssetDetailData?: ProjectEquipmentAssetDetail | undefined;
  doApiFetch?: AuthenticatedEquipmentPhotoApiFetch | undefined;
  searchDebounceMs?: number | undefined;
}

const MAX_CONCURRENT_PHOTO_FETCHES = 4;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CHECKOUT_STATUS_FILTERS: ReadonlyArray<'all' | ProjectEquipmentCheckoutStatusContract> = [
  'all',
  ...PROJECT_EQUIPMENT_CHECKOUT_STATUSES_CONTRACT,
];

const ASSET_STATUS_FILTERS: ReadonlyArray<'all' | ProjectEquipmentAssetStatusContract> = [
  'all',
  ...PROJECT_EQUIPMENT_ASSET_STATUSES_CONTRACT,
];

const ASSET_CATEGORY_FILTERS: ReadonlyArray<'all' | ProjectEquipmentAssetCategoryContract> = [
  'all',
  ...PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT,
];

const ASSET_OWNERSHIP_FILTERS: ReadonlyArray<'all' | ProjectEquipmentAssetOwnershipKindContract> = [
  'all',
  ...PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT,
];

const PHOTO_KIND_FILTERS: ReadonlyArray<'all' | ProjectEquipmentPhotoKindContract> = [
  'all',
  ...PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT,
];

function formatVietnamDay(
  iso: string | null | undefined,
  formatDate: (d: string) => string,
): string {
  if (!iso) return '';
  if (ISO_DATE_RE.test(iso)) return formatDate(iso);
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

function photoValidationMessage(
  reason: ProjectEquipmentPhotoValidationReason,
  t: ReturnType<typeof useTranslations<'projects.equipment'>>,
): string {
  if (reason === 'empty') return t('errors.photoEmpty');
  if (reason === 'tooLarge') return t('errors.photoTooLarge');
  return t('errors.photoUnsupported');
}

function emptyEquipmentSummary(projectId: string): ProjectEquipmentCheckoutSummary {
  return {
    projectId,
    totalAssets: 0,
    availableAssets: 0,
    checkedOutAssets: 0,
    maintenanceAssets: 0,
    retiredAssets: 0,
    activeCheckouts: 0,
    overdueCheckouts: 0,
    returnedCount: 0,
    lostDamagedCount: 0,
    cancelledCount: 0,
    rentalTotalsByCurrency: [],
  };
}

function formatNormalizedMoney(
  value: string | null | undefined,
  currency: string,
  formatMoneyFn: (val: string | null | undefined, curr?: string) => string,
): string | null {
  const normalized = normalizeEquipmentMoney(value, currency);
  if (normalized === null) return null;
  return formatMoneyFn(normalized, currency);
}

// ---------------------------------------------------------------------------
// Create / Edit Equipment Asset Dialog (Org Admin / Owner Only)
// ---------------------------------------------------------------------------

interface EquipmentAssetFormDialogProps {
  mode: 'create' | 'edit';
  asset: ProjectEquipmentAssetView | null;
  defaultCurrency: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (res: ProjectEquipmentAssetMutateResult, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function EquipmentAssetFormDialog({
  mode,
  asset,
  defaultCurrency,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: EquipmentAssetFormDialogProps) {
  const t = useTranslations('projects.equipment');
  const tc = useTranslations('common');

  const codeId = useId();
  const nameId = useId();
  const categoryId = useId();
  const ownershipId = useId();
  const serialId = useId();
  const vendorId = useId();
  const rateId = useId();
  const currencyId = useId();
  const statusId = useId();
  const notesId = useId();

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState<ProjectEquipmentAssetCategoryContract>('machinery');
  const [ownershipKind, setOwnershipKind] =
    useState<ProjectEquipmentAssetOwnershipKindContract>('owned');
  const [serialNumber, setSerialNumber] = useState('');
  const [vendorName, setVendorName] = useState('');
  const [dailyRentalRate, setDailyRentalRate] = useState('0');
  const [currency, setCurrency] = useState(defaultCurrency || 'VND');
  const [status, setStatus] = useState<ProjectEquipmentAssetUpdatableStatusContract>('available');
  const [notes, setNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);

  const initKeyRef = useRef<string | null>(null);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${asset?.id ?? 'new'}`;
    const currentUpdatedAt = asset?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && asset) {
      setCode(asset.code);
      setName(asset.name);
      setCategory(asset.category);
      setOwnershipKind(asset.ownershipKind);
      setSerialNumber(asset.serialNumber);
      setVendorName(asset.vendorName);
      setCurrency(asset.currency);
      setDailyRentalRate(
        normalizeEquipmentMoney(asset.dailyRentalRate ?? '0', asset.currency) ?? '0',
      );
      setStatus(asset.status === 'checked_out' ? 'available' : asset.status);
      setNotes(asset.notes);
    } else {
      const nextCurr = PROJECT_EQUIPMENT_CURRENCIES.includes(
        defaultCurrency as (typeof PROJECT_EQUIPMENT_CURRENCIES)[number],
      )
        ? defaultCurrency
        : 'VND';
      setCode('');
      setName('');
      setCategory('machinery');
      setOwnershipKind('owned');
      setSerialNumber('');
      setVendorName('');
      setCurrency(nextCurr);
      setDailyRentalRate('0');
      setStatus('available');
      setNotes('');
    }
    setFormError(null);
    setStaleConflict(false);
  }, [open, mode, asset, defaultCurrency, waitingReload, snapshotUpdatedAt]);

  const statusEditable = mode === 'create' || !asset || canEditEquipmentAssetStatus(asset);

  const createMutation = useMutation(
    orpc.projects.equipmentAssets.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.assetCreated', { code: res.asset.code }), 'success');
        onSaved(res, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isEquipmentAssetCodeExistsError(err)) {
          setFormError(t('errors.assetCodeExists'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.equipmentAssets.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.assetUpdated', { code: res.asset.code }), 'success');
        onSaved(res, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isEquipmentAssetStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.assetStale'));
          return;
        }
        if (isEquipmentAssetCodeExistsError(err)) {
          setFormError(t('errors.assetCodeExists'));
          return;
        }
        if (isEquipmentAssetCheckedOutError(err)) {
          setFormError(t('errors.assetCheckedOut'));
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

    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError(t('errors.assetNameRequired'));
      return;
    }
    const trimmedRate = dailyRentalRate.trim() || '0';
    if (!isValidEquipmentDailyRate(trimmedRate, currency)) {
      setFormError(t('errors.invalidDailyRate'));
      return;
    }
    const trimmedCode = code.trim();

    if (mode === 'create') {
      createMutation.mutate({
        ...(trimmedCode ? { code: trimmedCode } : {}),
        name: trimmedName,
        category,
        ownershipKind,
        serialNumber: serialNumber.trim(),
        vendorName: vendorName.trim(),
        dailyRentalRate: trimmedRate,
        currency,
        status,
        notes: notes.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (asset) {
      updateMutation.mutate({
        assetId: asset.id,
        expectedUpdatedAt: expectedUpdatedAt || asset.updatedAt,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        name: trimmedName,
        category,
        ownershipKind,
        serialNumber: serialNumber.trim(),
        vendorName: vendorName.trim(),
        dailyRentalRate: trimmedRate,
        currency,
        ...(statusEditable ? { status } : {}),
        notes: notes.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        data-testid="equipment-asset-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('assetForm.createTitle') : t('assetForm.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create'
              ? t('assetForm.createDescription')
              : t('assetForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <Alert variant="destructive" data-testid="equipment-asset-form-error">
              <AlertDescription className="space-y-2">
                <p>{formError}</p>
                {staleConflict && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setWaitingReload(true);
                      setStaleConflict(false);
                      setFormError(null);
                      onReloadLatest();
                    }}
                    data-testid="equipment-asset-reload-btn"
                  >
                    {t('actions.refreshLatest')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={codeId}>{t('assetForm.codeLabel')}</Label>
              <Input
                id={codeId}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                maxLength={PROJECT_EQUIPMENT_ASSET_CODE_MAX}
                placeholder={t('assetForm.codePlaceholder')}
                className="min-h-11"
                data-testid="equipment-asset-form-code"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={categoryId}>{t('assetForm.categoryLabel')}</Label>
              <NativeSelect
                id={categoryId}
                value={category}
                onChange={(e) =>
                  setCategory(e.target.value as ProjectEquipmentAssetCategoryContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-asset-form-category"
              >
                {PROJECT_EQUIPMENT_ASSET_CATEGORIES_CONTRACT.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`category.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={nameId}>{t('assetForm.nameLabel')}</Label>
            <Input
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={PROJECT_EQUIPMENT_ASSET_NAME_MAX}
              placeholder={t('assetForm.namePlaceholder')}
              required
              className="min-h-11"
              data-testid="equipment-asset-form-name"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={ownershipId}>{t('assetForm.ownershipLabel')}</Label>
              <NativeSelect
                id={ownershipId}
                value={ownershipKind}
                onChange={(e) =>
                  setOwnershipKind(e.target.value as ProjectEquipmentAssetOwnershipKindContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-asset-form-ownership"
              >
                {PROJECT_EQUIPMENT_ASSET_OWNERSHIP_KINDS_CONTRACT.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`ownership.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={statusId}>{t('assetForm.statusLabel')}</Label>
              <NativeSelect
                id={statusId}
                value={status}
                disabled={!statusEditable}
                onChange={(e) =>
                  setStatus(e.target.value as ProjectEquipmentAssetUpdatableStatusContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-asset-form-status"
              >
                {PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`assetStatus.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {!statusEditable && (
                <p className="text-xs text-muted-foreground">
                  {t('assetForm.statusCheckedOutHint')}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={rateId}>{t('assetForm.dailyRateLabel')}</Label>
              <Input
                id={rateId}
                type="text"
                inputMode="decimal"
                value={dailyRentalRate}
                onChange={(e) => setDailyRentalRate(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="equipment-asset-form-rate"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={currencyId}>{t('assetForm.currencyLabel')}</Label>
              <NativeSelect
                id={currencyId}
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-asset-form-currency"
              >
                {(currency &&
                !PROJECT_EQUIPMENT_CURRENCIES.includes(
                  currency as (typeof PROJECT_EQUIPMENT_CURRENCIES)[number],
                )
                  ? [...PROJECT_EQUIPMENT_CURRENCIES, currency]
                  : PROJECT_EQUIPMENT_CURRENCIES
                ).map((curr) => (
                  <NativeSelectOption key={curr} value={curr}>
                    {curr}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={serialId}>{t('assetForm.serialLabel')}</Label>
              <Input
                id={serialId}
                value={serialNumber}
                onChange={(e) => setSerialNumber(e.target.value)}
                maxLength={PROJECT_EQUIPMENT_ASSET_SERIAL_MAX}
                placeholder={t('assetForm.serialPlaceholder')}
                className="min-h-11"
                data-testid="equipment-asset-form-serial"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={vendorId}>{t('assetForm.vendorLabel')}</Label>
              <Input
                id={vendorId}
                value={vendorName}
                onChange={(e) => setVendorName(e.target.value)}
                maxLength={PROJECT_EQUIPMENT_ASSET_VENDOR_NAME_MAX}
                placeholder={t('assetForm.vendorPlaceholder')}
                className="min-h-11"
                data-testid="equipment-asset-form-vendor"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={notesId}>{t('assetForm.notesLabel')}</Label>
            <Textarea
              id={notesId}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              maxLength={PROJECT_EQUIPMENT_ASSET_NOTES_MAX}
              placeholder={t('assetForm.notesPlaceholder')}
              rows={3}
              data-testid="equipment-asset-form-notes"
            />
          </div>

          <DialogFooter className="gap-2">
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
              disabled={busy}
              data-testid="equipment-asset-form-submit"
            >
              {mode === 'create' ? t('actions.createAsset') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Check-Out Create / Edit Dialog
// ---------------------------------------------------------------------------

interface EquipmentCheckoutFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  projectCurrency: string;
  checkout: ProjectEquipmentCheckoutView | null;
  availableAssets: readonly ProjectEquipmentAssetView[];
  availableAssetsLoading?: boolean | undefined;
  preselectedAssetId?: string | null | undefined;
  members: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email' | 'role'>[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (res: ProjectEquipmentCheckoutMutateResult, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function EquipmentCheckoutFormDialog({
  mode,
  projectId,
  projectCurrency,
  checkout,
  availableAssets,
  availableAssetsLoading = false,
  preselectedAssetId,
  members,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: EquipmentCheckoutFormDialogProps) {
  const t = useTranslations('projects.equipment');
  const tc = useTranslations('common');
  const fmt = useFormat();

  const assetFieldId = useId();
  const numberFieldId = useId();
  const memberFieldId = useId();
  const custodianNameFieldId = useId();
  const expectedReturnFieldId = useId();
  const conditionFieldId = useId();
  const rateFieldId = useId();
  const currencyFieldId = useId();
  const noteFieldId = useId();

  const [assetId, setAssetId] = useState('');
  const [checkoutNumber, setCheckoutNumber] = useState('');
  const [custodianMemberId, setCustodianMemberId] = useState('');
  const [custodianName, setCustodianName] = useState('');
  const [expectedReturnDate, setExpectedReturnDate] = useState('');
  const [checkoutCondition, setCheckoutCondition] =
    useState<ProjectEquipmentConditionContract>('good');
  const [dailyRentalRate, setDailyRentalRate] = useState('');
  const [currency, setCurrency] = useState(projectCurrency || 'VND');
  const [checkoutNote, setCheckoutNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);

  const initKeyRef = useRef<string | null>(null);
  const autoFilledCustodianNameRef = useRef<string | null>(null);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      autoFilledCustodianNameRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${checkout?.id ?? 'new'}:${preselectedAssetId ?? ''}`;
    const currentUpdatedAt = checkout?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && checkout) {
      setAssetId(checkout.assetId);
      setCheckoutNumber(checkout.checkoutNumber);
      setCustodianMemberId(checkout.custodianMemberId ?? '');
      setCustodianName(checkout.custodianName);
      const matchedMember = checkout.custodianMemberId
        ? members.find((m) => m.userId === checkout.custodianMemberId)
        : undefined;
      const matchedLabel = matchedMember
        ? (matchedMember.displayName || matchedMember.email || '')
        : (checkout.custodianMemberName ?? '');
      autoFilledCustodianNameRef.current =
        matchedLabel !== '' && checkout.custodianName.trim() === matchedLabel
          ? checkout.custodianName
          : null;
      setExpectedReturnDate(checkout.expectedReturnDate ?? '');
      setCheckoutCondition(checkout.checkoutCondition);
      setCurrency(checkout.currency);
      setDailyRentalRate(
        checkout.dailyRentalRate !== null
          ? (normalizeEquipmentMoney(checkout.dailyRentalRate, checkout.currency) ?? '')
          : '',
      );
      setCheckoutNote(checkout.checkoutNote);
    } else {
      const initialAsset = preselectedAssetId
        ? availableAssets.find((a) => a.id === preselectedAssetId)
        : availableAssets[0];
      setAssetId(initialAsset?.id ?? '');
      setCheckoutNumber('');
      setCustodianMemberId('');
      setCustodianName('');
      autoFilledCustodianNameRef.current = null;
      setExpectedReturnDate('');
      setCheckoutCondition('good');
      const nextCurr = initialAsset?.currency ?? (projectCurrency || 'VND');
      setCurrency(nextCurr);
      setDailyRentalRate(
        initialAsset && initialAsset.dailyRentalRate !== null
          ? (normalizeEquipmentMoney(initialAsset.dailyRentalRate, nextCurr) ?? '')
          : '',
      );
      setCheckoutNote('');
    }
    setFormError(null);
    setStaleConflict(false);
  }, [
    open,
    mode,
    checkout,
    availableAssets,
    preselectedAssetId,
    projectCurrency,
    members,
    waitingReload,
    snapshotUpdatedAt,
  ]);

  // Auto-select once async availableAssets arrive if dialog opened before fetch completed
  useEffect(() => {
    if (!open || mode !== 'create' || assetId || availableAssets.length === 0) return;
    const picked = preselectedAssetId
      ? availableAssets.find((a) => a.id === preselectedAssetId)
      : availableAssets[0];
    if (!picked) return;
    setAssetId(picked.id);
    setCurrency(picked.currency);
    setDailyRentalRate(
      picked.dailyRentalRate !== null
        ? (normalizeEquipmentMoney(picked.dailyRentalRate, picked.currency) ?? '')
        : '',
    );
  }, [open, mode, assetId, availableAssets, preselectedAssetId]);

  const minExpectedReturnDate = useMemo(() => {
    if (mode === 'edit' && checkout) {
      const parsed = new Date(checkout.checkedOutAt);
      if (!Number.isNaN(parsed.getTime())) return vietnamToday(parsed);
    }
    return vietnamToday();
  }, [mode, checkout]);

  const handleAssetSelectionChange = (nextAssetId: string) => {
    setAssetId(nextAssetId);
    const picked = availableAssets.find((a) => a.id === nextAssetId);
    if (!picked) return;
    setCurrency(picked.currency);
    setDailyRentalRate(
      picked.dailyRentalRate !== null
        ? (normalizeEquipmentMoney(picked.dailyRentalRate, picked.currency) ?? '')
        : '',
    );
  };

  const handleMemberChange = (nextMemberId: string) => {
    const prevMemberId = custodianMemberId;
    setCustodianMemberId(nextMemberId);
    const prevMember = prevMemberId ? members.find((m) => m.userId === prevMemberId) : undefined;
    const prevMemberLabel = prevMember ? (prevMember.displayName || prevMember.email || '') : '';
    const trimmedCurrent = custodianName.trim();
    const isAutoFilledOrEmpty =
      !trimmedCurrent ||
      (autoFilledCustodianNameRef.current !== null &&
        custodianName === autoFilledCustodianNameRef.current) ||
      (prevMemberLabel !== '' && trimmedCurrent === prevMemberLabel);

    if (!nextMemberId) {
      if (isAutoFilledOrEmpty) {
        setCustodianName('');
        autoFilledCustodianNameRef.current = null;
      }
      return;
    }
    const nextMember = members.find((m) => m.userId === nextMemberId);
    if (nextMember && isAutoFilledOrEmpty) {
      const nextLabel = nextMember.displayName || nextMember.email || '';
      setCustodianName(nextLabel);
      autoFilledCustodianNameRef.current = nextLabel;
    }
  };

  const createMutation = useMutation(
    orpc.projects.equipmentCheckouts.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.checkoutCreated', { number: res.checkout.checkoutNumber }), 'success');
        onSaved(res, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isEquipmentAssetCheckedOutError(err)) {
          setFormError(t('errors.assetCheckedOut'));
          return;
        }
        if (isEquipmentAssetNotAvailableError(err)) {
          setFormError(t('errors.assetNotAvailable'));
          return;
        }
        if (isEquipmentCheckoutNumberExistsError(err)) {
          setFormError(t('errors.checkoutNumberExists'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.equipmentCheckouts.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.checkoutUpdated', { number: res.checkout.checkoutNumber }), 'success');
        onSaved(res, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isEquipmentCheckoutStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.checkoutStale'));
          return;
        }
        if (isEquipmentCheckoutLockedError(err)) {
          setFormError(t('errors.checkoutLocked'));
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

    if (mode === 'create' && !assetId) {
      setFormError(t('errors.checkoutAssetRequired'));
      return;
    }
    const trimmedDate = expectedReturnDate.trim();
    if (trimmedDate && !ISO_DATE_RE.test(trimmedDate)) {
      setFormError(t('errors.invalidDate'));
      return;
    }
    if (trimmedDate && trimmedDate < minExpectedReturnDate) {
      setFormError(t('errors.expectedReturnBeforeCheckout'));
      return;
    }
    const trimmedRate = dailyRentalRate.trim();
    if (trimmedRate && !isValidEquipmentDailyRate(trimmedRate, currency)) {
      setFormError(t('errors.invalidDailyRate'));
      return;
    }

    if (mode === 'create') {
      const trimmedNumber = checkoutNumber.trim();
      createMutation.mutate({
        projectId,
        assetId,
        ...(trimmedNumber ? { checkoutNumber: trimmedNumber } : {}),
        custodianMemberId: custodianMemberId || null,
        custodianName: custodianName.trim(),
        expectedReturnDate: trimmedDate || null,
        checkoutCondition,
        ...(trimmedRate ? { dailyRentalRate: trimmedRate, currency } : {}),
        checkoutNote: checkoutNote.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (checkout) {
      const currencyChanged = currency !== checkout.currency;
      if (currencyChanged && !trimmedRate) {
        setFormError(t('errors.invalidDailyRate'));
        return;
      }
      updateMutation.mutate({
        projectId,
        checkoutId: checkout.id,
        expectedUpdatedAt: expectedUpdatedAt || checkout.updatedAt,
        custodianMemberId: custodianMemberId || null,
        custodianName: custodianName.trim(),
        expectedReturnDate: trimmedDate || null,
        checkoutCondition,
        ...(trimmedRate ? { dailyRentalRate: trimmedRate, currency } : {}),
        checkoutNote: checkoutNote.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        data-testid={
          mode === 'create'
            ? 'equipment-checkout-create-dialog'
            : 'equipment-checkout-edit-dialog'
        }
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create'
              ? t('checkoutForm.createTitle')
              : t('checkoutForm.editTitle', { number: checkout?.checkoutNumber ?? '' })}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create'
              ? t('checkoutForm.createDescription')
              : t('checkoutForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <Alert variant="destructive" data-testid="equipment-checkout-form-error">
              <AlertDescription className="space-y-2">
                <p>{formError}</p>
                {staleConflict && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setWaitingReload(true);
                      setStaleConflict(false);
                      setFormError(null);
                      onReloadLatest();
                    }}
                    data-testid="equipment-checkout-reload-btn"
                  >
                    {t('actions.refreshLatest')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          {mode === 'create' && (
            <div className="space-y-1.5">
              <Label htmlFor={assetFieldId}>{t('checkoutForm.assetLabel')}</Label>
              {availableAssets.length === 0 && availableAssetsLoading ? (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="equipment-loading-available-assets"
                >
                  {t('checkoutForm.loadingAssets')}
                </p>
              ) : availableAssets.length === 0 ? (
                <Alert data-testid="equipment-no-available-assets-alert">
                  <AlertDescription>{t('checkoutForm.noAvailableAssets')}</AlertDescription>
                </Alert>
              ) : (
                <NativeSelect
                  id={assetFieldId}
                  value={assetId}
                  onChange={(e) => handleAssetSelectionChange(e.target.value)}
                  className="w-full [&>select]:min-h-11"
                  data-testid="equipment-checkout-form-asset"
                >
                  <NativeSelectOption value="">
                    {t('checkoutForm.assetPlaceholder')}
                  </NativeSelectOption>
                  {availableAssets.map((a) => {
                    const rateText = formatNormalizedMoney(a.dailyRentalRate, a.currency, fmt.money);
                    const suffix = rateText
                      ? ` (${t(`category.${a.category}`)} | ${t(`ownership.${a.ownershipKind}`)} | ${rateText})`
                      : ` (${t(`category.${a.category}`)} | ${t(`ownership.${a.ownershipKind}`)})`;
                    return (
                      <NativeSelectOption key={a.id} value={a.id}>
                        {`${a.code} - ${a.name}${suffix}`}
                      </NativeSelectOption>
                    );
                  })}
                </NativeSelect>
              )}
            </div>
          )}

          {mode === 'create' && (
            <div className="space-y-1.5">
              <Label htmlFor={numberFieldId}>{t('checkoutForm.numberLabel')}</Label>
              <Input
                id={numberFieldId}
                value={checkoutNumber}
                onChange={(e) => setCheckoutNumber(e.target.value)}
                maxLength={PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX}
                placeholder={t('checkoutForm.numberPlaceholder')}
                className="min-h-11"
                data-testid="equipment-checkout-form-number"
              />
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={memberFieldId}>{t('checkoutForm.custodianMemberLabel')}</Label>
              <NativeSelect
                id={memberFieldId}
                value={custodianMemberId}
                onChange={(e) => handleMemberChange(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-checkout-form-member"
              >
                <NativeSelectOption value="">
                  {t('checkoutForm.custodianMemberNone')}
                </NativeSelectOption>
                {members.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {m.displayName || m.email || m.userId}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={custodianNameFieldId}>{t('checkoutForm.custodianNameLabel')}</Label>
              <Input
                id={custodianNameFieldId}
                value={custodianName}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustodianName(next);
                  if (next !== autoFilledCustodianNameRef.current) {
                    autoFilledCustodianNameRef.current = null;
                  }
                }}
                maxLength={PROJECT_EQUIPMENT_CHECKOUT_CUSTODIAN_NAME_MAX}
                placeholder={t('checkoutForm.custodianNamePlaceholder')}
                className="min-h-11"
                data-testid="equipment-checkout-form-custodian"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={expectedReturnFieldId}>
                {t('checkoutForm.expectedReturnLabel')}
              </Label>
              <Input
                id={expectedReturnFieldId}
                type="date"
                min={minExpectedReturnDate}
                value={expectedReturnDate}
                onChange={(e) => setExpectedReturnDate(e.target.value)}
                className="min-h-11"
                data-testid="equipment-checkout-form-expected-return"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={conditionFieldId}>{t('checkoutForm.conditionLabel')}</Label>
              <NativeSelect
                id={conditionFieldId}
                value={checkoutCondition}
                onChange={(e) =>
                  setCheckoutCondition(e.target.value as ProjectEquipmentConditionContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-checkout-form-condition"
              >
                {PROJECT_EQUIPMENT_CONDITIONS_CONTRACT.map((cond) => (
                  <NativeSelectOption key={cond} value={cond}>
                    {t(`condition.${cond}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={rateFieldId}>{t('checkoutForm.dailyRateLabel')}</Label>
              <Input
                id={rateFieldId}
                type="text"
                inputMode="decimal"
                value={dailyRentalRate}
                onChange={(e) => setDailyRentalRate(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="equipment-checkout-form-rate"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={currencyFieldId}>{t('checkoutForm.currencyLabel')}</Label>
              <NativeSelect
                id={currencyFieldId}
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-checkout-form-currency"
              >
                {(currency &&
                !PROJECT_EQUIPMENT_CURRENCIES.includes(
                  currency as (typeof PROJECT_EQUIPMENT_CURRENCIES)[number],
                )
                  ? [...PROJECT_EQUIPMENT_CURRENCIES, currency]
                  : PROJECT_EQUIPMENT_CURRENCIES
                ).map((curr) => (
                  <NativeSelectOption key={curr} value={curr}>
                    {curr}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={noteFieldId}>{t('checkoutForm.noteLabel')}</Label>
            <Textarea
              id={noteFieldId}
              value={checkoutNote}
              onChange={(e) => setCheckoutNote(e.target.value)}
              maxLength={PROJECT_EQUIPMENT_CHECKOUT_NOTE_MAX}
              placeholder={t('checkoutForm.notePlaceholder')}
              rows={3}
              data-testid="equipment-checkout-form-note"
            />
          </div>

          <DialogFooter className="gap-2">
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
              disabled={
                busy ||
                (mode === 'create' &&
                  (availableAssetsLoading || availableAssets.length === 0 || !assetId))
              }
              data-testid="equipment-checkout-form-submit"
            >
              {mode === 'create' ? t('actions.createCheckout') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Return / Lost-Damaged Dialog (Human Confirmation + Optional Expense Handoff)
// ---------------------------------------------------------------------------

interface ReturnCheckoutDialogProps {
  projectId: string;
  projectStatus: ProjectStatus;
  projectCurrency: string;
  isTemplate: boolean;
  canManageCatalog: boolean;
  checkout: ProjectEquipmentCheckoutView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReturned: (res: ProjectEquipmentCheckoutMutateResult) => void;
  onReloadLatest: () => void;
}

function ReturnCheckoutDialog({
  projectId,
  projectStatus,
  projectCurrency,
  isTemplate,
  canManageCatalog,
  checkout,
  open,
  onOpenChange,
  onReturned,
  onReloadLatest,
}: ReturnCheckoutDialogProps) {
  const t = useTranslations('projects.equipment');
  const tc = useTranslations('common');
  const fmt = useFormat();

  const outcomeId = useId();
  const conditionId = useId();
  const rentalDaysId = useId();
  const nextStatusId = useId();
  const noteId = useId();
  const recordExpenseId = useId();
  const billableId = useId();

  const [outcome, setOutcome] = useState<ProjectEquipmentCheckoutReturnOutcomeContract>('returned');
  const [returnCondition, setReturnCondition] =
    useState<ProjectEquipmentConditionContract>('good');
  const [rentalDaysText, setRentalDaysText] = useState('1');
  const [nextAssetStatus, setNextAssetStatus] =
    useState<ProjectEquipmentAssetUpdatableStatusContract>('available');
  const [returnNote, setReturnNote] = useState('');
  const [recordExpense, setRecordExpense] = useState(false);
  const [expenseBillable, setExpenseBillable] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);

  const initKeyRef = useRef<string | null>(null);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  useEffect(() => {
    if (!open || !checkout) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = checkout.id;
    const currentUpdatedAt = checkout.updatedAt;
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    const elapsed = computeElapsedRentalDaysClient(checkout.checkedOutAt, new Date());
    setOutcome('returned');
    setReturnCondition('good');
    setRentalDaysText(String(elapsed));
    setNextAssetStatus('available');
    setReturnNote('');
    // Human-confirmed expense handoff MUST start unchecked every time.
    setRecordExpense(false);
    setExpenseBillable(false);
    setFormError(null);
    setStaleConflict(false);
  }, [open, checkout, waitingReload, snapshotUpdatedAt]);

  const parsedRentalDays = useMemo(() => {
    const trimmed = rentalDaysText.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    if (!Number.isInteger(num) || num < 0 || num > PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX) {
      return null;
    }
    return num;
  }, [rentalDaysText]);

  const rentalPreview = useMemo(() => {
    if (!checkout || parsedRentalDays === null) return null;
    return computeRentalTotalPreview({
      dailyRentalRate: checkout.dailyRentalRate,
      rentalDays: parsedRentalDays,
      currency: checkout.currency,
    });
  }, [checkout, parsedRentalDays]);

  const expenseGate = useMemo(
    () =>
      evaluateRecordExpenseGate({
        rentalTotalPositive: rentalPreview?.isPositive === true,
        checkoutCurrency: checkout?.currency ?? projectCurrency,
        projectCurrency,
        projectStatus,
        isTemplate,
      }),
    [rentalPreview, checkout?.currency, projectCurrency, projectStatus, isTemplate],
  );

  // Never keep recordExpense checked if conditions change and disable it.
  useEffect(() => {
    if (!expenseGate.allowed && recordExpense) {
      setRecordExpense(false);
      setExpenseBillable(false);
    }
  }, [expenseGate.allowed, recordExpense]);

  const handleOutcomeChange = (nextOutcome: ProjectEquipmentCheckoutReturnOutcomeContract) => {
    setOutcome(nextOutcome);
    const nextCond: ProjectEquipmentConditionContract =
      nextOutcome === 'lost_damaged' ? 'damaged' : returnCondition;
    if (nextOutcome === 'lost_damaged') {
      setReturnCondition('damaged');
    }
    const defaultStatus = defaultPostReturnAssetStatus(nextOutcome, nextCond);
    if (
      !isPostReturnAssetStatusAllowed(nextAssetStatus, {
        outcome: nextOutcome,
        returnCondition: nextCond,
        canManageCatalog,
      }) ||
      nextOutcome === 'lost_damaged'
    ) {
      setNextAssetStatus(defaultStatus);
    }
  };

  const handleConditionChange = (nextCond: ProjectEquipmentConditionContract) => {
    setReturnCondition(nextCond);
    if (
      !isPostReturnAssetStatusAllowed(nextAssetStatus, {
        outcome,
        returnCondition: nextCond,
        canManageCatalog,
      }) ||
      nextCond === 'damaged'
    ) {
      setNextAssetStatus(defaultPostReturnAssetStatus(outcome, nextCond));
    }
  };

  const returnMutation = useMutation(
    orpc.projects.equipmentCheckouts.returnCheckout.mutationOptions({
      onSuccess: (res) => {
        toast(
          res.expenseId
            ? t('toasts.checkoutReturnedWithExpense', { number: res.checkout.checkoutNumber })
            : t('toasts.checkoutReturned', { number: res.checkout.checkoutNumber }),
          'success',
        );
        onReturned(res);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isEquipmentCheckoutStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.checkoutStale'));
          return;
        }
        if (isEquipmentCheckoutLockedError(err)) {
          setFormError(t('errors.checkoutLocked'));
          return;
        }
        if (isEquipmentExpenseCurrencyMismatchError(err)) {
          setFormError(t('errors.expenseCurrencyMismatch'));
          return;
        }
        if (isEquipmentExpenseZeroTotalError(err)) {
          setFormError(t('errors.expenseZeroTotal'));
          return;
        }
        if (isEquipmentReturnBeforeCheckoutError(err)) {
          setFormError(t('errors.returnBeforeCheckout'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!checkout) return;
    setFormError(null);
    setStaleConflict(false);

    if (parsedRentalDays === null) {
      setFormError(t('errors.invalidRentalDays'));
      return;
    }

    const shouldRecordExpense = expenseGate.allowed && recordExpense;
    returnMutation.mutate({
      projectId,
      checkoutId: checkout.id,
      expectedUpdatedAt: expectedUpdatedAt || checkout.updatedAt,
      outcome,
      returnCondition,
      rentalDays: parsedRentalDays,
      nextAssetStatus,
      returnNote: returnNote.trim(),
      recordExpense: shouldRecordExpense,
      expenseBillable: shouldRecordExpense ? expenseBillable : false,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const rateDisplay = checkout
    ? formatNormalizedMoney(checkout.dailyRentalRate, checkout.currency, fmt.money)
    : null;
  const totalDisplay =
    checkout && rentalPreview
      ? fmt.money(rentalPreview.displayValue, checkout.currency)
      : null;

  const disabledReasonText = useMemo(() => {
    if (expenseGate.allowed || !expenseGate.reason) return null;
    if (expenseGate.reason === 'template') return t('returnDialog.recordExpenseDisabledTemplate');
    if (expenseGate.reason === 'archived') return t('returnDialog.recordExpenseDisabledArchived');
    if (expenseGate.reason === 'currency_mismatch') {
      return t('returnDialog.recordExpenseDisabledCurrency', {
        checkoutCurrency: checkout?.currency ?? '',
        projectCurrency,
      });
    }
    return t('returnDialog.recordExpenseDisabledZero');
  }, [expenseGate, checkout?.currency, projectCurrency, t]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        data-testid="equipment-return-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {t('returnDialog.title', { number: checkout?.checkoutNumber ?? '' })}
          </DialogTitle>
          <DialogDescription>
            {t('returnDialog.description', {
              asset: checkout ? `${checkout.assetCode} - ${checkout.assetName}` : '',
            })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <Alert variant="destructive" data-testid="equipment-return-error">
              <AlertDescription className="space-y-2">
                <p>{formError}</p>
                {staleConflict && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      setWaitingReload(true);
                      setStaleConflict(false);
                      setFormError(null);
                      onReloadLatest();
                    }}
                    data-testid="equipment-return-reload-btn"
                  >
                    {t('actions.refreshLatest')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={outcomeId}>{t('returnDialog.outcomeLabel')}</Label>
              <NativeSelect
                id={outcomeId}
                value={outcome}
                onChange={(e) =>
                  handleOutcomeChange(
                    e.target.value as ProjectEquipmentCheckoutReturnOutcomeContract,
                  )
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-return-outcome"
              >
                {PROJECT_EQUIPMENT_CHECKOUT_RETURN_OUTCOMES_CONTRACT.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {opt === 'returned'
                      ? t('returnDialog.outcomeReturned')
                      : t('returnDialog.outcomeLostDamaged')}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={conditionId}>{t('returnDialog.conditionLabel')}</Label>
              <NativeSelect
                id={conditionId}
                value={returnCondition}
                onChange={(e) =>
                  handleConditionChange(e.target.value as ProjectEquipmentConditionContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-return-condition"
              >
                {PROJECT_EQUIPMENT_CONDITIONS_CONTRACT.map((cond) => (
                  <NativeSelectOption key={cond} value={cond}>
                    {t(`condition.${cond}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={rentalDaysId}>{t('returnDialog.rentalDaysLabel')}</Label>
              <Input
                id={rentalDaysId}
                type="number"
                min={0}
                max={PROJECT_EQUIPMENT_CHECKOUT_RENTAL_DAYS_MAX}
                step={1}
                value={rentalDaysText}
                onChange={(e) => setRentalDaysText(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="equipment-return-days"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={nextStatusId}>{t('returnDialog.nextAssetStatusLabel')}</Label>
              <NativeSelect
                id={nextStatusId}
                value={nextAssetStatus}
                onChange={(e) =>
                  setNextAssetStatus(
                    e.target.value as ProjectEquipmentAssetUpdatableStatusContract,
                  )
                }
                className="w-full [&>select]:min-h-11"
                data-testid="equipment-return-next-status"
              >
                {PROJECT_EQUIPMENT_ASSET_UPDATABLE_STATUSES_CONTRACT.map((st) => {
                  const allowed = isPostReturnAssetStatusAllowed(st, {
                    outcome,
                    returnCondition,
                    canManageCatalog,
                  });
                  return (
                    <NativeSelectOption key={st} value={st} disabled={!allowed}>
                      {t(`assetStatus.${st}`)}
                    </NativeSelectOption>
                  );
                })}
              </NativeSelect>
              {!canManageCatalog && (
                <p className="text-xs text-muted-foreground">
                  {t('returnDialog.adminOnlyStatusHint')}
                </p>
              )}
            </div>
          </div>

          {/* Decimal.js Rental Total Preview */}
          <div
            className="rounded-lg border border-border bg-muted/40 p-3.5"
            data-testid="equipment-return-rental-preview"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">
                {t('returnDialog.rentalPreviewTitle')}
              </span>
              <span
                className="text-base font-semibold tabular-nums text-foreground"
                data-testid="equipment-return-rental-total"
              >
                {totalDisplay ?? t('checkouts.noValue')}
              </span>
            </div>
            {rateDisplay !== null && parsedRentalDays !== null && (
              <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                {t('returnDialog.rentalPreviewFormula', {
                  rate: rateDisplay,
                  days: String(parsedRentalDays),
                })}
              </p>
            )}
          </div>

          {/* Optional Human-Confirmed Expense Handoff (Unchecked by Default) */}
          <div className="space-y-2 rounded-lg border border-border p-3.5">
            <div className="flex items-start gap-3">
              <Checkbox
                id={recordExpenseId}
                checked={recordExpense}
                disabled={!expenseGate.allowed}
                onCheckedChange={(checked) => {
                  const next = checked === true;
                  setRecordExpense(next);
                  if (!next) setExpenseBillable(false);
                }}
                className="mt-0.5"
                data-testid="equipment-return-record-expense"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <Label
                  htmlFor={recordExpenseId}
                  className={cn(
                    'cursor-pointer text-sm font-medium leading-snug',
                    !expenseGate.allowed && 'cursor-not-allowed text-muted-foreground',
                  )}
                >
                  {t('returnDialog.recordExpenseLabel')}
                </Label>
                {disabledReasonText && (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="equipment-return-expense-disabled-reason"
                  >
                    {disabledReasonText}
                  </p>
                )}
              </div>
            </div>

            {expenseGate.allowed && recordExpense && (
              <div className="flex items-start gap-3 pl-7">
                <Checkbox
                  id={billableId}
                  checked={expenseBillable}
                  onCheckedChange={(checked) => setExpenseBillable(checked === true)}
                  className="mt-0.5"
                  data-testid="equipment-return-expense-billable"
                />
                <Label htmlFor={billableId} className="cursor-pointer text-xs text-muted-foreground">
                  {t('returnDialog.recordExpenseBillableLabel')}
                </Label>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={noteId}>{t('returnDialog.noteLabel')}</Label>
            <Textarea
              id={noteId}
              value={returnNote}
              onChange={(e) => setReturnNote(e.target.value)}
              maxLength={PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX}
              placeholder={t('returnDialog.notePlaceholder')}
              rows={3}
              data-testid="equipment-return-note"
            />
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              disabled={returnMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              variant={outcome === 'lost_damaged' ? 'destructive' : 'default'}
              className="min-h-11"
              disabled={returnMutation.isPending}
              data-testid="equipment-return-submit"
            >
              {outcome === 'lost_damaged'
                ? t('actions.confirmLostDamaged')
                : t('actions.confirmReturn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Studio Panel
// ---------------------------------------------------------------------------

export function ProjectEquipmentPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  projectCurrency = 'VND',
  isTemplate = false,
  canManage,
  members = [],
  onOpenExpensesTab,
  advisorSlot,
  initialCheckoutListData,
  initialCheckoutDetailData,
  initialAssetListData,
  initialAssetDetailData,
  doApiFetch,
  searchDebounceMs = 250,
}: ProjectEquipmentPanelProps) {
  const t = useTranslations('projects.equipment');
  const tc = useTranslations('common');
  const fmt = useFormat();
  const queryClient = useQueryClient();

  const [activeWorkspace, setActiveWorkspace] = useState<'checkouts' | 'catalog'>('checkouts');

  // Check-Outs filter & pagination state
  const [checkoutStatusFilter, setCheckoutStatusFilter] = useState<
    'all' | ProjectEquipmentCheckoutStatusContract
  >('all');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [checkoutSearchDraft, setCheckoutSearchDraft] = useState('');
  const [checkoutSearchQuery, setCheckoutSearchQuery] = useState('');
  const [checkoutLimit, setCheckoutLimit] = useState(PROJECT_EQUIPMENT_CHECKOUT_INITIAL_LIMIT);
  const [selectedCheckoutId, setSelectedCheckoutId] = useState<string>(
    () =>
      initialCheckoutDetailData?.checkout.id ??
      initialCheckoutListData?.items[0]?.id ??
      '',
  );
  const pendingSelectCheckoutIdRef = useRef<string | null>(null);

  // Catalog filter & pagination state
  const [assetStatusFilter, setAssetStatusFilter] = useState<
    'all' | ProjectEquipmentAssetStatusContract
  >('all');
  const [assetCategoryFilter, setAssetCategoryFilter] = useState<
    'all' | ProjectEquipmentAssetCategoryContract
  >('all');
  const [assetOwnershipFilter, setAssetOwnershipFilter] = useState<
    'all' | ProjectEquipmentAssetOwnershipKindContract
  >('all');
  const [assetSearchDraft, setAssetSearchDraft] = useState('');
  const [assetSearchQuery, setAssetSearchQuery] = useState('');
  const [assetLimit, setAssetLimit] = useState(PROJECT_EQUIPMENT_ASSET_INITIAL_LIMIT);
  const [selectedAssetId, setSelectedAssetId] = useState<string>(
    () =>
      initialAssetDetailData?.asset.id ?? initialAssetListData?.items[0]?.id ?? '',
  );
  const pendingSelectAssetIdRef = useRef<string | null>(null);

  // Dialog states
  const [assetFormOpen, setAssetFormOpen] = useState(false);
  const [assetFormMode, setAssetFormMode] = useState<'create' | 'edit'>('create');
  const [assetFormTarget, setAssetFormTarget] = useState<ProjectEquipmentAssetView | null>(null);
  const [deleteAssetTarget, setDeleteAssetTarget] = useState<ProjectEquipmentAssetView | null>(
    null,
  );
  const [deleteAssetError, setDeleteAssetError] = useState<string | null>(null);

  const [checkoutFormOpen, setCheckoutFormOpen] = useState(false);
  const [checkoutFormMode, setCheckoutFormMode] = useState<'create' | 'edit'>('create');
  const [checkoutFormTarget, setCheckoutFormTarget] =
    useState<ProjectEquipmentCheckoutView | null>(null);
  const [preselectedAsset, setPreselectedAsset] = useState<ProjectEquipmentAssetView | null>(null);

  const [returnTarget, setReturnTarget] = useState<ProjectEquipmentCheckoutView | null>(null);
  const [cancelTarget, setCancelTarget] = useState<ProjectEquipmentCheckoutView | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelStaleConflict, setCancelStaleConflict] = useState(false);

  // Photo gallery & upload state
  const [photoKindFilter, setPhotoKindFilter] = useState<
    'all' | ProjectEquipmentPhotoKindContract
  >('all');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadKind, setUploadKind] = useState<ProjectEquipmentPhotoKindContract>('checkout');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [confirmDeletePhotoId, setConfirmDeletePhotoId] = useState<string | null>(null);
  const [deletePhotoError, setDeletePhotoError] = useState<string | null>(null);
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [downloadingPhotoId, setDownloadingPhotoId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [photoBlobMap, setPhotoBlobMap] = useState<
    Record<string, { url: string | null; blob: Blob | null; loading: boolean; error: boolean }>
  >({});
  const [photoRetryNonce, setPhotoRetryNonce] = useState(0);
  const objectUrlMapRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const selectedCheckoutIdRef = useRef(selectedCheckoutId);
  selectedCheckoutIdRef.current = selectedCheckoutId;
  const scopeKeyRef = useRef(`${slug}:${projectId}`);

  // Debounce search inputs
  useEffect(() => {
    if (searchDebounceMs <= 0) {
      setCheckoutSearchQuery(checkoutSearchDraft.trim());
      return;
    }
    const handle = setTimeout(() => {
      setCheckoutSearchQuery(checkoutSearchDraft.trim());
    }, searchDebounceMs);
    return () => clearTimeout(handle);
  }, [checkoutSearchDraft, searchDebounceMs]);

  useEffect(() => {
    if (searchDebounceMs <= 0) {
      setAssetSearchQuery(assetSearchDraft.trim());
      return;
    }
    const handle = setTimeout(() => {
      setAssetSearchQuery(assetSearchDraft.trim());
    }, searchDebounceMs);
    return () => clearTimeout(handle);
  }, [assetSearchDraft, searchDebounceMs]);

  // Revoke all object URLs on unmount
  useEffect(() => {
    mountedRef.current = true;
    const urls = objectUrlMapRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls.values()) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  // Reset scope state when project or org changes
  useEffect(() => {
    const nextScope = `${slug}:${projectId}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    for (const url of objectUrlMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    objectUrlMapRef.current.clear();
    setPhotoBlobMap({});
    setSelectedCheckoutId(
      initialCheckoutDetailData?.checkout.id ?? initialCheckoutListData?.items[0]?.id ?? '',
    );
    setSelectedAssetId(
      initialAssetDetailData?.asset.id ?? initialAssetListData?.items[0]?.id ?? '',
    );
    setAssetFormOpen(false);
    setAssetFormTarget(null);
    setDeleteAssetTarget(null);
    setCheckoutFormOpen(false);
    setCheckoutFormTarget(null);
    setPreselectedAsset(null);
    setReturnTarget(null);
    setCancelTarget(null);
    setCancelReason('');
    setCancelError(null);
    setCancelStaleConflict(false);
    setLightboxPhotoId(null);
    setConfirmDeletePhotoId(null);
    setDeletePhotoError(null);
    setUploadError(null);
    pendingSelectCheckoutIdRef.current = null;
    pendingSelectAssetIdRef.current = null;
  }, [
    slug,
    projectId,
    initialCheckoutDetailData,
    initialCheckoutListData,
    initialAssetDetailData,
    initialAssetListData,
  ]);

  const hasCheckoutFilters =
    checkoutStatusFilter !== 'all' || overdueOnly || Boolean(checkoutSearchQuery);
  const hasAssetFilters =
    assetStatusFilter !== 'all' ||
    assetCategoryFilter !== 'all' ||
    assetOwnershipFilter !== 'all' ||
    Boolean(assetSearchQuery);

  const checkoutListInput = useMemo(
    () => ({
      projectId,
      ...(checkoutStatusFilter !== 'all' ? { status: checkoutStatusFilter } : {}),
      overdueOnly,
      ...(checkoutSearchQuery ? { search: checkoutSearchQuery } : {}),
      limit: checkoutLimit,
    }),
    [projectId, checkoutStatusFilter, overdueOnly, checkoutSearchQuery, checkoutLimit],
  );

  const checkoutListQuery = useQuery({
    ...orpc.projects.equipmentCheckouts.list.queryOptions({ input: checkoutListInput }),
    ...(initialCheckoutListData &&
    !hasCheckoutFilters &&
    checkoutLimit === PROJECT_EQUIPMENT_CHECKOUT_INITIAL_LIMIT
      ? { initialData: initialCheckoutListData }
      : {}),
    retry: false,
  });

  const assetListInput = useMemo(
    () => ({
      ...(assetStatusFilter !== 'all' ? { status: assetStatusFilter } : {}),
      ...(assetCategoryFilter !== 'all' ? { category: assetCategoryFilter } : {}),
      ...(assetOwnershipFilter !== 'all' ? { ownershipKind: assetOwnershipFilter } : {}),
      ...(assetSearchQuery ? { search: assetSearchQuery } : {}),
      limit: assetLimit,
    }),
    [assetStatusFilter, assetCategoryFilter, assetOwnershipFilter, assetSearchQuery, assetLimit],
  );

  const assetListQuery = useQuery({
    ...orpc.projects.equipmentAssets.list.queryOptions({ input: assetListInput }),
    ...(initialAssetListData &&
    !hasAssetFilters &&
    assetLimit === PROJECT_EQUIPMENT_ASSET_INITIAL_LIMIT
      ? { initialData: initialAssetListData }
      : {}),
    retry: false,
  });

  const availableAssetsQuery = useQuery({
    ...orpc.projects.equipmentAssets.list.queryOptions({
      input: { status: 'available', limit: PROJECT_EQUIPMENT_ASSET_MAX_LIMIT },
    }),
    enabled: checkoutFormOpen && checkoutFormMode === 'create',
    retry: false,
  });

  const checkouts = checkoutListQuery.data?.items ?? [];
  const assets = assetListQuery.data?.items ?? [];

  const summary: ProjectEquipmentCheckoutSummary =
    checkoutListQuery.data?.summary ?? emptyEquipmentSummary(projectId);

  const canManageCatalog =
    assetListQuery.data?.canManageCatalog ?? initialAssetListData?.canManageCatalog ?? false;

  // Manager privilege on this project (server returns false for archived in `list.canManage`,
  // while `canManage` prop reflects manager role for archived return/cancel actions).
  const isProjectManager = canManage || checkoutListQuery.data?.canManage === true;
  const projectGateOpts = useMemo(
    () => ({ canManage: isProjectManager, projectStatus, isTemplate }),
    [isProjectManager, projectStatus, isTemplate],
  );
  const allowCreateCheckout = canCreateEquipmentCheckout(projectGateOpts);
  const isArchived = projectStatus === 'archived';

  // Sync selected checkout with visible list
  useEffect(() => {
    if (checkoutListQuery.data === undefined) return;
    const pendingId = pendingSelectCheckoutIdRef.current;
    if (pendingId) {
      if (checkouts.some((item) => item.id === pendingId)) {
        pendingSelectCheckoutIdRef.current = null;
        if (selectedCheckoutId !== pendingId) setSelectedCheckoutId(pendingId);
        return;
      }
      if (checkoutListQuery.isFetching) return;
      pendingSelectCheckoutIdRef.current = null;
    }
    if (checkouts.length === 0) {
      if (selectedCheckoutId !== '') setSelectedCheckoutId('');
      return;
    }
    if (!checkouts.some((item) => item.id === selectedCheckoutId)) {
      setSelectedCheckoutId(checkouts[0]!.id);
    }
  }, [checkouts, selectedCheckoutId, checkoutListQuery.data, checkoutListQuery.isFetching]);

  // Sync selected asset with catalog list
  useEffect(() => {
    if (assetListQuery.data === undefined) return;
    const pendingId = pendingSelectAssetIdRef.current;
    if (pendingId) {
      if (assets.some((item) => item.id === pendingId)) {
        pendingSelectAssetIdRef.current = null;
        if (selectedAssetId !== pendingId) setSelectedAssetId(pendingId);
        return;
      }
      if (assetListQuery.isFetching) return;
      pendingSelectAssetIdRef.current = null;
    }
    if (assets.length === 0) {
      if (selectedAssetId !== '') setSelectedAssetId('');
      return;
    }
    if (!assets.some((item) => item.id === selectedAssetId)) {
      setSelectedAssetId(assets[0]!.id);
    }
  }, [assets, selectedAssetId, assetListQuery.data, assetListQuery.isFetching]);

  const checkoutDetailQuery = useQuery({
    ...orpc.projects.equipmentCheckouts.get.queryOptions({
      input: { projectId, checkoutId: selectedCheckoutId },
    }),
    enabled: activeWorkspace === 'checkouts' && Boolean(selectedCheckoutId),
    ...(initialCheckoutDetailData &&
    initialCheckoutDetailData.checkout.id === selectedCheckoutId
      ? { initialData: initialCheckoutDetailData }
      : {}),
    retry: false,
  });

  const assetDetailQuery = useQuery({
    ...orpc.projects.equipmentAssets.get.queryOptions({
      input: { assetId: selectedAssetId },
    }),
    enabled: activeWorkspace === 'catalog' && Boolean(selectedAssetId),
    ...(initialAssetDetailData && initialAssetDetailData.asset.id === selectedAssetId
      ? { initialData: initialAssetDetailData }
      : {}),
    retry: false,
  });

  const activeCheckout: ProjectEquipmentCheckoutView | null = useMemo(() => {
    if (checkoutDetailQuery.data?.checkout.id === selectedCheckoutId) {
      return checkoutDetailQuery.data.checkout;
    }
    return checkouts.find((item) => item.id === selectedCheckoutId) ?? null;
  }, [checkoutDetailQuery.data, checkouts, selectedCheckoutId]);

  const activePhotos: readonly ProjectEquipmentPhotoItem[] = useMemo(() => {
    if (checkoutDetailQuery.data?.checkout.id === selectedCheckoutId) {
      return checkoutDetailQuery.data.photos;
    }
    return [];
  }, [checkoutDetailQuery.data, selectedCheckoutId]);

  const activeAsset: ProjectEquipmentAssetView | null = useMemo(() => {
    if (assetDetailQuery.data?.asset.id === selectedAssetId) {
      return assetDetailQuery.data.asset;
    }
    return assets.find((item) => item.id === selectedAssetId) ?? null;
  }, [assetDetailQuery.data, assets, selectedAssetId]);

  const activeAssetRecentCheckouts: readonly ProjectEquipmentCheckoutView[] = useMemo(() => {
    if (assetDetailQuery.data?.asset.id === selectedAssetId) {
      return assetDetailQuery.data.recentCheckouts;
    }
    return [];
  }, [assetDetailQuery.data, selectedAssetId]);

  // Resolve fresh snapshots by entity ID for open dialogs
  const resolvedAssetFormTarget = useMemo(() => {
    if (assetFormMode !== 'edit' || !assetFormTarget) return null;
    if (assetDetailQuery.data?.asset.id === assetFormTarget.id) {
      return assetDetailQuery.data.asset;
    }
    return assets.find((a) => a.id === assetFormTarget.id) ?? assetFormTarget;
  }, [assetFormMode, assetFormTarget, assetDetailQuery.data, assets]);

  const resolvedCheckoutFormTarget = useMemo(() => {
    if (checkoutFormMode !== 'edit' || !checkoutFormTarget) return null;
    if (checkoutDetailQuery.data?.checkout.id === checkoutFormTarget.id) {
      return checkoutDetailQuery.data.checkout;
    }
    return checkouts.find((c) => c.id === checkoutFormTarget.id) ?? checkoutFormTarget;
  }, [checkoutFormMode, checkoutFormTarget, checkoutDetailQuery.data, checkouts]);

  const resolvedReturnTarget = useMemo(() => {
    if (!returnTarget) return null;
    if (checkoutDetailQuery.data?.checkout.id === returnTarget.id) {
      return checkoutDetailQuery.data.checkout;
    }
    return checkouts.find((c) => c.id === returnTarget.id) ?? returnTarget;
  }, [returnTarget, checkoutDetailQuery.data, checkouts]);

  const resolvedCancelTarget = useMemo(() => {
    if (!cancelTarget) return null;
    if (checkoutDetailQuery.data?.checkout.id === cancelTarget.id) {
      return checkoutDetailQuery.data.checkout;
    }
    return checkouts.find((c) => c.id === cancelTarget.id) ?? cancelTarget;
  }, [cancelTarget, checkoutDetailQuery.data, checkouts]);

  const availableAssetsForDialog = useMemo<readonly ProjectEquipmentAssetView[]>(() => {
    const base = availableAssetsQuery.data?.items ?? assets.filter((a) => a.status === 'available');
    if (
      preselectedAsset &&
      preselectedAsset.status === 'available' &&
      !base.some((a) => a.id === preselectedAsset.id)
    ) {
      return [preselectedAsset, ...base];
    }
    return base;
  }, [availableAssetsQuery.data, assets, preselectedAsset]);

  // Reset per-checkout photo transient state when switching selection
  useEffect(() => {
    setPhotoKindFilter('all');
    setUploadFile(null);
    setUploadCaption('');
    setUploadError(null);
    setConfirmDeletePhotoId(null);
    setDeletePhotoError(null);
    setLightboxPhotoId(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [selectedCheckoutId]);

  // Lazy thumbnail fetch with bounded concurrency + strict URL.revokeObjectURL cleanup
  const activePhotoIdsKey = activePhotos.map((p) => p.id).join(',');
  useEffect(() => {
    const currentIds = new Set(activePhotos.map((p) => p.id));
    for (const [id, url] of objectUrlMapRef.current.entries()) {
      if (!currentIds.has(id)) {
        URL.revokeObjectURL(url);
        objectUrlMapRef.current.delete(id);
      }
    }

    if (activePhotos.length === 0) {
      setPhotoBlobMap({});
      return;
    }

    const toFetch = activePhotos.filter((p) => !objectUrlMapRef.current.has(p.id));
    setPhotoBlobMap((prev) => {
      const next: typeof prev = {};
      for (const p of activePhotos) {
        const existingUrl = objectUrlMapRef.current.get(p.id);
        if (existingUrl && prev[p.id]?.url === existingUrl) {
          next[p.id] = prev[p.id]!;
        } else {
          next[p.id] = { url: null, blob: null, loading: true, error: false };
        }
      }
      return next;
    });

    if (toFetch.length === 0) return;

    const controller = new AbortController();
    let cancelled = false;
    let cursor = 0;

    const worker = async () => {
      while (!cancelled && cursor < toFetch.length) {
        const idx = cursor;
        cursor += 1;
        const photo = toFetch[idx];
        if (!photo) return;
        try {
          const blob = await fetchProjectEquipmentPhotoBlob({
            photoId: photo.id,
            orgSlug: slug,
            signal: controller.signal,
            doApiFetch,
          });
          if (cancelled || !mountedRef.current) return;
          const objectUrl = URL.createObjectURL(blob);
          const prevUrl = objectUrlMapRef.current.get(photo.id);
          if (prevUrl) URL.revokeObjectURL(prevUrl);
          objectUrlMapRef.current.set(photo.id, objectUrl);
          setPhotoBlobMap((prev) => ({
            ...prev,
            [photo.id]: { url: objectUrl, blob, loading: false, error: false },
          }));
        } catch {
          if (cancelled || !mountedRef.current) return;
          setPhotoBlobMap((prev) => ({
            ...prev,
            [photo.id]: { url: null, blob: null, loading: false, error: true },
          }));
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_PHOTO_FETCHES, toFetch.length) },
      () => worker(),
    );
    void Promise.all(workers);

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activePhotoIdsKey, photoRetryNonce, slug, doApiFetch]);

  const reloadAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentCheckouts.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentCheckouts.get.key() });
    void queryClient.invalidateQueries({
      queryKey: orpc.projects.equipmentCheckouts.summary.key(),
    });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentAssets.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentAssets.get.key() });
  }, [queryClient]);

  const patchCheckoutMutationInCache = useCallback(
    (res: ProjectEquipmentCheckoutMutateResult) => {
      const listOpts = orpc.projects.equipmentCheckouts.list.queryOptions({
        input: checkoutListInput,
      });
      queryClient.setQueryData<ProjectEquipmentCheckoutListResult | undefined>(
        listOpts.queryKey,
        (prev) => {
          if (!prev) return prev;
          const exists = prev.items.some((item) => item.id === res.checkout.id);
          const matchesStatus =
            checkoutStatusFilter === 'all' || res.checkout.status === checkoutStatusFilter;
          const matchesOverdue = !overdueOnly || res.checkout.overdue;
          let nextItems = prev.items;
          if (matchesStatus && matchesOverdue) {
            nextItems = exists
              ? prev.items.map((item) => (item.id === res.checkout.id ? res.checkout : item))
              : [res.checkout, ...prev.items];
          } else if (exists) {
            nextItems = prev.items.filter((item) => item.id !== res.checkout.id);
          }
          return { ...prev, items: nextItems, summary: res.summary };
        },
      );
      const detailOpts = orpc.projects.equipmentCheckouts.get.queryOptions({
        input: { projectId, checkoutId: res.checkout.id },
      });
      queryClient.setQueryData<ProjectEquipmentCheckoutDetail | undefined>(
        detailOpts.queryKey,
        (prev) => (prev ? { ...prev, checkout: res.checkout } : prev),
      );
      const assetListOpts = orpc.projects.equipmentAssets.list.queryOptions({
        input: assetListInput,
      });
      queryClient.setQueryData<ProjectEquipmentAssetListResult | undefined>(
        assetListOpts.queryKey,
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            items: prev.items.map((a) => (a.id === res.asset.id ? res.asset : a)),
          };
        },
      );
      const availableAssetsOpts = orpc.projects.equipmentAssets.list.queryOptions({
        input: { status: 'available', limit: PROJECT_EQUIPMENT_ASSET_MAX_LIMIT },
      });
      queryClient.setQueryData<ProjectEquipmentAssetListResult | undefined>(
        availableAssetsOpts.queryKey,
        (prev) => {
          if (!prev) return prev;
          const filtered = prev.items.filter((a) => a.id !== res.asset.id);
          return {
            ...prev,
            items: res.asset.status === 'available' ? [res.asset, ...filtered] : filtered,
          };
        },
      );
    },
    [queryClient, checkoutListInput, checkoutStatusFilter, overdueOnly, projectId, assetListInput],
  );

  // Cancel Checkout mutation (avoids stale/filtered post-cancel refetch bugs)
  const cancelCheckoutMutation = useMutation(
    orpc.projects.equipmentCheckouts.cancel.mutationOptions({
      onSuccess: (res) => {
        setCancelTarget(null);
        setCancelReason('');
        setCancelError(null);
        setCancelStaleConflict(false);
        // If current filter excludes cancelled checkouts, detach selection before invalidation.
        if (
          (checkoutStatusFilter !== 'all' && checkoutStatusFilter !== 'cancelled') ||
          overdueOnly
        ) {
          if (selectedCheckoutId === res.checkout.id) {
            setSelectedCheckoutId('');
          }
        }
        patchCheckoutMutationInCache(res);
        toast(t('toasts.checkoutCancelled', { number: res.checkout.checkoutNumber }), 'success');
        void queryClient.invalidateQueries({
          queryKey: orpc.projects.equipmentCheckouts.list.key(),
        });
        void queryClient.invalidateQueries({
          queryKey: orpc.projects.equipmentCheckouts.summary.key(),
        });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentAssets.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentAssets.get.key() });
      },
      onError: (err) => {
        if (isEquipmentCheckoutStaleError(err)) {
          setCancelStaleConflict(true);
          setCancelError(t('errors.checkoutStale'));
          return;
        }
        if (isEquipmentCheckoutLockedError(err)) {
          setCancelStaleConflict(false);
          setCancelError(t('errors.checkoutLocked'));
          return;
        }
        setCancelStaleConflict(false);
        setCancelError(errorMessage(err));
      },
    }),
  );

  // Delete Asset mutation (clears selection & removes detail query BEFORE list invalidation -> zero post-delete 404 refetch)
  const deleteAssetMutation = useMutation(
    orpc.projects.equipmentAssets.delete.mutationOptions({
      onSuccess: (res) => {
        setDeleteAssetTarget(null);
        setDeleteAssetError(null);
        if (selectedAssetId === res.assetId) {
          setSelectedAssetId('');
        }
        const detailKey = orpc.projects.equipmentAssets.get.queryOptions({
          input: { assetId: res.assetId },
        }).queryKey;
        queryClient.removeQueries({ queryKey: detailKey });
        const listOpts = orpc.projects.equipmentAssets.list.queryOptions({
          input: assetListInput,
        });
        queryClient.setQueryData<ProjectEquipmentAssetListResult | undefined>(
          listOpts.queryKey,
          (prev) =>
            prev
              ? { ...prev, items: prev.items.filter((item) => item.id !== res.assetId) }
              : prev,
        );
        toast(t('toasts.assetDeleted'), 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.projects.equipmentAssets.list.key() });
        void queryClient.invalidateQueries({
          queryKey: orpc.projects.equipmentCheckouts.list.key(),
        });
        void queryClient.invalidateQueries({
          queryKey: orpc.projects.equipmentCheckouts.summary.key(),
        });
      },
      onError: (err) => {
        if (isEquipmentAssetHasCheckoutsError(err)) {
          setDeleteAssetError(t('errors.assetHasCheckouts'));
          return;
        }
        if (isEquipmentAssetCheckedOutError(err)) {
          setDeleteAssetError(t('errors.assetCheckedOut'));
          return;
        }
        setDeleteAssetError(errorMessage(err));
      },
    }),
  );

  // Delete Condition Photo mutation
  const deletePhotoMutation = useMutation(
    orpc.projects.equipmentCheckouts.deletePhoto.mutationOptions({
      onSuccess: (res) => {
        setConfirmDeletePhotoId(null);
        setDeletePhotoError(null);
        if (lightboxPhotoId === res.photoId) setLightboxPhotoId(null);
        const existingUrl = objectUrlMapRef.current.get(res.photoId);
        if (existingUrl) {
          URL.revokeObjectURL(existingUrl);
          objectUrlMapRef.current.delete(res.photoId);
        }
        setPhotoBlobMap((prev) => {
          if (!(res.photoId in prev)) return prev;
          const next = { ...prev };
          delete next[res.photoId];
          return next;
        });
        toast(t('toasts.photoDeleted'), 'success');
        reloadAll();
      },
      onError: (err) => {
        setDeletePhotoError(errorMessage(err));
      },
    }),
  );

  const handlePhotoFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    setUploadError(null);
    const chosen = e.target.files?.[0] ?? null;
    if (!chosen) {
      setUploadFile(null);
      return;
    }
    const validation = validateProjectEquipmentPhotoFile(chosen);
    if (!validation.ok) {
      setUploadFile(null);
      setUploadError(photoValidationMessage(validation.reason, t));
      return;
    }
    setUploadFile(chosen);
  };

  const handlePhotoUploadSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeCheckout || !uploadFile) {
      setUploadError(t('errors.photoRequired'));
      return;
    }
    const validation = validateProjectEquipmentPhotoFile(uploadFile);
    if (!validation.ok) {
      setUploadError(photoValidationMessage(validation.reason, t));
      return;
    }
    setUploadBusy(true);
    setUploadError(null);
    try {
      await uploadProjectEquipmentPhoto({
        projectId,
        checkoutId: activeCheckout.id,
        file: uploadFile,
        kind: uploadKind,
        caption: uploadCaption.trim(),
        orgSlug: slug,
        doApiFetch,
      });
      setUploadFile(null);
      setUploadCaption('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      toast(t('toasts.photoUploaded'), 'success');
      reloadAll();
    } catch (err) {
      if (isEquipmentPhotoLimitError(err)) {
        setUploadError(
          t('errors.photoLimitReached', {
            max: String(PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
          }),
        );
      } else if (isEquipmentCheckoutLockedError(err)) {
        setUploadError(t('errors.checkoutLocked'));
      } else {
        setUploadError(errorMessage(err));
      }
    } finally {
      setUploadBusy(false);
    }
  };

  const handlePhotoDownload = async (photo: ProjectEquipmentPhotoItem) => {
    setDownloadingPhotoId(photo.id);
    try {
      const existing = photoBlobMap[photo.id]?.blob;
      const blob =
        existing ??
        (await fetchProjectEquipmentPhotoBlob({
          photoId: photo.id,
          orgSlug: slug,
          doApiFetch,
        }));
      if (!existing && mountedRef.current && selectedCheckoutIdRef.current === photo.checkoutId) {
        const objectUrl = URL.createObjectURL(blob);
        const prevUrl = objectUrlMapRef.current.get(photo.id);
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        objectUrlMapRef.current.set(photo.id, objectUrl);
        setPhotoBlobMap((prev) => ({
          ...prev,
          [photo.id]: { url: objectUrl, blob, loading: false, error: false },
        }));
      }
      triggerBlobDownload(blob, photo.filename || `equipment-photo-${photo.id}.jpg`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setDownloadingPhotoId((prev) => (prev === photo.id ? null : prev));
    }
  };

  const advisorContext = useMemo<ProjectEquipmentAdvisorSlotContext>(
    () => ({
      projectId,
      selectedCheckoutId: activeCheckout?.id ?? null,
      selectedAssetId: activeAsset?.id ?? null,
      summary,
      onReload: reloadAll,
    }),
    [projectId, activeCheckout?.id, activeAsset?.id, summary, reloadAll],
  );

  const renderedAdvisorSlot =
    typeof advisorSlot === 'function' ? advisorSlot(advisorContext) : (advisorSlot ?? null);

  const filteredPhotos = useMemo(() => {
    if (photoKindFilter === 'all') return activePhotos;
    return activePhotos.filter((p) => p.kind === photoKindFilter);
  }, [activePhotos, photoKindFilter]);

  const lightboxPhoto = useMemo(
    () => (lightboxPhotoId ? (activePhotos.find((p) => p.id === lightboxPhotoId) ?? null) : null),
    [lightboxPhotoId, activePhotos],
  );

  const activeCanEditCheckout = activeCheckout
    ? canEditEquipmentCheckout(activeCheckout, projectGateOpts)
    : false;
  const activeCanReturnCheckout = activeCheckout
    ? canReturnEquipmentCheckout(activeCheckout, projectGateOpts)
    : false;
  const activeCanCancelCheckout = activeCheckout
    ? canCancelEquipmentCheckout(activeCheckout, projectGateOpts)
    : false;
  const activeCanUploadPhotos = activeCheckout
    ? canUploadEquipmentPhoto(activeCheckout, activePhotos.length, projectGateOpts)
    : false;
  const activeCanDeletePhotos = activeCheckout
    ? canDeleteEquipmentPhoto(activeCheckout, { ...projectGateOpts, canManageCatalog })
    : false;

  const activeAssetDetailLoaded =
    activeAsset !== null && assetDetailQuery.data?.asset.id === activeAsset.id;
  const activeAssetHasHistory =
    activeAsset !== null &&
    (activeAsset.activeCheckout !== null || activeAssetRecentCheckouts.length > 0);
  const activeAssetCanDelete =
    activeAsset !== null &&
    activeAssetDetailLoaded &&
    canDeleteEquipmentAsset(activeAsset, {
      canManageCatalog,
      hasCheckoutHistory: activeAssetHasHistory,
    });

  const checkoutsCanLoadMore =
    checkouts.length >= checkoutLimit && checkoutLimit < PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT;
  const checkoutsTruncated =
    checkouts.length >= PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT &&
    checkoutLimit >= PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT;

  const assetsCanLoadMore =
    assets.length >= assetLimit && assetLimit < PROJECT_EQUIPMENT_ASSET_MAX_LIMIT;
  const assetsTruncated =
    assets.length >= PROJECT_EQUIPMENT_ASSET_MAX_LIMIT &&
    assetLimit >= PROJECT_EQUIPMENT_ASSET_MAX_LIMIT;

  const checkoutsTabId = useId();
  const catalogTabId = useId();
  const checkoutsPanelId = useId();
  const catalogPanelId = useId();
  const checkoutsTabRef = useRef<HTMLButtonElement | null>(null);
  const catalogTabRef = useRef<HTMLButtonElement | null>(null);

  const checkoutSearchId = useId();
  const checkoutStatusId = useId();
  const overdueToggleId = useId();
  const assetSearchId = useId();
  const assetStatusId = useId();
  const assetCategoryId = useId();
  const assetOwnershipId = useId();
  const photoKindSelectId = useId();
  const photoCaptionInputId = useId();
  const photoFileInputId = useId();
  const cancelReasonId = useId();

  const totalCheckoutCount =
    summary.activeCheckouts +
    summary.returnedCount +
    summary.lostDamagedCount +
    summary.cancelledCount;

  return (
    <div
      className="mx-auto w-full max-w-6xl space-y-5 py-1"
      data-testid="project-equipment-panel"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {t('heading')}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('subtitle', { project: projectName })}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenExpensesTab && isProjectManager && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 gap-1.5"
              onClick={onOpenExpensesTab}
              data-testid="equipment-open-expenses-btn"
            >
              <ProjectIcon name="externalLink" />
              <span>{t('actions.openExpensesTab')}</span>
            </Button>
          )}
          {allowCreateCheckout && (
            <Button
              type="button"
              size="sm"
              variant={activeWorkspace === 'checkouts' ? 'default' : 'outline'}
              className="min-h-11 gap-1.5"
              onClick={() => {
                setActiveWorkspace('checkouts');
                setCheckoutFormMode('create');
                setCheckoutFormTarget(null);
                setPreselectedAsset(null);
                setCheckoutFormOpen(true);
              }}
              data-testid="equipment-checkout-create-btn"
            >
              <ProjectIcon name="plus" />
              <span>{t('actions.newCheckout')}</span>
            </Button>
          )}
          {canManageCatalog && (
            <Button
              type="button"
              size="sm"
              variant={activeWorkspace === 'catalog' ? 'default' : 'outline'}
              className="min-h-11 gap-1.5"
              onClick={() => {
                setActiveWorkspace('catalog');
                setAssetFormMode('create');
                setAssetFormTarget(null);
                setAssetFormOpen(true);
              }}
              data-testid="equipment-asset-create-btn"
            >
              <ProjectIcon name="wrench" />
              <span>{t('actions.newAsset')}</span>
            </Button>
          )}
        </div>
      </div>

      {isArchived && (
        <Alert data-testid="equipment-archived-banner">
          <AlertDescription>{t('archivedBanner')}</AlertDescription>
        </Alert>
      )}

      {isTemplate && (
        <Alert data-testid="equipment-template-banner">
          <AlertDescription>{t('templateBanner')}</AlertDescription>
        </Alert>
      )}

      {/* Reserved Wave 43B Slice 3 Advisor Slot (empty in S2; zero auto AI calls) */}
      <div data-testid="equipment-advisor-slot">{renderedAdvisorSlot}</div>

      {/* KPI Summary Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5"
        data-testid="equipment-kpi-strip"
      >
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.activeCheckouts')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="equipment-kpi-active"
            >
              {summary.activeCheckouts}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.catalogHint', {
                available: String(summary.availableAssets),
                total: String(summary.totalAssets),
              })}
            </p>
          </CardContent>
        </Card>

        <Card className={cn(summary.overdueCheckouts > 0 && 'border-destructive/50')}>
          <CardContent className="space-y-1 p-3.5">
            <div className="flex items-center justify-between gap-1.5">
              <p className="text-xs text-muted-foreground">{t('kpi.overdueCheckouts')}</p>
              <Badge
                variant={summary.overdueCheckouts > 0 ? 'destructive' : 'success'}
                className="text-xs"
                data-testid="equipment-kpi-overdue-badge"
              >
                {summary.overdueCheckouts > 0 ? t('kpi.overdueBadge') : t('kpi.onTrackBadge')}
              </Badge>
            </div>
            <p
              className={cn(
                'text-xl font-semibold tabular-nums',
                summary.overdueCheckouts > 0 ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="equipment-kpi-overdue"
            >
              {summary.overdueCheckouts}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.returnedCount')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="equipment-kpi-returned"
            >
              {summary.returnedCount}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.lostDamagedCount')}</p>
            <p
              className={cn(
                'text-xl font-semibold tabular-nums',
                summary.lostDamagedCount > 0 ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="equipment-kpi-lost-damaged"
            >
              {summary.lostDamagedCount}
            </p>
          </CardContent>
        </Card>

        <Card className="col-span-2 sm:col-span-1">
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.rentalSpend')}</p>
            <div
              className="space-y-0.5 text-sm font-semibold tabular-nums text-foreground"
              data-testid="equipment-kpi-rental-spend"
            >
              {!isProjectManager ? (
                <span className="text-xs font-normal text-muted-foreground">
                  {t('kpi.spendRedacted')}
                </span>
              ) : summary.rentalTotalsByCurrency.length === 0 ? (
                <span className="text-base font-semibold text-foreground">
                  {t('kpi.spendEmpty')}
                </span>
              ) : (
                summary.rentalTotalsByCurrency.map((row) => (
                  <p key={row.currency} className="truncate">
                    {formatNormalizedMoney(row.totalRental, row.currency, fmt.money) ??
                      t('checkouts.noValue')}
                  </p>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </section>

      {/* Workspace Tabs: Check-Outs vs Equipment Catalog */}
      <div
        role="tablist"
        aria-label={t('workspaceTabs.ariaLabel')}
        className="flex flex-wrap gap-2 border-b border-border pb-2"
      >
        <Button
          ref={checkoutsTabRef}
          id={checkoutsTabId}
          type="button"
          role="tab"
          aria-selected={activeWorkspace === 'checkouts'}
          aria-controls={checkoutsPanelId}
          tabIndex={activeWorkspace === 'checkouts' ? 0 : -1}
          variant={activeWorkspace === 'checkouts' ? 'default' : 'ghost'}
          size="sm"
          className="min-h-11 gap-1.5"
          onClick={() => setActiveWorkspace('checkouts')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              setActiveWorkspace('catalog');
              catalogTabRef.current?.focus();
            }
          }}
          data-testid="equipment-tab-checkouts"
        >
          <ProjectIcon name="checklist" />
          <span>{t('workspaceTabs.checkouts', { count: String(totalCheckoutCount) })}</span>
        </Button>

        <Button
          ref={catalogTabRef}
          id={catalogTabId}
          type="button"
          role="tab"
          aria-selected={activeWorkspace === 'catalog'}
          aria-controls={catalogPanelId}
          tabIndex={activeWorkspace === 'catalog' ? 0 : -1}
          variant={activeWorkspace === 'catalog' ? 'default' : 'ghost'}
          size="sm"
          className="min-h-11 gap-1.5"
          onClick={() => setActiveWorkspace('catalog')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              setActiveWorkspace('checkouts');
              checkoutsTabRef.current?.focus();
            }
          }}
          data-testid="equipment-tab-catalog"
        >
          <ProjectIcon name="wrench" />
          <span>{t('workspaceTabs.catalog', { count: String(summary.totalAssets) })}</span>
        </Button>
      </div>

      {/* ================================================================= */}
      {/* TAB 1: PROJECT CHECK-OUTS                                         */}
      {/* ================================================================= */}
      {activeWorkspace === 'checkouts' && (
        <div
          id={checkoutsPanelId}
          role="tabpanel"
          aria-labelledby={checkoutsTabId}
          className="space-y-4"
          data-testid="equipment-checkouts-panel"
        >
          {!isProjectManager && (
            <Alert data-testid="equipment-checkouts-readonly-notice">
              <AlertDescription>{t('checkouts.readOnlyNotice')}</AlertDescription>
            </Alert>
          )}

          {/* Filter bar */}
          <Card>
            <CardContent className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor={checkoutSearchId} className="text-xs text-muted-foreground">
                  {t('filters.searchLabel')}
                </Label>
                <Input
                  id={checkoutSearchId}
                  value={checkoutSearchDraft}
                  onChange={(e) => setCheckoutSearchDraft(e.target.value)}
                  placeholder={t('filters.checkoutSearchPlaceholder')}
                  className="min-h-11"
                  data-testid="equipment-filter-search"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={checkoutStatusId} className="text-xs text-muted-foreground">
                  {t('filters.statusLabel')}
                </Label>
                <NativeSelect
                  id={checkoutStatusId}
                  value={checkoutStatusFilter}
                  onChange={(e) =>
                    setCheckoutStatusFilter(
                      e.target.value as 'all' | ProjectEquipmentCheckoutStatusContract,
                    )
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="equipment-filter-status"
                >
                  {CHECKOUT_STATUS_FILTERS.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {st === 'all' ? t('filters.allStatuses') : t(`checkoutStatus.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="flex items-end">
                <label
                  htmlFor={overdueToggleId}
                  className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-md border border-border px-3 py-2 text-sm text-foreground"
                >
                  <Checkbox
                    id={overdueToggleId}
                    checked={overdueOnly}
                    onCheckedChange={(checked) => setOverdueOnly(checked === true)}
                    data-testid="equipment-filter-overdue"
                  />
                  <span>{t('filters.overdueOnly')}</span>
                </label>
              </div>

              <div className="flex items-end">
                {hasCheckoutFilters && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 w-full"
                    onClick={() => {
                      setCheckoutStatusFilter('all');
                      setOverdueOnly(false);
                      setCheckoutSearchDraft('');
                      setCheckoutSearchQuery('');
                    }}
                    data-testid="equipment-checkouts-clear-filters"
                  >
                    {t('actions.clearFilters')}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {checkoutListQuery.isError && (
            <ErrorText>{errorMessage(checkoutListQuery.error)}</ErrorText>
          )}

          {checkoutListQuery.isLoading && !checkoutListQuery.data ? (
            <ListSkeleton rows={4} />
          ) : checkouts.length === 0 ? (
            <Empty
              title={
                hasCheckoutFilters
                  ? t('checkouts.emptyFilteredTitle')
                  : t('checkouts.emptyTitle')
              }
              hint={t('checkouts.emptyDescription')}
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
              {/* Master List */}
              <div className="space-y-2.5" data-testid="equipment-checkouts-list">
                {checkouts.map((item) => {
                  const selected = item.id === selectedCheckoutId;
                  const rateLabel = formatNormalizedMoney(
                    item.dailyRentalRate,
                    item.currency,
                    fmt.money,
                  );
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedCheckoutId(item.id)}
                      className={cn(
                        'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3.5 text-left transition-colors',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card hover:bg-muted/40',
                      )}
                      aria-pressed={selected}
                      data-testid={`equipment-checkout-row-${item.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          {item.checkoutNumber}
                        </span>
                        <div className="flex flex-wrap items-center gap-1">
                          {item.overdue && (
                            <Badge variant="destructive" className="text-xs">
                              {t('checkouts.overdueBadge')}
                            </Badge>
                          )}
                          <Badge
                            variant={equipmentCheckoutStatusBadgeVariant(
                              item.status,
                              item.overdue,
                            )}
                            className="text-xs"
                          >
                            {t(`checkoutStatus.${item.status}`)}
                          </Badge>
                        </div>
                      </div>

                      <p className="truncate text-sm font-medium text-foreground">
                        {item.assetCode} - {item.assetName}
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="truncate">
                          {item.custodianName ||
                            item.custodianMemberName ||
                            t('checkouts.custodianUnassigned')}
                        </span>
                        {item.expectedReturnDate && (
                          <span className="tabular-nums">
                            {formatVietnamDay(item.expectedReturnDate, fmt.date)}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          {rateLabel !== null ? rateLabel : t('checkouts.rateRedacted')}
                        </span>
                        {item.photoCount > 0 && (
                          <span className="inline-flex items-center gap-1 tabular-nums">
                            <ProjectIcon name="paperclip" className="size-3.5" />
                            {item.photoCount}
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}

                {checkoutsCanLoadMore && (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    onClick={() =>
                      setCheckoutLimit((prev) =>
                        Math.min(
                          PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT,
                          prev + PROJECT_EQUIPMENT_CHECKOUT_PAGE_STEP,
                        ),
                      )
                    }
                    data-testid="equipment-checkouts-load-more"
                  >
                    {t('actions.loadMore')}
                  </Button>
                )}

                {checkoutsTruncated && (
                  <p className="text-xs text-muted-foreground">
                    {t('filters.truncatedNotice', {
                      limit: String(PROJECT_EQUIPMENT_CHECKOUT_MAX_LIMIT),
                    })}
                  </p>
                )}
              </div>

              {/* Detail Pane */}
              <div className="min-w-0" data-testid="equipment-checkout-detail">
                {!activeCheckout ? (
                  <Card>
                    <CardContent className="p-6 text-sm text-muted-foreground">
                      {t('checkouts.selectPrompt')}
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <CardContent className="space-y-5 p-4 sm:p-5">
                      {/* Detail Header */}
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-semibold text-muted-foreground">
                              {activeCheckout.checkoutNumber}
                            </span>
                            <Badge
                              variant={equipmentCheckoutStatusBadgeVariant(
                                activeCheckout.status,
                                activeCheckout.overdue,
                              )}
                              data-testid="equipment-checkout-detail-status"
                            >
                              {t(`checkoutStatus.${activeCheckout.status}`)}
                            </Badge>
                            {activeCheckout.overdue && (
                              <Badge variant="destructive">{t('checkouts.overdueBadge')}</Badge>
                            )}
                            {activeCheckout.expenseId && (
                              <Badge variant="success" data-testid="equipment-expense-linked-badge">
                                {t('checkouts.expenseLinkedBadge')}
                              </Badge>
                            )}
                          </div>
                          <h3
                            className="break-words text-base font-semibold text-foreground"
                            data-testid="equipment-checkout-detail-title"
                          >
                            {activeCheckout.assetCode} - {activeCheckout.assetName}
                          </h3>
                          <p className="text-xs text-muted-foreground">
                            {t(`category.${activeCheckout.assetCategory}`)} |{' '}
                            {t(`ownership.${activeCheckout.assetOwnershipKind}`)}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {activeCanEditCheckout && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setCheckoutFormMode('edit');
                                setCheckoutFormTarget(activeCheckout);
                                setCheckoutFormOpen(true);
                              }}
                              data-testid="equipment-checkout-edit-btn"
                            >
                              <ProjectIcon name="edit" />
                              <span>{t('actions.edit')}</span>
                            </Button>
                          )}
                          {activeCanReturnCheckout && (
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => setReturnTarget(activeCheckout)}
                              data-testid="equipment-checkout-return-btn"
                            >
                              <ProjectIcon name="check" />
                              <span>{t('actions.returnEquipment')}</span>
                            </Button>
                          )}
                          {activeCanCancelCheckout && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setCancelTarget(activeCheckout);
                                setCancelReason('');
                                setCancelError(null);
                                setCancelStaleConflict(false);
                              }}
                              data-testid="equipment-checkout-cancel-btn"
                            >
                              <ProjectIcon name="remove" />
                              <span>{t('actions.cancelCheckout')}</span>
                            </Button>
                          )}
                        </div>
                      </div>

                      {/* Metadata Grid */}
                      <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/30 p-3.5 text-sm sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.custodianLabel')}
                          </dt>
                          <dd className="font-medium text-foreground">
                            {activeCheckout.custodianName ||
                              activeCheckout.custodianMemberName ||
                              t('checkouts.custodianUnassigned')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.checkedOutAtLabel')}
                          </dt>
                          <dd className="tabular-nums text-foreground">
                            {formatVietnamDay(activeCheckout.checkedOutAt, fmt.date)}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.expectedReturnLabel')}
                          </dt>
                          <dd className="tabular-nums text-foreground">
                            {activeCheckout.expectedReturnDate
                              ? formatVietnamDay(activeCheckout.expectedReturnDate, fmt.date)
                              : t('checkouts.noValue')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.returnedAtLabel')}
                          </dt>
                          <dd className="tabular-nums text-foreground">
                            {activeCheckout.returnedAt
                              ? formatVietnamDay(activeCheckout.returnedAt, fmt.date)
                              : t('checkouts.noValue')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.checkoutConditionLabel')}
                          </dt>
                          <dd className="mt-0.5">
                            <Badge
                              variant={equipmentConditionBadgeVariant(
                                activeCheckout.checkoutCondition,
                              )}
                            >
                              {t(`condition.${activeCheckout.checkoutCondition}`)}
                            </Badge>
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.returnConditionLabel')}
                          </dt>
                          <dd className="mt-0.5">
                            {activeCheckout.returnCondition ? (
                              <Badge
                                variant={equipmentConditionBadgeVariant(
                                  activeCheckout.returnCondition,
                                )}
                              >
                                {t(`condition.${activeCheckout.returnCondition}`)}
                              </Badge>
                            ) : (
                              <span className="text-muted-foreground">
                                {t('checkouts.noValue')}
                              </span>
                            )}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.dailyRateLabel')}
                          </dt>
                          <dd
                            className="font-medium tabular-nums text-foreground"
                            data-testid="equipment-checkout-detail-rate"
                          >
                            {activeCheckout.dailyRentalRate !== null
                              ? (formatNormalizedMoney(
                                  activeCheckout.dailyRentalRate,
                                  activeCheckout.currency,
                                  fmt.money,
                                ) ?? t('checkouts.noValue'))
                              : t('checkouts.rateRedacted')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('checkouts.rentalTotalLabel')}
                          </dt>
                          <dd
                            className="font-medium tabular-nums text-foreground"
                            data-testid="equipment-checkout-detail-total"
                          >
                            {activeCheckout.rentalTotal !== null ? (
                              <span>
                                {formatNormalizedMoney(
                                  activeCheckout.rentalTotal,
                                  activeCheckout.currency,
                                  fmt.money,
                                ) ?? t('checkouts.noValue')}{' '}
                                ({t('checkouts.rentalDaysValue', {
                                  days: String(activeCheckout.rentalDays),
                                })})
                              </span>
                            ) : (
                              t('checkouts.rateRedacted')
                            )}
                          </dd>
                        </div>
                      </dl>

                      {activeCheckout.checkoutNote && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-medium text-muted-foreground">
                            {t('checkouts.checkoutNoteLabel')}
                          </h4>
                          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                            {activeCheckout.checkoutNote}
                          </p>
                        </div>
                      )}

                      {activeCheckout.returnNote && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-medium text-muted-foreground">
                            {t('checkouts.returnNoteLabel')}
                          </h4>
                          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                            {activeCheckout.returnNote}
                          </p>
                        </div>
                      )}

                      {/* Condition Photos Section */}
                      <section
                        className="space-y-3 border-t border-border pt-4"
                        data-testid="equipment-photos-section"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h4 className="text-sm font-semibold text-foreground">
                            {t('photos.heading', {
                              count: String(activePhotos.length),
                              max: String(PROJECT_EQUIPMENT_PHOTOS_MAX_PER_CHECKOUT),
                            })}
                          </h4>
                          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('photos.filterLabel')}>
                            {PHOTO_KIND_FILTERS.map((kind) => (
                              <Button
                                key={kind}
                                type="button"
                                size="sm"
                                variant={photoKindFilter === kind ? 'default' : 'outline'}
                                className="min-h-11 px-3 text-xs"
                                onClick={() => setPhotoKindFilter(kind)}
                                data-testid={`equipment-photo-filter-${kind}`}
                              >
                                {t(`photoKind.${kind}`)}
                              </Button>
                            ))}
                          </div>
                        </div>

                        {activeCanUploadPhotos && (
                          <form
                            onSubmit={handlePhotoUploadSubmit}
                            className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                            data-testid="equipment-photo-upload-form"
                          >
                            {uploadError && (
                              <Alert variant="destructive" data-testid="equipment-photo-upload-error">
                                <AlertDescription>{uploadError}</AlertDescription>
                              </Alert>
                            )}

                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                              <div className="space-y-1">
                                <Label htmlFor={photoFileInputId} className="text-xs">
                                  {t('photos.fileLabel')}
                                </Label>
                                <Input
                                  ref={fileInputRef}
                                  id={photoFileInputId}
                                  type="file"
                                  accept={PROJECT_EQUIPMENT_PHOTO_ACCEPT_ATTR}
                                  onChange={handlePhotoFileChange}
                                  className="min-h-11"
                                  data-testid="equipment-photo-file-input"
                                />
                              </div>

                              <div className="space-y-1">
                                <Label htmlFor={photoKindSelectId} className="text-xs">
                                  {t('photos.kindLabel')}
                                </Label>
                                <NativeSelect
                                  id={photoKindSelectId}
                                  value={uploadKind}
                                  onChange={(e) =>
                                    setUploadKind(
                                      e.target.value as ProjectEquipmentPhotoKindContract,
                                    )
                                  }
                                  className="w-full [&>select]:min-h-11"
                                  data-testid="equipment-photo-kind-select"
                                >
                                  {PROJECT_EQUIPMENT_PHOTO_KINDS_CONTRACT.map((k) => (
                                    <NativeSelectOption key={k} value={k}>
                                      {t(`photoKind.${k}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>

                              <div className="space-y-1">
                                <Label htmlFor={photoCaptionInputId} className="text-xs">
                                  {t('photos.captionLabel')}
                                </Label>
                                <Input
                                  id={photoCaptionInputId}
                                  value={uploadCaption}
                                  onChange={(e) => setUploadCaption(e.target.value)}
                                  maxLength={PROJECT_EQUIPMENT_PHOTO_CAPTION_MAX}
                                  placeholder={t('photos.captionPlaceholder')}
                                  className="min-h-11"
                                  data-testid="equipment-photo-caption-input"
                                />
                              </div>
                            </div>

                            <div className="flex justify-end">
                              <Button
                                type="submit"
                                size="sm"
                                className="min-h-11 gap-1.5"
                                disabled={uploadBusy || !uploadFile}
                                data-testid="equipment-photo-upload-btn"
                              >
                                <ProjectIcon name="upload" />
                                <span>{t('actions.uploadPhoto')}</span>
                              </Button>
                            </div>
                          </form>
                        )}

                        {filteredPhotos.length === 0 ? (
                          <p className="text-sm text-muted-foreground">{t('photos.empty')}</p>
                        ) : (
                          <div
                            className="grid grid-cols-1 gap-3 sm:grid-cols-2"
                            data-testid="equipment-photos-grid"
                          >
                            {filteredPhotos.map((photo) => {
                              const blobState = photoBlobMap[photo.id];
                              return (
                                <div
                                  key={photo.id}
                                  className="flex flex-col overflow-hidden rounded-lg border border-border bg-card"
                                  data-testid={`equipment-photo-card-${photo.id}`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => setLightboxPhotoId(photo.id)}
                                    className="relative flex aspect-video w-full items-center justify-center bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
                                    aria-label={`${t('photos.previewAction')}: ${photo.filename}`}
                                    data-testid={`equipment-photo-preview-btn-${photo.id}`}
                                  >
                                    {blobState?.url ? (
                                      <img
                                        src={blobState.url}
                                        alt={photo.caption || photo.filename}
                                        className="h-full w-full object-cover"
                                        loading="lazy"
                                      />
                                    ) : blobState?.error ? (
                                      <span className="px-3 text-xs text-muted-foreground">
                                        {t('photos.previewError')}
                                      </span>
                                    ) : (
                                      <span className="px-3 text-xs text-muted-foreground">
                                        {t('photos.loadingPreview')}
                                      </span>
                                    )}
                                  </button>

                                  <div className="flex flex-1 flex-col gap-2 p-3">
                                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                                      <Badge variant={equipmentPhotoKindBadgeVariant(photo.kind)}>
                                        {t(`photoKind.${photo.kind}`)}
                                      </Badge>
                                      <span className="text-xs tabular-nums text-muted-foreground">
                                        {fmt.fileSize(photo.byteSize)}
                                      </span>
                                    </div>

                                    <p className="truncate text-xs font-medium text-foreground">
                                      {photo.filename}
                                    </p>
                                    {photo.caption && (
                                      <p className="line-clamp-2 text-xs text-muted-foreground">
                                        {photo.caption}
                                      </p>
                                    )}

                                    <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
                                      {blobState?.error && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="min-h-11 text-xs"
                                          onClick={() => setPhotoRetryNonce((n) => n + 1)}
                                        >
                                          {t('photos.retryPreview')}
                                        </Button>
                                      )}
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-11 gap-1 text-xs"
                                        disabled={downloadingPhotoId === photo.id}
                                        onClick={() => void handlePhotoDownload(photo)}
                                        data-testid={`equipment-photo-download-btn-${photo.id}`}
                                      >
                                        <ProjectIcon name="download" className="size-3.5" />
                                        <span>{t('actions.downloadPhoto')}</span>
                                      </Button>
                                      {activeCanDeletePhotos && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          className="min-h-11 gap-1 text-xs text-destructive hover:text-destructive"
                                          onClick={() => {
                                            setDeletePhotoError(null);
                                            setConfirmDeletePhotoId(photo.id);
                                          }}
                                          data-testid={`equipment-photo-delete-btn-${photo.id}`}
                                        >
                                          <ProjectIcon name="trash" className="size-3.5" />
                                          <span>{t('actions.deletePhoto')}</span>
                                        </Button>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    </CardContent>
                  </Card>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 2: ORGANIZATION EQUIPMENT CATALOG                             */}
      {/* ================================================================= */}
      {activeWorkspace === 'catalog' && (
        <div
          id={catalogPanelId}
          role="tabpanel"
          aria-labelledby={catalogTabId}
          className="space-y-4"
          data-testid="equipment-catalog-panel"
        >
          {!canManageCatalog && (
            <Alert data-testid="equipment-catalog-readonly-notice">
              <AlertDescription>{t('catalog.readOnlyAdminNotice')}</AlertDescription>
            </Alert>
          )}

          {/* Filter bar */}
          <Card>
            <CardContent className="grid grid-cols-1 gap-3 p-3.5 sm:grid-cols-2 lg:grid-cols-5">
              <div className="space-y-1">
                <Label htmlFor={assetSearchId} className="text-xs text-muted-foreground">
                  {t('filters.searchLabel')}
                </Label>
                <Input
                  id={assetSearchId}
                  value={assetSearchDraft}
                  onChange={(e) => setAssetSearchDraft(e.target.value)}
                  placeholder={t('filters.assetSearchPlaceholder')}
                  className="min-h-11"
                  data-testid="equipment-catalog-search"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={assetStatusId} className="text-xs text-muted-foreground">
                  {t('filters.statusLabel')}
                </Label>
                <NativeSelect
                  id={assetStatusId}
                  value={assetStatusFilter}
                  onChange={(e) =>
                    setAssetStatusFilter(
                      e.target.value as 'all' | ProjectEquipmentAssetStatusContract,
                    )
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="equipment-catalog-status-filter"
                >
                  {ASSET_STATUS_FILTERS.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {st === 'all' ? t('filters.allStatuses') : t(`assetStatus.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={assetCategoryId} className="text-xs text-muted-foreground">
                  {t('filters.categoryLabel')}
                </Label>
                <NativeSelect
                  id={assetCategoryId}
                  value={assetCategoryFilter}
                  onChange={(e) =>
                    setAssetCategoryFilter(
                      e.target.value as 'all' | ProjectEquipmentAssetCategoryContract,
                    )
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="equipment-catalog-category-filter"
                >
                  {ASSET_CATEGORY_FILTERS.map((cat) => (
                    <NativeSelectOption key={cat} value={cat}>
                      {cat === 'all' ? t('filters.allCategories') : t(`category.${cat}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={assetOwnershipId} className="text-xs text-muted-foreground">
                  {t('filters.ownershipLabel')}
                </Label>
                <NativeSelect
                  id={assetOwnershipId}
                  value={assetOwnershipFilter}
                  onChange={(e) =>
                    setAssetOwnershipFilter(
                      e.target.value as 'all' | ProjectEquipmentAssetOwnershipKindContract,
                    )
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="equipment-catalog-ownership-filter"
                >
                  {ASSET_OWNERSHIP_FILTERS.map((kind) => (
                    <NativeSelectOption key={kind} value={kind}>
                      {kind === 'all' ? t('filters.allOwnership') : t(`ownership.${kind}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="flex items-end">
                {hasAssetFilters && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 w-full"
                    onClick={() => {
                      setAssetStatusFilter('all');
                      setAssetCategoryFilter('all');
                      setAssetOwnershipFilter('all');
                      setAssetSearchDraft('');
                      setAssetSearchQuery('');
                    }}
                    data-testid="equipment-catalog-clear-filters"
                  >
                    {t('actions.clearFilters')}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {assetListQuery.isError && <ErrorText>{errorMessage(assetListQuery.error)}</ErrorText>}

          {assetListQuery.isLoading && !assetListQuery.data ? (
            <ListSkeleton rows={4} />
          ) : assets.length === 0 ? (
            <Empty
              title={hasAssetFilters ? t('catalog.emptyFilteredTitle') : t('catalog.emptyTitle')}
              hint={t('catalog.emptyDescription')}
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
              {/* Catalog Master List */}
              <div className="space-y-2.5" data-testid="equipment-catalog-list">
                {assets.map((asset) => {
                  const selected = asset.id === selectedAssetId;
                  const rateLabel = formatNormalizedMoney(
                    asset.dailyRentalRate,
                    asset.currency,
                    fmt.money,
                  );
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => setSelectedAssetId(asset.id)}
                      className={cn(
                        'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3.5 text-left transition-colors',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card hover:bg-muted/40',
                      )}
                      aria-pressed={selected}
                      data-testid={`equipment-asset-row-${asset.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          {asset.code}
                        </span>
                        <Badge
                          variant={equipmentAssetStatusBadgeVariant(asset.status)}
                          className="text-xs"
                        >
                          {t(`assetStatus.${asset.status}`)}
                        </Badge>
                      </div>

                      <p className="truncate text-sm font-medium text-foreground">{asset.name}</p>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span>
                          {t(`category.${asset.category}`)} |{' '}
                          {t(`ownership.${asset.ownershipKind}`)}
                        </span>
                        <span className="tabular-nums">
                          {rateLabel !== null ? rateLabel : t('checkouts.rateRedacted')}
                        </span>
                      </div>
                    </button>
                  );
                })}

                {assetsCanLoadMore && (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    onClick={() =>
                      setAssetLimit((prev) =>
                        Math.min(
                          PROJECT_EQUIPMENT_ASSET_MAX_LIMIT,
                          prev + PROJECT_EQUIPMENT_ASSET_PAGE_STEP,
                        ),
                      )
                    }
                    data-testid="equipment-assets-load-more"
                  >
                    {t('actions.loadMore')}
                  </Button>
                )}

                {assetsTruncated && (
                  <p className="text-xs text-muted-foreground">
                    {t('filters.truncatedNotice', {
                      limit: String(PROJECT_EQUIPMENT_ASSET_MAX_LIMIT),
                    })}
                  </p>
                )}
              </div>

              {/* Catalog Detail Pane */}
              <div className="min-w-0" data-testid="equipment-asset-detail">
                {!activeAsset ? (
                  <Card>
                    <CardContent className="p-6 text-sm text-muted-foreground">
                      {t('catalog.selectPrompt')}
                    </CardContent>
                  </Card>
                ) : (
                  <Card>
                    <CardContent className="space-y-5 p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs font-semibold text-muted-foreground">
                              {activeAsset.code}
                            </span>
                            <Badge variant={equipmentAssetStatusBadgeVariant(activeAsset.status)}>
                              {t(`assetStatus.${activeAsset.status}`)}
                            </Badge>
                            <Badge variant="outline">
                              {t(`ownership.${activeAsset.ownershipKind}`)}
                            </Badge>
                          </div>
                          <h3
                            className="break-words text-base font-semibold text-foreground"
                            data-testid="equipment-asset-detail-title"
                          >
                            {activeAsset.name}
                          </h3>
                          <p className="text-xs text-muted-foreground">
                            {t(`category.${activeAsset.category}`)}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {activeAsset.status === 'available' && allowCreateCheckout && (
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setCheckoutFormMode('create');
                                setCheckoutFormTarget(null);
                                setPreselectedAsset(activeAsset);
                                setCheckoutFormOpen(true);
                              }}
                              data-testid="equipment-asset-checkout-cta"
                            >
                              <ProjectIcon name="plus" />
                              <span>{t('actions.checkoutThisAsset')}</span>
                            </Button>
                          )}
                          {canManageCatalog && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setAssetFormMode('edit');
                                setAssetFormTarget(activeAsset);
                                setAssetFormOpen(true);
                              }}
                              data-testid="equipment-asset-edit-btn"
                            >
                              <ProjectIcon name="edit" />
                              <span>{t('actions.edit')}</span>
                            </Button>
                          )}
                          {activeAssetCanDelete && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11 gap-1.5 text-destructive hover:text-destructive"
                              onClick={() => {
                                setDeleteAssetTarget(activeAsset);
                                setDeleteAssetError(null);
                              }}
                              data-testid="equipment-asset-delete-btn"
                            >
                              <ProjectIcon name="trash" />
                              <span>{t('actions.delete')}</span>
                            </Button>
                          )}
                        </div>
                      </div>

                      {canManageCatalog && activeAssetHasHistory && activeAsset.status !== 'checked_out' && (
                        <p className="text-xs text-muted-foreground">
                          {t('catalog.deleteLockedHistoryHint')}
                        </p>
                      )}

                      <dl className="grid grid-cols-1 gap-3 rounded-lg border border-border bg-muted/30 p-3.5 text-sm sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('catalog.dailyRateLabel')}
                          </dt>
                          <dd
                            className="font-medium tabular-nums text-foreground"
                            data-testid="equipment-asset-detail-rate"
                          >
                            {activeAsset.dailyRentalRate !== null
                              ? (formatNormalizedMoney(
                                  activeAsset.dailyRentalRate,
                                  activeAsset.currency,
                                  fmt.money,
                                ) ?? t('checkouts.noValue'))
                              : t('checkouts.rateRedacted')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('catalog.serialLabel')}
                          </dt>
                          <dd className="text-foreground">
                            {activeAsset.serialNumber || t('checkouts.noValue')}
                          </dd>
                        </div>

                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('catalog.vendorLabel')}
                          </dt>
                          <dd className="text-foreground">
                            {activeAsset.vendorName || t('checkouts.noValue')}
                          </dd>
                        </div>

                        {activeAsset.activeCheckout && (
                          <div>
                            <dt className="text-xs text-muted-foreground">
                              {t('catalog.activeCheckoutLabel')}
                            </dt>
                            <dd className="text-foreground">
                              {activeAsset.activeCheckout.checkoutNumber}
                              {activeAsset.activeCheckout.projectName
                                ? ` (${activeAsset.activeCheckout.projectName})`
                                : ''}
                            </dd>
                          </div>
                        )}
                      </dl>

                      {activeAsset.notes && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-medium text-muted-foreground">
                            {t('catalog.notesLabel')}
                          </h4>
                          <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                            {activeAsset.notes}
                          </p>
                        </div>
                      )}

                      <section className="space-y-2 border-t border-border pt-4">
                        <h4 className="text-sm font-semibold text-foreground">
                          {t('catalog.recentCheckoutsTitle', {
                            count: String(activeAssetRecentCheckouts.length),
                          })}
                        </h4>
                        {activeAssetRecentCheckouts.length === 0 ? (
                          <p className="text-sm text-muted-foreground">
                            {t('catalog.recentCheckoutsEmpty')}
                          </p>
                        ) : (
                          <div className="space-y-2">
                            {activeAssetRecentCheckouts.map((c) => (
                              <div
                                key={c.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <p className="font-medium text-foreground">
                                    {c.checkoutNumber}
                                    {c.projectName ? ` - ${c.projectName}` : ''}
                                  </p>
                                  <p className="text-muted-foreground">
                                    {c.custodianName ||
                                      c.custodianMemberName ||
                                      t('checkouts.custodianUnassigned')}{' '}
                                    | {formatVietnamDay(c.checkedOutAt, fmt.date)}
                                  </p>
                                </div>
                                <Badge
                                  variant={equipmentCheckoutStatusBadgeVariant(
                                    c.status,
                                    c.overdue,
                                  )}
                                >
                                  {t(`checkoutStatus.${c.status}`)}
                                </Badge>
                              </div>
                            ))}
                          </div>
                        )}
                      </section>
                    </CardContent>
                  </Card>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* DIALOGS                                                           */}
      {/* ================================================================= */}
      <EquipmentAssetFormDialog
        mode={assetFormMode}
        asset={resolvedAssetFormTarget}
        defaultCurrency={projectCurrency}
        open={assetFormOpen}
        onOpenChange={setAssetFormOpen}
        onSaved={(res, isNew) => {
          if (isNew) {
            pendingSelectAssetIdRef.current = res.asset.id;
            setSelectedAssetId(res.asset.id);
          }
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      <EquipmentCheckoutFormDialog
        mode={checkoutFormMode}
        projectId={projectId}
        projectCurrency={projectCurrency}
        checkout={resolvedCheckoutFormTarget}
        availableAssets={availableAssetsForDialog}
        availableAssetsLoading={
          availableAssetsQuery.isLoading ||
          (availableAssetsQuery.isFetching && availableAssetsForDialog.length === 0)
        }
        preselectedAssetId={preselectedAsset?.id ?? null}
        members={members}
        open={checkoutFormOpen}
        onOpenChange={(nextOpen) => {
          setCheckoutFormOpen(nextOpen);
          if (!nextOpen) setPreselectedAsset(null);
        }}
        onSaved={(res, isNew) => {
          patchCheckoutMutationInCache(res);
          if (isNew) {
            setActiveWorkspace('checkouts');
            pendingSelectCheckoutIdRef.current = res.checkout.id;
            setSelectedCheckoutId(res.checkout.id);
          }
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      <ReturnCheckoutDialog
        projectId={projectId}
        projectStatus={projectStatus}
        projectCurrency={projectCurrency}
        isTemplate={isTemplate}
        canManageCatalog={canManageCatalog}
        checkout={resolvedReturnTarget}
        open={Boolean(returnTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setReturnTarget(null);
        }}
        onReturned={(res) => {
          patchCheckoutMutationInCache(res);
          if (res.expenseId) {
            void queryClient.invalidateQueries({ queryKey: orpc.projects.expenses.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.projects.budgetLines.list.key() });
          }
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      {/* Cancel Checkout Confirm Dialog */}
      <Dialog
        open={Boolean(cancelTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setCancelTarget(null);
            setCancelError(null);
            setCancelStaleConflict(false);
          }
        }}
      >
        <DialogContent closeLabel={tc('close')} data-testid="equipment-cancel-dialog">
          <DialogHeader>
            <DialogTitle>
              {t('cancelDialog.title', { number: resolvedCancelTarget?.checkoutNumber ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('cancelDialog.description', {
                asset: resolvedCancelTarget
                  ? `${resolvedCancelTarget.assetCode} - ${resolvedCancelTarget.assetName}`
                  : '',
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {cancelError && (
              <Alert variant="destructive" data-testid="equipment-cancel-error">
                <AlertDescription className="space-y-2">
                  <p>{cancelError}</p>
                  {cancelStaleConflict && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      onClick={() => {
                        setCancelStaleConflict(false);
                        setCancelError(null);
                        reloadAll();
                      }}
                    >
                      {t('actions.refreshLatest')}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={cancelReasonId}>{t('cancelDialog.reasonLabel')}</Label>
              <Textarea
                id={cancelReasonId}
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                maxLength={PROJECT_EQUIPMENT_CHECKOUT_RETURN_NOTE_MAX}
                placeholder={t('cancelDialog.reasonPlaceholder')}
                rows={3}
                data-testid="equipment-cancel-reason"
              />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setCancelTarget(null)}
              disabled={cancelCheckoutMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={cancelCheckoutMutation.isPending || !resolvedCancelTarget}
              onClick={() => {
                if (!resolvedCancelTarget) return;
                cancelCheckoutMutation.mutate({
                  projectId,
                  checkoutId: resolvedCancelTarget.id,
                  expectedUpdatedAt: resolvedCancelTarget.updatedAt,
                  reason: cancelReason.trim(),
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="equipment-cancel-confirm-btn"
            >
              {t('actions.confirmCancel')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Asset Confirm Dialog */}
      <Dialog
        open={Boolean(deleteAssetTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setDeleteAssetTarget(null);
            setDeleteAssetError(null);
          }
        }}
      >
        <DialogContent closeLabel={tc('close')} data-testid="equipment-asset-delete-dialog">
          <DialogHeader>
            <DialogTitle>
              {t('assetDeleteDialog.title', { code: deleteAssetTarget?.code ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('assetDeleteDialog.description', { name: deleteAssetTarget?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>

          {deleteAssetError && (
            <Alert variant="destructive" data-testid="equipment-asset-delete-error">
              <AlertDescription>{deleteAssetError}</AlertDescription>
            </Alert>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setDeleteAssetTarget(null)}
              disabled={deleteAssetMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={deleteAssetMutation.isPending || !deleteAssetTarget}
              onClick={() => {
                if (!deleteAssetTarget) return;
                deleteAssetMutation.mutate({
                  assetId: deleteAssetTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="equipment-asset-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Photo Confirm Dialog */}
      <Dialog
        open={Boolean(confirmDeletePhotoId)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmDeletePhotoId(null);
            setDeletePhotoError(null);
          }
        }}
      >
        <DialogContent closeLabel={tc('close')} data-testid="equipment-photo-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('photos.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('photos.deleteConfirmDescription', {
                filename:
                  activePhotos.find((p) => p.id === confirmDeletePhotoId)?.filename ?? '',
              })}
            </DialogDescription>
          </DialogHeader>
          {deletePhotoError && (
            <Alert variant="destructive" data-testid="equipment-photo-delete-error">
              <AlertDescription>{deletePhotoError}</AlertDescription>
            </Alert>
          )}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setConfirmDeletePhotoId(null)}
              disabled={deletePhotoMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={
                deletePhotoMutation.isPending || !activeCheckout || !confirmDeletePhotoId
              }
              onClick={() => {
                if (!activeCheckout || !confirmDeletePhotoId) return;
                deletePhotoMutation.mutate({
                  projectId,
                  checkoutId: activeCheckout.id,
                  photoId: confirmDeletePhotoId,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="equipment-photo-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Photo Lightbox Dialog */}
      <Dialog
        open={Boolean(lightboxPhoto)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setLightboxPhotoId(null);
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-3xl"
          data-testid="equipment-photo-lightbox"
        >
          <DialogHeader>
            <DialogTitle>{t('photos.lightboxTitle')}</DialogTitle>
            <DialogDescription>
              {lightboxPhoto?.filename ?? ''}
              {lightboxPhoto?.caption ? ` - ${lightboxPhoto.caption}` : ''}
            </DialogDescription>
          </DialogHeader>
          {lightboxPhoto && (
            <div className="space-y-3">
              <div className="flex max-h-[65dvh] items-center justify-center overflow-hidden rounded-lg bg-muted/40">
                {photoBlobMap[lightboxPhoto.id]?.url ? (
                  <img
                    src={photoBlobMap[lightboxPhoto.id]!.url!}
                    alt={lightboxPhoto.caption || lightboxPhoto.filename}
                    className="max-h-[65dvh] w-auto object-contain"
                  />
                ) : (
                  <p className="p-6 text-sm text-muted-foreground">
                    {t('photos.loadingPreview')}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant={equipmentPhotoKindBadgeVariant(lightboxPhoto.kind)}>
                  {t(`photoKind.${lightboxPhoto.kind}`)}
                </Badge>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 gap-1.5"
                  onClick={() => void handlePhotoDownload(lightboxPhoto)}
                >
                  <ProjectIcon name="download" />
                  <span>{t('actions.downloadPhoto')}</span>
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
