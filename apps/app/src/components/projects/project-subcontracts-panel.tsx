// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 2: Subcontractor Work Packages & Progress Acceptance Certificates Studio.
// Mounted in the manager-only `subcontracts` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Features 6-KPI decimal.js summary strip, Wave 40B Slice 3 advisorSlot, status + BOQ filters,
// keyset pagination with request-generation fencing, Daily Site Log evidence picker,
// human-approved Approve/Reject decision flow with over-contract guardrail & atomic Project Expense handoff,
// optimistic concurrency (`expectedUpdatedAt` + `expectedSubcontractUpdatedAt`), and read-only archived mode.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_SITE_LOG_LIST_LIMIT_MAX,
  PROJECT_SUBCONTRACT_CERT_EDITABLE_STATUSES,
  PROJECT_SUBCONTRACT_CODE_MAX,
  PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX,
  PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX,
  PROJECT_SUBCONTRACT_STATUSES_CONTRACT,
  PROJECT_SUBCONTRACT_TITLE_MAX,
  PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX,
  PROJECT_SUBCONTRACT_VENDOR_NAME_MAX,
  PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectBudgetLine,
  type ProjectSiteLogItem,
  type ProjectStatus,
  type ProjectSubcontractCertEditableStatus,
  type ProjectSubcontractCertItem,
  type ProjectSubcontractCurrencyContract,
  type ProjectSubcontractDetail,
  type ProjectSubcontractItem,
  type ProjectSubcontractListCursor,
  type ProjectSubcontractListResult,
  type ProjectSubcontractStatusContract,
  type ProjectSubcontractSummary,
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
  PROJECT_SUBCONTRACT_DEFAULT_LIMIT,
  canApproveSubcontractCert,
  canCreateCertForSubcontract,
  canDeleteSubcontractCert,
  canDeleteSubcontractPackage,
  canEditSubcontractCert,
  canMutateSubcontracts,
  canRejectSubcontractCert,
  computeOverContractProjection,
  computeSubcontractCertPreview,
  createRequestFence,
  extractSubcontractErrorCode,
  formatSubcontractAmount,
  isSubcontractRemainingNegative,
  isSubcontractStaleError,
  listProjectSubcontracts,
  normalizeSubcontractMoneyInput,
  normalizeSubcontractRetentionPercent,
  resolveSubcontractProjectCurrency,
  subcontractCertStatusBadgeVariant,
  subcontractProgressBarPct,
  subcontractStatusBadgeVariant,
  toInputAmountString,
  type ProjectSubcontractsRpcClient,
} from '../../lib/project-subcontracts.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectSubcontractsAdvisorSlotContext {
  projectId: string;
  selectedSubcontract: ProjectSubcontractDetail | null;
  summary: ProjectSubcontractSummary | null;
  onReload: () => void;
}

export interface ProjectSubcontractsPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  projectCurrency?: ProjectBudgetCurrency | null | undefined;
  canManage: boolean;
  onOpenTimeTab?: (() => void) | undefined;
  onOpenSiteLogsTab?: (() => void) | undefined;
  advisorSlot?: ReactNode | ((ctx: ProjectSubcontractsAdvisorSlotContext) => ReactNode) | undefined;
  /** Deterministic test/SSR overrides. */
  initialListData?: ProjectSubcontractListResult | undefined;
  initialDetailData?: ProjectSubcontractDetail | undefined;
  initialBudgetLines?: readonly ProjectBudgetLine[] | undefined;
  initialSiteLogs?: readonly ProjectSiteLogItem[] | undefined;
  rpcClient?: ProjectSubcontractsRpcClient | undefined;
}

const STATUS_FILTERS: ReadonlyArray<'all' | ProjectSubcontractStatusContract> = [
  'all',
  ...PROJECT_SUBCONTRACT_STATUSES_CONTRACT,
];

function formatVietnamIsoDate(iso: string | null | undefined, formatDate: (d: string) => string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

// ---------------------------------------------------------------------------
// Create / Edit Work Package Dialog
// ---------------------------------------------------------------------------

interface SubcontractPackageFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  currency: ProjectSubcontractCurrencyContract;
  subcontract: ProjectSubcontractItem | null;
  budgetLines: readonly ProjectBudgetLine[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (pkg: ProjectSubcontractItem, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function SubcontractPackageFormDialog({
  mode,
  projectId,
  currency,
  subcontract,
  budgetLines,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: SubcontractPackageFormDialogProps) {
  const t = useTranslations('projects.subcontracts');
  const tc = useTranslations('common');

  const codeId = useId();
  const statusId = useId();
  const vendorNameId = useId();
  const vendorContactId = useId();
  const titleId = useId();
  const budgetLineId = useId();
  const contractAmountId = useId();
  const retentionPercentId = useId();
  const startDateId = useId();
  const dueDateId = useId();
  const scopeSummaryId = useId();

  const [code, setCode] = useState('');
  const [status, setStatus] = useState<ProjectSubcontractStatusContract>('active');
  const [vendorName, setVendorName] = useState('');
  const [vendorContact, setVendorContact] = useState('');
  const [title, setTitle] = useState('');
  const [selectedBudgetLineId, setSelectedBudgetLineId] = useState('');
  const [contractAmount, setContractAmount] = useState('');
  const [retentionPercent, setRetentionPercent] = useState('5');
  const [startDate, setStartDate] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [scopeSummary, setScopeSummary] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  const initKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${subcontract?.id ?? 'new'}`;
    const currentUpdatedAt = subcontract?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;
    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && subcontract) {
      setCode(subcontract.code);
      setStatus(subcontract.status);
      setVendorName(subcontract.vendorName);
      setVendorContact(subcontract.vendorContact);
      setTitle(subcontract.title);
      setSelectedBudgetLineId(subcontract.budgetLineId ?? '');
      setContractAmount(toInputAmountString(subcontract.contractAmount, subcontract.currency));
      setRetentionPercent(subcontract.retentionPercent);
      setStartDate(subcontract.startDate ?? '');
      setDueDate(subcontract.dueDate ?? '');
      setScopeSummary(subcontract.scopeSummary);
    } else {
      setCode('');
      setStatus('active');
      setVendorName('');
      setVendorContact('');
      setTitle('');
      setSelectedBudgetLineId('');
      setContractAmount('');
      setRetentionPercent('5');
      setStartDate('');
      setDueDate('');
      setScopeSummary('');
    }
    setFormError(null);
    setStaleConflict(false);
  }, [open, mode, subcontract, waitingReload, snapshotUpdatedAt]);

  const activeBudgetLines = useMemo(
    () =>
      budgetLines.filter(
        (line) =>
          line.status !== 'archived' || (mode === 'edit' && subcontract?.budgetLineId === line.id),
      ),
    [budgetLines, mode, subcontract?.budgetLineId],
  );

  const createMutation = useMutation(
    orpc.projects.subcontracts.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.packageCreated'), 'success');
        onSaved(res.subcontract, true);
        onOpenChange(false);
      },
      onError: (err) => {
        const errCode = extractSubcontractErrorCode(err);
        if (errCode === 'PROJECT_SUBCONTRACT_CODE_EXISTS') {
          setFormError(t('errors.codeExists'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.subcontracts.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.packageUpdated'), 'success');
        onSaved(res.subcontract, false);
        onOpenChange(false);
      },
      onError: (err) => {
        const errCode = extractSubcontractErrorCode(err);
        if (isSubcontractStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.packageStale'));
          return;
        }
        if (errCode === 'PROJECT_SUBCONTRACT_CODE_EXISTS') {
          setFormError(t('errors.codeExists'));
          return;
        }
        if (errCode === 'PROJECT_SUBCONTRACT_AMOUNT_BELOW_CERTIFIED') {
          setFormError(t('errors.amountBelowCertified'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;
  const activeCurrency = mode === 'edit' && subcontract ? subcontract.currency : currency;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setStaleConflict(false);

    const trimmedVendor = vendorName.trim();
    const trimmedTitle = title.trim();
    if (!trimmedVendor) {
      setFormError(t('errors.vendorNameRequired'));
      return;
    }
    if (!trimmedTitle) {
      setFormError(t('errors.titleRequired'));
      return;
    }

    const normalizedAmount = normalizeSubcontractMoneyInput(contractAmount, {
      allowZero: false,
      currency: activeCurrency,
    });
    if (normalizedAmount === null) {
      setFormError(t('errors.contractAmountInvalid'));
      return;
    }

    const normalizedRetention = normalizeSubcontractRetentionPercent(
      retentionPercent.trim() === '' ? '0' : retentionPercent,
    );
    if (normalizedRetention === null) {
      setFormError(t('errors.retentionInvalid'));
      return;
    }

    const trimmedStart = startDate.trim() || null;
    const trimmedDue = dueDate.trim() || null;
    if (trimmedStart !== null && trimmedDue !== null && trimmedDue < trimmedStart) {
      setFormError(t('errors.dateOrderInvalid'));
      return;
    }

    const trimmedCode = code.trim();
    const trimmedBudgetLine = selectedBudgetLineId.trim() || null;

    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        budgetLineId: trimmedBudgetLine,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        vendorName: trimmedVendor,
        vendorContact: vendorContact.trim(),
        title: trimmedTitle,
        scopeSummary: scopeSummary.trim(),
        contractAmount: normalizedAmount,
        currency: activeCurrency,
        retentionPercent: normalizedRetention,
        startDate: trimmedStart,
        dueDate: trimmedDue,
        status,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (subcontract) {
      updateMutation.mutate({
        projectId,
        subcontractId: subcontract.id,
        expectedUpdatedAt: expectedUpdatedAt || subcontract.updatedAt,
        budgetLineId: trimmedBudgetLine,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        vendorName: trimmedVendor,
        vendorContact: vendorContact.trim(),
        title: trimmedTitle,
        scopeSummary: scopeSummary.trim(),
        contractAmount: normalizedAmount,
        retentionPercent: normalizedRetention,
        startDate: trimmedStart,
        dueDate: trimmedDue,
        status,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="subcontract-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('packageForm.createTitle') : t('packageForm.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create'
              ? t('packageForm.createDescription')
              : t('packageForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="subcontract-form-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setFormError(null);
                  }}
                  data-testid="subcontract-form-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="subcontract-form-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={codeId}>{t('packageForm.codeLabel')}</Label>
              <Input
                id={codeId}
                maxLength={PROJECT_SUBCONTRACT_CODE_MAX}
                value={code}
                placeholder={t('packageForm.codePlaceholder')}
                onChange={(e) => setCode(e.target.value)}
                className="min-h-11"
                data-testid="subcontract-form-code"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={statusId}>{t('packageForm.statusLabel')}</Label>
              <NativeSelect
                id={statusId}
                value={status}
                onChange={(e) => setStatus(e.target.value as ProjectSubcontractStatusContract)}
                className="w-full [&>select]:min-h-11"
                data-testid="subcontract-form-status"
              >
                {PROJECT_SUBCONTRACT_STATUSES_CONTRACT.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {t(`status.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={vendorNameId}>{t('packageForm.vendorNameLabel')}</Label>
              <Input
                id={vendorNameId}
                required
                maxLength={PROJECT_SUBCONTRACT_VENDOR_NAME_MAX}
                value={vendorName}
                placeholder={t('packageForm.vendorNamePlaceholder')}
                onChange={(e) => setVendorName(e.target.value)}
                className="min-h-11"
                data-testid="subcontract-form-vendor-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={vendorContactId}>{t('packageForm.vendorContactLabel')}</Label>
              <Input
                id={vendorContactId}
                maxLength={PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX}
                value={vendorContact}
                placeholder={t('packageForm.vendorContactPlaceholder')}
                onChange={(e) => setVendorContact(e.target.value)}
                className="min-h-11"
                data-testid="subcontract-form-vendor-contact"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={titleId}>{t('packageForm.titleLabel')}</Label>
            <Input
              id={titleId}
              required
              maxLength={PROJECT_SUBCONTRACT_TITLE_MAX}
              value={title}
              placeholder={t('packageForm.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
              data-testid="subcontract-form-title"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={budgetLineId}>{t('packageForm.budgetLineLabel')}</Label>
            <NativeSelect
              id={budgetLineId}
              value={selectedBudgetLineId}
              onChange={(e) => setSelectedBudgetLineId(e.target.value)}
              className="w-full [&>select]:min-h-11"
              data-testid="subcontract-form-budget-line"
            >
              <NativeSelectOption value="">{t('packageForm.noBudgetLine')}</NativeSelectOption>
              {activeBudgetLines.map((line) => (
                <NativeSelectOption key={line.id} value={line.id}>
                  {`${line.code} - ${line.name}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={contractAmountId}>
                {t('packageForm.contractAmountLabel', { currency: activeCurrency })}
              </Label>
              <Input
                id={contractAmountId}
                type="text"
                inputMode="decimal"
                required
                value={contractAmount}
                placeholder={t('packageForm.contractAmountPlaceholder')}
                onChange={(e) => setContractAmount(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="subcontract-form-amount"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={retentionPercentId}>{t('packageForm.retentionPercentLabel')}</Label>
              <Input
                id={retentionPercentId}
                type="text"
                inputMode="decimal"
                value={retentionPercent}
                onChange={(e) => setRetentionPercent(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="subcontract-form-retention"
              />
              <p className="text-xs text-muted-foreground">{t('packageForm.retentionHint')}</p>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={startDateId}>{t('packageForm.startDateLabel')}</Label>
              <Input
                id={startDateId}
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                className="min-h-11"
                data-testid="subcontract-form-start-date"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={dueDateId}>{t('packageForm.dueDateLabel')}</Label>
              <Input
                id={dueDateId}
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="min-h-11"
                data-testid="subcontract-form-due-date"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={scopeSummaryId}>{t('packageForm.scopeSummaryLabel')}</Label>
            <Textarea
              id={scopeSummaryId}
              rows={3}
              maxLength={PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX}
              value={scopeSummary}
              placeholder={t('packageForm.scopeSummaryPlaceholder')}
              onChange={(e) => setScopeSummary(e.target.value)}
              data-testid="subcontract-form-scope"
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
              data-testid="subcontract-form-submit"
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
// Create / Edit Progress Acceptance Certificate Dialog
// ---------------------------------------------------------------------------

interface SubcontractCertFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  subcontract: ProjectSubcontractItem;
  cert: ProjectSubcontractCertItem | null;
  siteLogs: readonly ProjectSiteLogItem[];
  hasInitialSiteLogs: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
  onReloadLatest: () => void;
}

function SubcontractCertFormDialog({
  mode,
  projectId,
  subcontract,
  cert,
  siteLogs,
  hasInitialSiteLogs,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: SubcontractCertFormDialogProps) {
  const t = useTranslations('projects.subcontracts');
  const tc = useTranslations('common');
  const f = useFormat();

  const periodFromId = useId();
  const periodToId = useId();
  const siteLogId = useId();
  const claimedId = useId();
  const certifiedId = useId();
  const retentionHeldId = useId();
  const statusId = useId();
  const workSummaryId = useId();
  const inspectionNotesId = useId();

  const [periodFrom, setPeriodFrom] = useState('');
  const [periodTo, setPeriodTo] = useState('');
  const [selectedSiteLogId, setSelectedSiteLogId] = useState('');
  const [claimedAmount, setClaimedAmount] = useState('');
  const [certifiedAmount, setCertifiedAmount] = useState('');
  const [retentionHeld, setRetentionHeld] = useState('');
  const [retentionTouched, setRetentionTouched] = useState(false);
  const [status, setStatus] = useState<ProjectSubcontractCertEditableStatus>('submitted');
  const [workSummary, setWorkSummary] = useState('');
  const [inspectionNotes, setInspectionNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  const initKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${subcontract.id}:${cert?.id ?? 'new'}`;
    const currentUpdatedAt = cert?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;
    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && cert) {
      setPeriodFrom(cert.periodFrom ?? '');
      setPeriodTo(cert.periodTo ?? '');
      setSelectedSiteLogId(cert.siteLogId ?? '');
      setClaimedAmount(toInputAmountString(cert.claimedAmount, cert.currency));
      setCertifiedAmount(toInputAmountString(cert.certifiedAmount, cert.currency));
      const autoBaseline = computeSubcontractCertPreview({
        claimedAmount: cert.claimedAmount,
        certifiedAmount: cert.certifiedAmount,
        retentionPercent: subcontract.retentionPercent,
        currency: cert.currency,
        allowZeroCertified: true,
      });
      const matchesAuto = autoBaseline.ok && autoBaseline.retentionHeld === cert.retentionHeld;
      setRetentionHeld(matchesAuto ? '' : toInputAmountString(cert.retentionHeld, cert.currency));
      setRetentionTouched(!matchesAuto);
      setStatus(cert.status === 'submitted' ? 'submitted' : 'draft');
      setWorkSummary(cert.workSummary);
      setInspectionNotes(cert.inspectionNotes);
    } else {
      const today = vietnamToday(new Date());
      setPeriodFrom(today);
      setPeriodTo(today);
      setSelectedSiteLogId('');
      setClaimedAmount('');
      setCertifiedAmount('');
      setRetentionHeld('');
      setRetentionTouched(false);
      setStatus('submitted');
      setWorkSummary('');
      setInspectionNotes('');
    }
    setFormError(null);
    setStaleConflict(false);
  }, [open, mode, subcontract.id, subcontract.retentionPercent, cert, waitingReload, snapshotUpdatedAt]);

  const validPeriodFrom = /^\d{4}-\d{2}-\d{2}$/.test(periodFrom.trim()) ? periodFrom.trim() : undefined;
  const validPeriodTo = /^\d{4}-\d{2}-\d{2}$/.test(periodTo.trim()) ? periodTo.trim() : undefined;
  const periodRangeValid =
    Boolean(validPeriodFrom || validPeriodTo) &&
    !(validPeriodFrom && validPeriodTo && validPeriodTo < validPeriodFrom);

  const periodSiteLogsQuery = useQuery({
    ...orpc.projects.siteLogs.list.queryOptions({
      input: {
        projectId,
        ...(validPeriodFrom ? { fromDate: validPeriodFrom } : {}),
        ...(validPeriodTo ? { toDate: validPeriodTo } : {}),
        limit: PROJECT_SITE_LOG_LIST_LIMIT_MAX,
      },
    }),
    enabled: open && !hasInitialSiteLogs && Boolean(projectId) && periodRangeValid,
    staleTime: 30_000,
    retry: false,
  });

  const mergedSiteLogs = useMemo<readonly ProjectSiteLogItem[]>(() => {
    const periodItems = periodSiteLogsQuery.data?.items ?? [];
    if (periodItems.length === 0) return siteLogs;
    const seen = new Set(periodItems.map((log) => log.id));
    const combined: ProjectSiteLogItem[] = [...periodItems];
    for (const log of siteLogs) {
      if (!seen.has(log.id)) {
        seen.add(log.id);
        combined.push(log);
      }
    }
    return combined;
  }, [periodSiteLogsQuery.data?.items, siteLogs]);

  const preview = useMemo(
    () =>
      computeSubcontractCertPreview({
        claimedAmount,
        certifiedAmount: certifiedAmount.trim() || undefined,
        retentionPercent: subcontract.retentionPercent,
        explicitRetentionHeld: retentionHeld.trim() || undefined,
        currency: subcontract.currency,
        allowZeroCertified: true,
      }),
    [claimedAmount, certifiedAmount, retentionHeld, subcontract.retentionPercent, subcontract.currency],
  );

  const overProjection = useMemo(() => {
    if (!preview.ok) return null;
    return computeOverContractProjection({
      contractAmount: subcontract.contractAmount,
      cumulativeCertified: subcontract.cumulativeCertified,
      certCertifiedAmount: preview.certifiedAmount,
      currency: subcontract.currency,
    });
  }, [preview, subcontract.contractAmount, subcontract.cumulativeCertified, subcontract.currency]);

  const createCertMutation = useMutation(
    orpc.projects.subcontracts.createCert.mutationOptions({
      onSuccess: () => {
        toast(t('toasts.certCreated'), 'success');
        onSaved();
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateCertMutation = useMutation(
    orpc.projects.subcontracts.updateCert.mutationOptions({
      onSuccess: () => {
        toast(t('toasts.certUpdated'), 'success');
        onSaved();
        onOpenChange(false);
      },
      onError: (err) => {
        if (isSubcontractStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.certStale'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createCertMutation.isPending || updateCertMutation.isPending;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setStaleConflict(false);

    const trimmedFrom = periodFrom.trim() || null;
    const trimmedTo = periodTo.trim() || null;
    if (trimmedFrom !== null && trimmedTo !== null && trimmedTo < trimmedFrom) {
      setFormError(t('errors.dateOrderInvalid'));
      return;
    }

    if (!preview.ok) {
      if (preview.reason === 'invalidClaimed') setFormError(t('errors.claimedAmountInvalid'));
      else if (preview.reason === 'invalidCertified') setFormError(t('errors.certifiedAmountInvalid'));
      else if (preview.reason === 'certifiedExceedsClaimed') {
        setFormError(t('errors.certifiedExceedsClaimed'));
      } else if (preview.reason === 'invalidRetention') {
        setFormError(t('errors.retentionHeldInvalid'));
      } else {
        setFormError(t('errors.retentionExceedsCertified'));
      }
      return;
    }

    const trimmedSiteLog = selectedSiteLogId.trim() || null;

    if (mode === 'create') {
      createCertMutation.mutate({
        projectId,
        subcontractId: subcontract.id,
        periodFrom: trimmedFrom,
        periodTo: trimmedTo,
        siteLogId: trimmedSiteLog,
        claimedAmount: preview.claimedAmount,
        certifiedAmount: preview.certifiedAmount,
        ...(preview.isManualRetention ? { retentionHeld: preview.retentionHeld } : {}),
        workSummary: workSummary.trim(),
        inspectionNotes: inspectionNotes.trim(),
        status,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (cert) {
      updateCertMutation.mutate({
        projectId,
        subcontractId: subcontract.id,
        certId: cert.id,
        expectedUpdatedAt: expectedUpdatedAt || cert.updatedAt,
        periodFrom: trimmedFrom,
        periodTo: trimmedTo,
        siteLogId: trimmedSiteLog,
        claimedAmount: preview.claimedAmount,
        certifiedAmount: preview.certifiedAmount,
        retentionHeld: preview.retentionHeld,
        workSummary: workSummary.trim(),
        inspectionNotes: inspectionNotes.trim(),
        status,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="subcontract-cert-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create'
              ? t('certForm.createTitle')
              : t('certForm.editTitle', { certNo: String(cert?.certNo ?? '') })}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('certForm.createDescription') : t('certForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="cert-form-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setFormError(null);
                  }}
                  data-testid="cert-form-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="cert-form-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={periodFromId}>{t('certForm.periodFromLabel')}</Label>
              <Input
                id={periodFromId}
                type="date"
                value={periodFrom}
                onChange={(e) => setPeriodFrom(e.target.value)}
                className="min-h-11"
                data-testid="cert-form-period-from"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={periodToId}>{t('certForm.periodToLabel')}</Label>
              <Input
                id={periodToId}
                type="date"
                value={periodTo}
                onChange={(e) => setPeriodTo(e.target.value)}
                className="min-h-11"
                data-testid="cert-form-period-to"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={statusId}>{t('certForm.statusLabel')}</Label>
              <NativeSelect
                id={statusId}
                value={status}
                onChange={(e) => setStatus(e.target.value as ProjectSubcontractCertEditableStatus)}
                className="w-full [&>select]:min-h-11"
                data-testid="cert-form-status"
              >
                {PROJECT_SUBCONTRACT_CERT_EDITABLE_STATUSES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {t(`certStatus.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={siteLogId}>{t('certForm.siteLogLabel')}</Label>
            <NativeSelect
              id={siteLogId}
              value={selectedSiteLogId}
              onChange={(e) => setSelectedSiteLogId(e.target.value)}
              className="w-full [&>select]:min-h-11"
              data-testid="cert-form-site-log"
            >
              <NativeSelectOption value="">{t('certForm.noSiteLogOption')}</NativeSelectOption>
              {mode === 'edit' &&
                cert?.siteLogId &&
                !mergedSiteLogs.some((log) => log.id === cert.siteLogId) && (
                  <NativeSelectOption key={cert.siteLogId} value={cert.siteLogId}>
                    {t('certForm.siteLogOption', {
                      date: cert.siteLogDate ?? '',
                      title: cert.siteLogTitle ?? cert.siteLogId,
                      photos: String(cert.siteLogPhotoCount),
                    })}
                  </NativeSelectOption>
                )}
              {mergedSiteLogs.map((log) => (
                <NativeSelectOption key={log.id} value={log.id}>
                  {t('certForm.siteLogOption', {
                    date: log.logDate,
                    title: log.title,
                    photos: String(log.photos.length),
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={claimedId}>
                {t('certForm.claimedAmountLabel', { currency: subcontract.currency })}
              </Label>
              <Input
                id={claimedId}
                type="text"
                inputMode="decimal"
                required
                value={claimedAmount}
                onChange={(e) => setClaimedAmount(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="cert-form-claimed"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={certifiedId}>
                {t('certForm.certifiedAmountLabel', { currency: subcontract.currency })}
              </Label>
              <Input
                id={certifiedId}
                type="text"
                inputMode="decimal"
                value={certifiedAmount}
                placeholder={t('certForm.certifiedPlaceholder')}
                onChange={(e) => {
                  setCertifiedAmount(e.target.value);
                  if (!retentionTouched) {
                    setRetentionHeld('');
                  }
                }}
                className="min-h-11 tabular-nums"
                data-testid="cert-form-certified"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={retentionHeldId}>
                {t('certForm.retentionHeldLabel', { currency: subcontract.currency })}
              </Label>
              <Input
                id={retentionHeldId}
                type="text"
                inputMode="decimal"
                value={retentionHeld}
                placeholder={t('certForm.retentionPlaceholder', {
                  pct: subcontract.retentionPercent,
                })}
                onChange={(e) => {
                  setRetentionHeld(e.target.value);
                  setRetentionTouched(e.target.value.trim() !== '');
                }}
                className="min-h-11 tabular-nums"
                data-testid="cert-form-retention"
              />
            </div>
          </div>

          {preview.ok && (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="cert-form-math-preview"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-foreground">{t('certForm.previewTitle')}</p>
                <Badge variant="outline">
                  {preview.isManualRetention
                    ? t('certForm.previewManualRetention')
                    : t('certForm.previewAutoRetention', { pct: subcontract.retentionPercent })}
                </Badge>
              </div>
              <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                <div>
                  <span className="text-muted-foreground">{t('detail.claimedLabel')}</span>
                  <p className="font-semibold tabular-nums text-foreground">
                    {formatSubcontractAmount(preview.claimedAmount, subcontract.currency, f.money)}
                  </p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('detail.certifiedLabel')}</span>
                  <p className="font-semibold tabular-nums text-foreground">
                    {formatSubcontractAmount(preview.certifiedAmount, subcontract.currency, f.money)}
                  </p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('detail.retentionShort')}</span>
                  <p className="font-semibold tabular-nums text-foreground" data-testid="cert-preview-retention">
                    {formatSubcontractAmount(preview.retentionHeld, subcontract.currency, f.money)}
                  </p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('detail.netPayableShort')}</span>
                  <p className="font-semibold tabular-nums text-primary" data-testid="cert-preview-net-payable">
                    {formatSubcontractAmount(preview.netPayable, subcontract.currency, f.money)}
                  </p>
                </div>
              </div>
              {overProjection?.isOverContract && (
                <p className="text-xs font-medium text-warning">
                  {t('certForm.previewOverContractHint', {
                    over: formatSubcontractAmount(overProjection.overAmount, subcontract.currency, f.money),
                  })}
                </p>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={workSummaryId}>{t('certForm.workSummaryLabel')}</Label>
            <Textarea
              id={workSummaryId}
              rows={2}
              maxLength={PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX}
              value={workSummary}
              placeholder={t('certForm.workSummaryPlaceholder')}
              onChange={(e) => setWorkSummary(e.target.value)}
              data-testid="cert-form-work-summary"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={inspectionNotesId}>{t('certForm.inspectionNotesLabel')}</Label>
            <Textarea
              id={inspectionNotesId}
              rows={2}
              maxLength={PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX}
              value={inspectionNotes}
              placeholder={t('certForm.inspectionNotesPlaceholder')}
              onChange={(e) => setInspectionNotes(e.target.value)}
              data-testid="cert-form-inspection-notes"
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
              data-testid="cert-form-submit"
            >
              {mode === 'create' ? t('actions.createCert') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Human-Approved Decide Certificate Dialog (Approve / Reject)
// ---------------------------------------------------------------------------

interface SubcontractCertDecideDialogProps {
  projectId: string;
  subcontract: ProjectSubcontractItem;
  cert: ProjectSubcontractCertItem | null;
  canApprove: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDecided: (expenseCreated: boolean) => void;
  onReloadLatest: () => void;
}

function SubcontractCertDecideDialog({
  projectId,
  subcontract,
  cert,
  canApprove,
  open,
  onOpenChange,
  onDecided,
  onReloadLatest,
}: SubcontractCertDecideDialogProps) {
  const t = useTranslations('projects.subcontracts');
  const tc = useTranslations('common');
  const f = useFormat();

  const certifiedInputId = useId();
  const retentionInputId = useId();
  const incurredOnId = useId();
  const notesInputId = useId();
  const allowOverContractId = useId();
  const recordExpenseId = useId();
  const billableId = useId();

  const [decision, setDecision] = useState<'approve' | 'reject'>(canApprove ? 'approve' : 'reject');
  const [certifiedAmount, setCertifiedAmount] = useState('');
  const [retentionHeld, setRetentionHeld] = useState('');
  const [retentionTouched, setRetentionTouched] = useState(false);
  const [incurredOn, setIncurredOn] = useState(() => vietnamToday(new Date()));
  const [inspectionNotes, setInspectionNotes] = useState('');
  const [allowOverContract, setAllowOverContract] = useState(false);
  const [recordExpense, setRecordExpense] = useState(true);
  const [billable, setBillable] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedCertUpdatedAt, setExpectedCertUpdatedAt] = useState('');
  const [expectedSubcontractUpdatedAt, setExpectedSubcontractUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotVersionKey, setSnapshotVersionKey] = useState('');

  const initKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !cert) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const versionKey = `${cert.updatedAt}|${subcontract.updatedAt}`;
    const shouldInit =
      initKeyRef.current !== cert.id || (waitingReload && versionKey !== snapshotVersionKey);
    if (!shouldInit) return;

    if (waitingReload && cert.status !== 'draft' && cert.status !== 'submitted') {
      setWaitingReload(false);
      toast(t('errors.certStale'), 'error');
      onOpenChange(false);
      return;
    }

    initKeyRef.current = cert.id;
    setSnapshotVersionKey(versionKey);
    setExpectedCertUpdatedAt(cert.updatedAt);
    setExpectedSubcontractUpdatedAt(subcontract.updatedAt);
    setWaitingReload(false);

    setDecision(canApprove ? 'approve' : 'reject');
    setCertifiedAmount(toInputAmountString(cert.certifiedAmount, cert.currency));
    const autoBaseline = computeSubcontractCertPreview({
      claimedAmount: cert.claimedAmount,
      certifiedAmount: cert.certifiedAmount,
      retentionPercent: subcontract.retentionPercent,
      currency: cert.currency,
      allowZeroCertified: true,
    });
    const matchesAuto = autoBaseline.ok && autoBaseline.retentionHeld === cert.retentionHeld;
    setRetentionHeld(matchesAuto ? '' : toInputAmountString(cert.retentionHeld, cert.currency));
    setRetentionTouched(!matchesAuto);
    setIncurredOn(vietnamToday(new Date()));
    setInspectionNotes(cert.inspectionNotes);
    setAllowOverContract(false);
    setRecordExpense(true);
    setBillable(false);
    setFormError(null);
    setStaleConflict(false);
  }, [
    open,
    cert,
    subcontract.updatedAt,
    subcontract.retentionPercent,
    canApprove,
    waitingReload,
    snapshotVersionKey,
    onOpenChange,
    t,
  ]);

  const approvePreview = useMemo(() => {
    if (!cert) return null;
    return computeSubcontractCertPreview({
      claimedAmount: cert.claimedAmount,
      certifiedAmount,
      retentionPercent: subcontract.retentionPercent,
      explicitRetentionHeld: retentionHeld.trim() || undefined,
      currency: subcontract.currency,
      allowZeroCertified: false,
    });
  }, [cert, certifiedAmount, retentionHeld, subcontract.retentionPercent, subcontract.currency]);

  const overProjection = useMemo(() => {
    if (!approvePreview || !approvePreview.ok) return null;
    return computeOverContractProjection({
      contractAmount: subcontract.contractAmount,
      cumulativeCertified: subcontract.cumulativeCertified,
      certCertifiedAmount: approvePreview.certifiedAmount,
      currency: subcontract.currency,
    });
  }, [approvePreview, subcontract.contractAmount, subcontract.cumulativeCertified, subcontract.currency]);

  const decideMutation = useMutation(
    orpc.projects.subcontracts.decideCert.mutationOptions({
      onSuccess: (res, variables) => {
        if (variables.decision === 'reject') {
          toast(t('toasts.certRejected'), 'success');
        } else if (res.expenseId) {
          toast(t('toasts.certApprovedWithExpense'), 'success');
        } else {
          toast(t('toasts.certApproved'), 'success');
        }
        onDecided(Boolean(res.expenseId));
        onOpenChange(false);
      },
      onError: (err) => {
        if (isSubcontractStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.certStale'));
          return;
        }
        const errCode = extractSubcontractErrorCode(err);
        if (errCode === 'PROJECT_SUBCONTRACT_CERT_OVER_CONTRACT') {
          setFormError(t('errors.overContractConfirmRequired'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = decideMutation.isPending;
  const isZeroNetPayable = Boolean(approvePreview?.ok && approvePreview.isZeroNetPayable);
  const effectiveRecordExpense = decision === 'approve' && !isZeroNetPayable && recordExpense;
  const requiresOverContractOverride = Boolean(
    decision === 'approve' && overProjection?.isOverContract,
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!cert) return;
    setFormError(null);
    setStaleConflict(false);

    if (decision === 'reject') {
      decideMutation.mutate({
        projectId,
        subcontractId: subcontract.id,
        certId: cert.id,
        expectedUpdatedAt: expectedCertUpdatedAt || cert.updatedAt,
        expectedSubcontractUpdatedAt: expectedSubcontractUpdatedAt || subcontract.updatedAt,
        decision: 'reject',
        inspectionNotes: inspectionNotes.trim(),
        allowOverContract: false,
        recordExpense: false,
        billable: false,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    if (!approvePreview || !approvePreview.ok) {
      if (approvePreview?.reason === 'invalidCertified') {
        setFormError(t('errors.approvePositiveRequired'));
      } else if (approvePreview?.reason === 'certifiedExceedsClaimed') {
        setFormError(t('errors.certifiedExceedsClaimed'));
      } else if (approvePreview?.reason === 'invalidRetention') {
        setFormError(t('errors.retentionHeldInvalid'));
      } else if (approvePreview?.reason === 'retentionExceedsCertified') {
        setFormError(t('errors.retentionExceedsCertified'));
      } else {
        setFormError(t('errors.approvePositiveRequired'));
      }
      return;
    }

    if (overProjection?.isOverContract && !allowOverContract) {
      setFormError(t('errors.overContractConfirmRequired'));
      return;
    }

    decideMutation.mutate({
      projectId,
      subcontractId: subcontract.id,
      certId: cert.id,
      expectedUpdatedAt: expectedCertUpdatedAt || cert.updatedAt,
      expectedSubcontractUpdatedAt: expectedSubcontractUpdatedAt || subcontract.updatedAt,
      decision: 'approve',
      certifiedAmount: approvePreview.certifiedAmount,
      retentionHeld: approvePreview.retentionHeld,
      inspectionNotes: inspectionNotes.trim(),
      allowOverContract: Boolean(overProjection?.isOverContract && allowOverContract),
      recordExpense: effectiveRecordExpense,
      ...(effectiveRecordExpense && /^\d{4}-\d{2}-\d{2}$/.test(incurredOn)
        ? { incurredOn }
        : {}),
      billable: effectiveRecordExpense && billable,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="subcontract-cert-decide-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {t('decideDialog.title', { certNo: String(cert?.certNo ?? '') })}
          </DialogTitle>
          <DialogDescription>{t('decideDialog.description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="cert-decide-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setFormError(null);
                  }}
                  data-testid="cert-decide-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="cert-decide-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <p className="text-xs font-medium text-foreground">{t('decideDialog.modeLabel')}</p>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant={decision === 'approve' ? 'default' : 'outline'}
                className="min-h-11"
                disabled={!canApprove || busy}
                onClick={() => {
                  setDecision('approve');
                  setFormError(null);
                }}
                data-testid="cert-decide-mode-approve"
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
                data-testid="cert-decide-mode-reject"
              >
                <ProjectIcon name="remove" />
                <span>{t('decideDialog.rejectTab')}</span>
              </Button>
            </div>
          </div>

          {decision === 'approve' && cert ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={certifiedInputId}>
                    {t('decideDialog.certifiedAmountLabel', { currency: subcontract.currency })}
                  </Label>
                  <Input
                    id={certifiedInputId}
                    type="text"
                    inputMode="decimal"
                    required
                    value={certifiedAmount}
                    onChange={(e) => {
                      setCertifiedAmount(e.target.value);
                      if (!retentionTouched) {
                        setRetentionHeld('');
                      }
                    }}
                    className="min-h-11 tabular-nums"
                    data-testid="cert-decide-certified-input"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={retentionInputId}>
                    {t('decideDialog.retentionHeldLabel', { currency: subcontract.currency })}
                  </Label>
                  <Input
                    id={retentionInputId}
                    type="text"
                    inputMode="decimal"
                    value={retentionHeld}
                    placeholder={t('certForm.retentionPlaceholder', {
                      pct: subcontract.retentionPercent,
                    })}
                    onChange={(e) => {
                      setRetentionHeld(e.target.value);
                      setRetentionTouched(e.target.value.trim() !== '');
                    }}
                    className="min-h-11 tabular-nums"
                    data-testid="cert-decide-retention-input"
                  />
                </div>
              </div>

              {approvePreview?.ok && overProjection && (
                <div
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5"
                  data-testid="cert-decide-breakdown"
                >
                  <p className="text-xs font-semibold text-foreground">
                    {t('decideDialog.breakdownTitle')}
                  </p>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                    <div>
                      <dt className="text-muted-foreground">{t('detail.claimedLabel')}</dt>
                      <dd className="font-semibold tabular-nums text-foreground">
                        {formatSubcontractAmount(approvePreview.claimedAmount, subcontract.currency, f.money)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('detail.certifiedLabel')}</dt>
                      <dd className="font-semibold tabular-nums text-foreground">
                        {formatSubcontractAmount(approvePreview.certifiedAmount, subcontract.currency, f.money)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('detail.retentionShort')}</dt>
                      <dd className="font-semibold tabular-nums text-foreground">
                        {formatSubcontractAmount(approvePreview.retentionHeld, subcontract.currency, f.money)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('detail.netPayableShort')}</dt>
                      <dd
                        className="font-semibold tabular-nums text-primary"
                        data-testid="cert-decide-net-payable"
                      >
                        {formatSubcontractAmount(approvePreview.netPayable, subcontract.currency, f.money)}
                      </dd>
                    </div>
                  </dl>
                  <div className="border-t border-border pt-2">
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-4">
                      <div>
                        <dt className="text-muted-foreground">{t('decideDialog.previousCumulative')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {formatSubcontractAmount(overProjection.previousCumulative, subcontract.currency, f.money)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{t('decideDialog.projectedCumulative')}</dt>
                        <dd
                          className={cn(
                            'font-semibold tabular-nums',
                            overProjection.isOverContract ? 'text-destructive' : 'text-foreground',
                          )}
                          data-testid="cert-decide-projected-cumulative"
                        >
                          {formatSubcontractAmount(overProjection.projectedCumulative, subcontract.currency, f.money)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{t('decideDialog.contractCap')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {formatSubcontractAmount(overProjection.contractAmount, subcontract.currency, f.money)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">{t('decideDialog.remainingAfter')}</dt>
                        <dd
                          className={cn(
                            'font-semibold tabular-nums',
                            isSubcontractRemainingNegative(overProjection.remainingAfterApproval)
                              ? 'text-destructive'
                              : 'text-foreground',
                          )}
                        >
                          {formatSubcontractAmount(
                            overProjection.remainingAfterApproval,
                            subcontract.currency,
                            f.money,
                          )}
                        </dd>
                      </div>
                    </dl>
                  </div>
                </div>
              )}

              {requiresOverContractOverride && overProjection && (
                <Alert variant="destructive" data-testid="cert-decide-over-contract-warning">
                  <AlertDescription className="space-y-3">
                    <div className="space-y-1">
                      <p className="font-semibold">{t('decideDialog.overContractTitle')}</p>
                      <p className="text-xs">
                        {t('decideDialog.overContractHelp', {
                          projected: formatSubcontractAmount(
                            overProjection.projectedCumulative,
                            subcontract.currency,
                            f.money,
                          ),
                          contract: formatSubcontractAmount(
                            overProjection.contractAmount,
                            subcontract.currency,
                            f.money,
                          ),
                          over: formatSubcontractAmount(
                            overProjection.overAmount,
                            subcontract.currency,
                            f.money,
                          ),
                        })}
                      </p>
                    </div>
                    <div className="flex min-h-11 items-center gap-2.5">
                      <Checkbox
                        id={allowOverContractId}
                        checked={allowOverContract}
                        disabled={busy}
                        onCheckedChange={(checked) => setAllowOverContract(Boolean(checked))}
                        data-testid="cert-decide-allow-over-contract"
                      />
                      <Label htmlFor={allowOverContractId} className="cursor-pointer text-xs font-medium">
                        {t('decideDialog.allowOverContractLabel')}
                      </Label>
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              <div className="space-y-3 rounded-lg border border-border bg-card p-3.5">
                <div className="flex min-h-11 items-start gap-2.5">
                  <Checkbox
                    id={recordExpenseId}
                    checked={effectiveRecordExpense}
                    disabled={isZeroNetPayable || busy}
                    onCheckedChange={(checked) => setRecordExpense(Boolean(checked))}
                    className="mt-0.5"
                    data-testid="cert-decide-record-expense"
                  />
                  <div className="space-y-1">
                    <Label htmlFor={recordExpenseId} className="cursor-pointer text-sm font-medium">
                      {t('decideDialog.recordExpenseLabel')}
                    </Label>
                    {isZeroNetPayable ? (
                      <p className="text-xs text-muted-foreground" data-testid="cert-decide-zero-net-hint">
                        {t('decideDialog.recordExpenseZeroHint')}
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
                        data-testid="cert-decide-incurred-on"
                      />
                    </div>
                    <div className="flex min-h-11 items-center gap-2.5 pt-4">
                      <Checkbox
                        id={billableId}
                        checked={billable}
                        disabled={busy}
                        onCheckedChange={(checked) => setBillable(Boolean(checked))}
                        data-testid="cert-decide-billable"
                      />
                      <Label htmlFor={billableId} className="cursor-pointer text-xs">
                        {t('decideDialog.billableLabel')}
                      </Label>
                    </div>
                  </div>
                )}

                <p className="text-xs text-muted-foreground">{t('decideDialog.freezeNoticeHelp')}</p>
              </div>
            </>
          ) : (
            <Alert>
              <AlertDescription className="text-xs">{t('decideDialog.rejectHint')}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={notesInputId}>{t('decideDialog.inspectionNotesLabel')}</Label>
            <Textarea
              id={notesInputId}
              rows={2}
              maxLength={PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX}
              value={inspectionNotes}
              placeholder={t('decideDialog.inspectionNotesPlaceholder')}
              onChange={(e) => setInspectionNotes(e.target.value)}
              data-testid="cert-decide-notes"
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
              disabled={
                busy ||
                (decision === 'approve' && (!approvePreview?.ok || (requiresOverContractOverride && !allowOverContract)))
              }
              data-testid="cert-decide-submit"
            >
              {decision === 'reject' ? t('actions.confirmReject') : t('actions.confirmApprove')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Panel: ProjectSubcontractsPanel
// ---------------------------------------------------------------------------

export function ProjectSubcontractsPanel({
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
}: ProjectSubcontractsPanelProps) {
  const t = useTranslations('projects.subcontracts');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();

  const statusFilterId = useId();
  const budgetLineFilterId = useId();

  const [statusFilter, setStatusFilter] = useState<'all' | ProjectSubcontractStatusContract>('all');
  const [budgetLineFilter, setBudgetLineFilter] = useState('');
  const [extraItems, setExtraItems] = useState<ProjectSubcontractItem[]>([]);
  const [extraNextCursor, setExtraNextCursor] = useState<ProjectSubcontractListCursor | null | undefined>(
    undefined,
  );
  const [loadMoreBusy, setLoadMoreBusy] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [selectedSubcontractId, setSelectedSubcontractId] = useState<string>(
    () => initialDetailData?.subcontract.id ?? initialListData?.items[0]?.id ?? '',
  );
  const [recentSavedPackage, setRecentSavedPackage] = useState<ProjectSubcontractItem | null>(null);

  const [packageDialogOpen, setPackageDialogOpen] = useState(false);
  const [packageDialogMode, setPackageDialogMode] = useState<'create' | 'edit'>('create');
  const [editingPackageId, setEditingPackageId] = useState<string | null>(null);
  const [deletePackageTarget, setDeletePackageTarget] = useState<ProjectSubcontractItem | null>(null);
  const [deletePackageError, setDeletePackageError] = useState<string | null>(null);

  const [certDialogOpen, setCertDialogOpen] = useState(false);
  const [certDialogMode, setCertDialogMode] = useState<'create' | 'edit'>('create');
  const [editingCertId, setEditingCertId] = useState<string | null>(null);
  const [decidingCertId, setDecidingCertId] = useState<string | null>(null);
  const [deleteCertTarget, setDeleteCertTarget] = useState<ProjectSubcontractCertItem | null>(null);
  const [deleteCertError, setDeleteCertError] = useState<string | null>(null);

  const listFenceRef = useRef(createRequestFence());
  const scopeKeyRef = useRef(`${slug}:${projectId}`);
  const filterKeyRef = useRef(`${statusFilter}|${budgetLineFilter}`);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const fence = listFenceRef.current;
    return () => {
      mountedRef.current = false;
      fence.invalidate();
    };
  }, []);

  // Reset all project-scoped state & invalidate in-flight pagination on project or org switch
  useEffect(() => {
    const nextScope = `${slug}:${projectId}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    listFenceRef.current.invalidate();
    setStatusFilter('all');
    setBudgetLineFilter('');
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
    setRecentSavedPackage(null);
    setSelectedSubcontractId(
      initialDetailData?.subcontract.projectId === projectId
        ? initialDetailData.subcontract.id
        : initialListData?.projectId === projectId
          ? (initialListData.items[0]?.id ?? '')
          : '',
    );
    setPackageDialogOpen(false);
    setEditingPackageId(null);
    setDeletePackageTarget(null);
    setDeletePackageError(null);
    setCertDialogOpen(false);
    setEditingCertId(null);
    setDecidingCertId(null);
    setDeleteCertTarget(null);
    setDeleteCertError(null);
  }, [slug, projectId, initialDetailData, initialListData]);

  // Reset keyset pagination & invalidate in-flight Load More when filters change
  useEffect(() => {
    const nextFilterKey = `${statusFilter}|${budgetLineFilter}`;
    if (filterKeyRef.current === nextFilterKey) return;
    filterKeyRef.current = nextFilterKey;
    listFenceRef.current.invalidate();
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
    setRecentSavedPackage(null);
    setSelectedSubcontractId('');
  }, [statusFilter, budgetLineFilter]);

  const resolvedCurrency = resolveSubcontractProjectCurrency(projectCurrency);
  const hasActiveFilters = statusFilter !== 'all' || budgetLineFilter !== '';

  const listInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(budgetLineFilter ? { budgetLineId: budgetLineFilter } : {}),
      limit: PROJECT_SUBCONTRACT_DEFAULT_LIMIT,
    }),
    [projectId, statusFilter, budgetLineFilter],
  );

  const listQuery = useQuery({
    ...orpc.projects.subcontracts.list.queryOptions({ input: listInput }),
    enabled: canManage && Boolean(projectId),
    ...(initialListData && initialListData.projectId === projectId && !hasActiveFilters
      ? { initialData: initialListData }
      : {}),
    retry: false,
  });

  const summaryQuery = useQuery({
    ...orpc.projects.subcontracts.summary.queryOptions({ input: { projectId } }),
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

  // Reset keyset pagination chain whenever page 1 refreshes in the background so
  // new/updated packages cannot slip out across a stale page-1/page-2 cursor boundary.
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
    ...orpc.projects.subcontracts.get.queryOptions({
      input: { projectId, subcontractId: selectedSubcontractId },
    }),
    enabled: canManage && Boolean(projectId) && Boolean(selectedSubcontractId),
    ...(initialDetailData &&
    initialDetailData.subcontract.projectId === projectId &&
    initialDetailData.subcontract.id === selectedSubcontractId
      ? { initialData: initialDetailData }
      : {}),
    retry: false,
  });

  const scopedDetail: ProjectSubcontractDetail | null = useMemo(() => {
    if (
      detailQuery.data &&
      detailQuery.data.subcontract.projectId === projectId &&
      detailQuery.data.subcontract.id === selectedSubcontractId
    ) {
      return detailQuery.data;
    }
    return null;
  }, [detailQuery.data, projectId, selectedSubcontractId]);

  // Keep selectedSubcontractId valid against current project items without dropping
  // a valid page-2 selection when reloadAll() clears extraItems before detailQuery refetches.
  useEffect(() => {
    if (!scopedListData) return;
    if (selectedSubcontractId === '') {
      if (combinedItems.length > 0) {
        setSelectedSubcontractId(combinedItems[0]!.id);
      }
      return;
    }
    const inList = combinedItems.some((item) => item.id === selectedSubcontractId);
    const matchesRecent =
      recentSavedPackage?.projectId === projectId &&
      recentSavedPackage.id === selectedSubcontractId;
    if (inList || matchesRecent) return;

    // Preserve a selected package loaded via "Load more" while its detail query is valid or refetching.
    if (scopedDetail !== null || detailQuery.isLoading || detailQuery.isFetching) {
      return;
    }

    // Detail query failed (e.g. 404 after deletion) or has no backing record: fall back cleanly.
    setSelectedSubcontractId(combinedItems[0]?.id ?? '');
  }, [
    scopedListData,
    combinedItems,
    selectedSubcontractId,
    recentSavedPackage,
    projectId,
    scopedDetail,
    detailQuery.isLoading,
    detailQuery.isFetching,
  ]);

  const activePackage: ProjectSubcontractItem | null = useMemo(() => {
    if (scopedDetail) return scopedDetail.subcontract;
    const fromList = combinedItems.find((item) => item.id === selectedSubcontractId);
    if (fromList) return fromList;
    if (
      recentSavedPackage &&
      recentSavedPackage.projectId === projectId &&
      recentSavedPackage.id === selectedSubcontractId
    ) {
      return recentSavedPackage;
    }
    return null;
  }, [scopedDetail, combinedItems, selectedSubcontractId, recentSavedPackage, projectId]);

  const editingPackage: ProjectSubcontractItem | null = useMemo(() => {
    if (!editingPackageId) return null;
    if (scopedDetail && scopedDetail.subcontract.id === editingPackageId) {
      return scopedDetail.subcontract;
    }
    const fromList = combinedItems.find((item) => item.id === editingPackageId);
    if (fromList) return fromList;
    if (
      recentSavedPackage &&
      recentSavedPackage.projectId === projectId &&
      recentSavedPackage.id === editingPackageId
    ) {
      return recentSavedPackage;
    }
    return null;
  }, [editingPackageId, scopedDetail, combinedItems, recentSavedPackage, projectId]);

  const activeCerts: readonly ProjectSubcontractCertItem[] = scopedDetail?.certs ?? [];
  const editingCert = useMemo(
    () => (editingCertId ? (activeCerts.find((c) => c.id === editingCertId) ?? null) : null),
    [activeCerts, editingCertId],
  );
  const decidingCert = useMemo(
    () => (decidingCertId ? (activeCerts.find((c) => c.id === decidingCertId) ?? null) : null),
    [activeCerts, decidingCertId],
  );

  const summary: ProjectSubcontractSummary = useMemo(() => {
    const fallbackCurrency: ProjectSubcontractCurrencyContract = resolvedCurrency ?? 'VND';
    const fromSummaryQuery =
      summaryQuery.data?.summary.projectId === projectId ? summaryQuery.data.summary : null;
    const fromListQuery = scopedListData?.summary ?? null;
    if (fromListQuery && fromSummaryQuery) {
      return listQuery.dataUpdatedAt >= summaryQuery.dataUpdatedAt
        ? fromListQuery
        : fromSummaryQuery;
    }
    return (
      fromSummaryQuery ??
      fromListQuery ?? {
        projectId,
        subcontractCount: 0,
        activeCount: 0,
        completedCount: 0,
        totalContracted: '0.00',
        totalCertified: '0.00',
        totalRetentionHeld: '0.00',
        totalNetPayable: '0.00',
        totalRemaining: '0.00',
        pendingCertCount: 0,
        currency: fallbackCurrency,
      }
    );
  }, [
    summaryQuery.data,
    summaryQuery.dataUpdatedAt,
    scopedListData?.summary,
    listQuery.dataUpdatedAt,
    projectId,
    resolvedCurrency,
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
  const canMutate = canMutateSubcontracts(canManage, projectStatus);
  const canCreatePackage = canMutate && resolvedCurrency !== null;

  const reloadAll = useCallback(() => {
    listFenceRef.current.invalidate();
    setExtraItems([]);
    setExtraNextCursor(undefined);
    setLoadMoreBusy(false);
    setLoadMoreError(null);
    void queryClient.invalidateQueries({ queryKey: orpc.projects.subcontracts.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.subcontracts.get.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.subcontracts.summary.key() });
  }, [queryClient]);

  const handleLoadMore = async () => {
    if (!activeNextCursor || loadMoreBusy) return;
    const token = listFenceRef.current.next();
    setLoadMoreBusy(true);
    setLoadMoreError(null);
    try {
      const page = await listProjectSubcontracts(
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

  const deletePackageMutation = useMutation(
    orpc.projects.subcontracts.delete.mutationOptions({
      onSuccess: (res) => {
        setDeletePackageTarget(null);
        setDeletePackageError(null);
        setRecentSavedPackage((prev) => (prev?.id === res.subcontractId ? null : prev));
        if (selectedSubcontractId === res.subcontractId) {
          setSelectedSubcontractId('');
        }
        toast(t('toasts.packageDeleted'), 'success');
        queryClient.removeQueries({
          queryKey: orpc.projects.subcontracts.get.queryOptions({
            input: { projectId, subcontractId: res.subcontractId },
          }).queryKey,
        });
        reloadAll();
      },
      onError: (err) => {
        const code = extractSubcontractErrorCode(err);
        if (code === 'PROJECT_SUBCONTRACT_HAS_APPROVED_CERTS') {
          setDeletePackageError(t('errors.hasApprovedCerts'));
          return;
        }
        setDeletePackageError(errorMessage(err));
      },
    }),
  );

  const deleteCertMutation = useMutation(
    orpc.projects.subcontracts.deleteCert.mutationOptions({
      onSuccess: () => {
        setDeleteCertTarget(null);
        setDeleteCertError(null);
        toast(t('toasts.certDeleted'), 'success');
        reloadAll();
      },
      onError: (err) => {
        setDeleteCertError(errorMessage(err));
      },
    }),
  );

  const renderedAdvisorSlot = useMemo(() => {
    if (!advisorSlot) return null;
    if (typeof advisorSlot === 'function') {
      return advisorSlot({
        projectId,
        selectedSubcontract: scopedDetail,
        summary,
        onReload: reloadAll,
      });
    }
    return advisorSlot;
  }, [advisorSlot, projectId, scopedDetail, summary, reloadAll]);

  // Strict RBAC defense in depth: never render financial data or issue queries for non-managers.
  if (!canManage) {
    return (
      <div className="space-y-4" data-testid="project-subcontracts-restricted">
        <Alert>
          <AlertDescription>{t('restrictedNotice')}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const remainingNegative = isSubcontractRemainingNegative(summary.totalRemaining);

  return (
    <div className="space-y-5" data-testid="project-subcontracts-panel">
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
              data-testid="subcontracts-open-site-logs-btn"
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
              data-testid="subcontracts-open-expenses-btn"
            >
              <ProjectIcon name="trendingUp" />
              <span>{t('actions.openExpenses')}</span>
            </Button>
          )}
          {canCreatePackage && (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              onClick={() => {
                setPackageDialogMode('create');
                setEditingPackageId(null);
                setPackageDialogOpen(true);
              }}
              data-testid="subcontracts-create-btn"
            >
              <ProjectIcon name="plus" />
              <span>{t('actions.newPackage')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Archived read-only banner */}
      {isArchived && (
        <Alert data-testid="subcontracts-archived-banner">
          <AlertDescription>{t('archivedBanner')}</AlertDescription>
        </Alert>
      )}

      {/* Unsupported currency notice (e.g. EUR projects) */}
      {resolvedCurrency === null && projectCurrency && (
        <Alert data-testid="subcontracts-unsupported-currency-banner">
          <AlertDescription>
            {t('unsupportedCurrencyBanner', { currency: projectCurrency })}
          </AlertDescription>
        </Alert>
      )}

      {/* 6-Card Financial KPI Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6"
        data-testid="subcontracts-kpi-strip"
      >
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.totalContracted')}</p>
            <p
              className="text-lg font-semibold tabular-nums text-foreground"
              data-testid="subcontracts-kpi-contracted"
            >
              {formatSubcontractAmount(summary.totalContracted, summary.currency, f.money)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.totalCertified')}</p>
            <p
              className="text-lg font-semibold tabular-nums text-foreground"
              data-testid="subcontracts-kpi-certified"
            >
              {formatSubcontractAmount(summary.totalCertified, summary.currency, f.money)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.retentionHeld')}</p>
            <p
              className="text-lg font-semibold tabular-nums text-foreground"
              data-testid="subcontracts-kpi-retention"
            >
              {formatSubcontractAmount(summary.totalRetentionHeld, summary.currency, f.money)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.netPayable')}</p>
            <p
              className="text-lg font-semibold tabular-nums text-primary"
              data-testid="subcontracts-kpi-net-payable"
            >
              {formatSubcontractAmount(summary.totalNetPayable, summary.currency, f.money)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.remainingBalance')}</p>
            <p
              className={cn(
                'text-lg font-semibold tabular-nums',
                remainingNegative ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="subcontracts-kpi-remaining"
            >
              {formatSubcontractAmount(summary.totalRemaining, summary.currency, f.money)}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.pendingCerts')}</p>
            <p
              className="text-lg font-semibold tabular-nums text-foreground"
              data-testid="subcontracts-kpi-pending-certs"
            >
              {summary.pendingCertCount}
            </p>
          </CardContent>
        </Card>
      </section>

      {/* Wave 40B Slice 3 Advisor Slot (directly below KPI strip) */}
      {renderedAdvisorSlot && (
        <div data-testid="subcontracts-advisor-slot">{renderedAdvisorSlot}</div>
      )}

      {/* Filters */}
      <Card>
        <CardContent className="flex flex-wrap items-end gap-3 p-3.5">
          <div className="min-w-0 w-full space-y-1 sm:w-auto sm:min-w-44 sm:flex-1">
            <Label htmlFor={statusFilterId}>{t('filters.statusLabel')}</Label>
            <NativeSelect
              id={statusFilterId}
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as 'all' | ProjectSubcontractStatusContract)
              }
              className="w-full [&>select]:min-h-11"
              data-testid="subcontracts-filter-status"
            >
              {STATUS_FILTERS.map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {s === 'all' ? t('filters.allStatuses') : t(`status.${s}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="min-w-0 w-full space-y-1 sm:w-auto sm:min-w-52 sm:flex-1">
            <Label htmlFor={budgetLineFilterId}>{t('filters.budgetLineLabel')}</Label>
            <NativeSelect
              id={budgetLineFilterId}
              value={budgetLineFilter}
              onChange={(e) => setBudgetLineFilter(e.target.value)}
              className="w-full [&>select]:min-h-11"
              data-testid="subcontracts-filter-budget-line"
            >
              <NativeSelectOption value="">{t('filters.allBudgetLines')}</NativeSelectOption>
              {budgetLines.map((line) => (
                <NativeSelectOption key={line.id} value={line.id}>
                  {`${line.code} - ${line.name}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {hasActiveFilters && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={() => {
                setStatusFilter('all');
                setBudgetLineFilter('');
              }}
              data-testid="subcontracts-clear-filters-btn"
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
        <div className="grid gap-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
          {/* Left Column: Work Packages List */}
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
                <ul className="space-y-2" data-testid="subcontracts-list">
                  {combinedItems.map((pkg) => {
                    const isSelected = pkg.id === selectedSubcontractId;
                    const barPct = subcontractProgressBarPct(pkg.certifiedPercent);
                    const over = isSubcontractRemainingNegative(pkg.remainingBalance);
                    return (
                      <li key={pkg.id}>
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedSubcontractId(pkg.id)}
                          data-testid={`subcontract-row-${pkg.id}`}
                          className={cn(
                            'flex min-h-11 w-full flex-col gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            isSelected
                              ? 'border-primary bg-primary/5'
                              : 'border-border bg-card hover:bg-accent/50',
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="font-mono text-xs font-semibold text-foreground">
                              {pkg.code}
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {pkg.pendingCertCount > 0 && (
                                <Badge variant="warning" className="tabular-nums">
                                  {t('list.pendingCertsPill', {
                                    count: String(pkg.pendingCertCount),
                                  })}
                                </Badge>
                              )}
                              <Badge variant={subcontractStatusBadgeVariant(pkg.status)}>
                                {t(`status.${pkg.status}`)}
                              </Badge>
                            </div>
                          </div>

                          <div className="min-w-0 space-y-0.5">
                            <p className="truncate text-sm font-medium text-foreground">
                              {pkg.title}
                            </p>
                            <p className="truncate text-xs text-muted-foreground">
                              {pkg.vendorName}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="truncate text-muted-foreground">
                              {pkg.budgetLineCode
                                ? `${pkg.budgetLineCode} - ${pkg.budgetLineName ?? ''}`
                                : t('list.noBoqLinked')}
                            </span>
                            <span className="font-semibold tabular-nums text-foreground">
                              {formatSubcontractAmount(pkg.contractAmount, pkg.currency, f.money)}
                            </span>
                          </div>

                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-xs text-muted-foreground">
                              <span className="tabular-nums">
                                {t('list.certifiedRatio', { pct: pkg.certifiedPercent })}
                              </span>
                              <span className={cn('tabular-nums', over && 'font-medium text-destructive')}>
                                {formatSubcontractAmount(
                                  pkg.cumulativeCertified,
                                  pkg.currency,
                                  f.money,
                                )}
                              </span>
                            </div>
                            <div
                              role="progressbar"
                              aria-label={t('list.certifiedRatio', { pct: pkg.certifiedPercent })}
                              aria-valuenow={Math.round(Number(barPct))}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                            >
                              <div
                                className={cn(
                                  'h-full rounded-full transition-all',
                                  over ? 'bg-destructive' : 'bg-primary',
                                )}
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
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
                  data-testid="subcontracts-load-more-btn"
                >
                  {t('actions.loadMore')}
                </Button>
              )}
            </CardContent>
          </Card>

          {/* Right Column: Package Detail & Certificates Ledger */}
          <div className="min-w-0 space-y-4" data-testid="subcontracts-detail-panel">
            {!activePackage ? (
              <Card>
                <CardContent className="p-6">
                  <Empty
                    title={t('detail.selectPromptTitle')}
                    hint={t('detail.selectPromptDescription')}
                  />
                </CardContent>
              </Card>
            ) : (
              <>
                <Card>
                  <CardContent className="space-y-4 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-semibold text-muted-foreground">
                            {activePackage.code}
                          </span>
                          <Badge variant={subcontractStatusBadgeVariant(activePackage.status)}>
                            {t(`status.${activePackage.status}`)}
                          </Badge>
                          {activePackage.budgetLineCode && (
                            <Badge variant="secondary" data-testid="subcontract-detail-boq-badge">
                              {`${activePackage.budgetLineCode} - ${activePackage.budgetLineName ?? ''}`}
                            </Badge>
                          )}
                        </div>
                        <h3
                          className="text-base font-semibold text-foreground"
                          data-testid="subcontract-detail-title"
                        >
                          {activePackage.title}
                        </h3>
                      </div>

                      {canMutate && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            onClick={() => {
                              setPackageDialogMode('edit');
                              setEditingPackageId(activePackage.id);
                              setPackageDialogOpen(true);
                            }}
                            data-testid="subcontract-edit-btn"
                          >
                            <ProjectIcon name="edit" />
                            <span>{t('actions.editPackage')}</span>
                          </Button>
                          {canDeleteSubcontractPackage(activePackage, canMutate) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 text-destructive hover:text-destructive"
                              onClick={() => {
                                setDeletePackageError(null);
                                setDeletePackageTarget(activePackage);
                              }}
                              data-testid="subcontract-delete-btn"
                            >
                              <ProjectIcon name="trash" />
                              <span>{t('actions.deletePackage')}</span>
                            </Button>
                          )}
                        </div>
                      )}
                    </div>

                    {canMutate && activePackage.approvedCertCount > 0 && (
                      <p className="text-xs text-muted-foreground">
                        {t('detail.deleteBlockedApprovedHint')}
                      </p>
                    )}

                    <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
                      <div>
                        <dt className="text-muted-foreground">{t('detail.vendorLabel')}</dt>
                        <dd className="font-medium text-foreground">{activePackage.vendorName}</dd>
                      </div>
                      {activePackage.vendorContact && (
                        <div>
                          <dt className="text-muted-foreground">{t('detail.contactLabel')}</dt>
                          <dd className="font-medium text-foreground">
                            {activePackage.vendorContact}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-muted-foreground">{t('detail.retentionLabel')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {`${activePackage.retentionPercent}%`}
                        </dd>
                      </div>
                      {(activePackage.startDate || activePackage.dueDate) && (
                        <div>
                          <dt className="text-muted-foreground">{t('detail.datesLabel')}</dt>
                          <dd className="font-medium tabular-nums text-foreground">
                            {[
                              activePackage.startDate ? f.date(activePackage.startDate) : '',
                              activePackage.dueDate ? f.date(activePackage.dueDate) : '',
                            ]
                              .filter(Boolean)
                              .join(' - ')}
                          </dd>
                        </div>
                      )}
                    </dl>

                    {activePackage.scopeSummary && (
                      <div className="space-y-1 rounded-md border border-border bg-muted/20 p-3">
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('detail.scopeLabel')}
                        </p>
                        <p className="whitespace-pre-wrap text-sm text-foreground">
                          {activePackage.scopeSummary}
                        </p>
                      </div>
                    )}

                    {/* Package Financial Strip */}
                    <div className="grid grid-cols-2 gap-2.5 rounded-lg border border-border bg-muted/20 p-3 sm:grid-cols-5">
                      <div>
                        <p className="text-xs text-muted-foreground">{t('detail.contractAmount')}</p>
                        <p className="text-sm font-semibold tabular-nums text-foreground">
                          {formatSubcontractAmount(
                            activePackage.contractAmount,
                            activePackage.currency,
                            f.money,
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">
                          {t('detail.cumulativeCertified')}
                        </p>
                        <p className="text-sm font-semibold tabular-nums text-foreground">
                          {formatSubcontractAmount(
                            activePackage.cumulativeCertified,
                            activePackage.currency,
                            f.money,
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">{t('detail.retentionHeld')}</p>
                        <p className="text-sm font-semibold tabular-nums text-foreground">
                          {formatSubcontractAmount(
                            activePackage.cumulativeRetentionHeld,
                            activePackage.currency,
                            f.money,
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">{t('detail.netPayable')}</p>
                        <p className="text-sm font-semibold tabular-nums text-primary">
                          {formatSubcontractAmount(
                            activePackage.cumulativeNetPayable,
                            activePackage.currency,
                            f.money,
                          )}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">
                          {t('detail.remainingBalance')}
                        </p>
                        <p
                          className={cn(
                            'text-sm font-semibold tabular-nums',
                            isSubcontractRemainingNegative(activePackage.remainingBalance)
                              ? 'text-destructive'
                              : 'text-foreground',
                          )}
                        >
                          {formatSubcontractAmount(
                            activePackage.remainingBalance,
                            activePackage.currency,
                            f.money,
                          )}
                        </p>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* Progress Acceptance Certificates Ledger */}
                <Card>
                  <CardContent className="space-y-4 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-foreground">
                          {t('detail.certsSectionTitle')}
                        </h3>
                        <Badge variant="secondary" className="tabular-nums">
                          {activeCerts.length}
                        </Badge>
                      </div>

                      {canMutate && (
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11"
                          disabled={!canCreateCertForSubcontract(activePackage, canMutate)}
                          onClick={() => {
                            setCertDialogMode('create');
                            setEditingCertId(null);
                            setCertDialogOpen(true);
                          }}
                          data-testid="subcontract-add-cert-btn"
                        >
                          <ProjectIcon name="plus" />
                          <span>{t('actions.addCert')}</span>
                        </Button>
                      )}
                    </div>

                    {canMutate && !canCreateCertForSubcontract(activePackage, canMutate) && (
                      <Alert>
                        <AlertDescription className="text-xs">
                          {t('detail.certRequiresActiveHint')}
                        </AlertDescription>
                      </Alert>
                    )}

                    {detailQuery.error ? (
                      <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
                    ) : detailQuery.isLoading && !scopedDetail ? (
                      <ListSkeleton rows={3} />
                    ) : activeCerts.length === 0 ? (
                      <Empty
                        title={t('detail.certsEmptyTitle')}
                        hint={t('detail.certsEmptyDescription')}
                      />
                    ) : (
                      <ul className="space-y-3" data-testid="subcontract-certs-ledger">
                        {activeCerts.map((cert) => {
                          const canEdit = canEditSubcontractCert(cert, canMutate);
                          const canApprove = canApproveSubcontractCert(cert, activePackage, canMutate);
                          const canReject = canRejectSubcontractCert(cert, canMutate);
                          const canDelete = canDeleteSubcontractCert(cert, canMutate);
                          const periodText = [
                            cert.periodFrom ? f.date(cert.periodFrom) : '',
                            cert.periodTo ? f.date(cert.periodTo) : '',
                          ]
                            .filter(Boolean)
                            .join(' - ');

                          return (
                            <li
                              key={cert.id}
                              data-testid={`subcontract-cert-card-${cert.id}`}
                              className="space-y-3 rounded-lg border border-border bg-card p-3.5"
                            >
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <h4 className="text-sm font-semibold text-foreground">
                                      {t('detail.certTitle', { certNo: String(cert.certNo) })}
                                    </h4>
                                    <Badge
                                      variant={subcontractCertStatusBadgeVariant(cert.status)}
                                      data-testid={`cert-status-badge-${cert.id}`}
                                    >
                                      {t(`certStatus.${cert.status}`)}
                                    </Badge>
                                    {cert.status === 'approved' && (
                                      <Badge
                                        variant="outline"
                                        data-testid={`cert-locked-badge-${cert.id}`}
                                      >
                                        {t('detail.lockedBadge')}
                                      </Badge>
                                    )}
                                    {cert.expenseId && (
                                      <Badge
                                        variant="success"
                                        data-testid={`cert-expense-badge-${cert.id}`}
                                      >
                                        {t('detail.expenseLinkedBadge')}
                                      </Badge>
                                    )}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                    {periodText && (
                                      <span className="tabular-nums">
                                        {`${t('detail.periodLabel')}: ${periodText}`}
                                      </span>
                                    )}
                                    {cert.siteLogId && cert.siteLogTitle ? (
                                      <Badge
                                        variant="secondary"
                                        className="gap-1 font-normal"
                                        data-testid={`cert-site-log-pill-${cert.id}`}
                                      >
                                        <ProjectIcon name="calendar" className="size-3" />
                                        <span>
                                          {t('detail.siteLogEvidence', {
                                            date: cert.siteLogDate ? f.date(cert.siteLogDate) : '',
                                            title: cert.siteLogTitle,
                                          })}
                                        </span>
                                        {cert.siteLogPhotoCount > 0 && (
                                          <span className="tabular-nums">
                                            {`(${t('detail.siteLogPhotos', { count: String(cert.siteLogPhotoCount) })})`}
                                          </span>
                                        )}
                                      </Badge>
                                    ) : (
                                      <span>{t('detail.noSiteLog')}</span>
                                    )}
                                  </div>
                                </div>

                                {(canEdit || canApprove || canReject || canDelete) && (
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {canEdit && (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-11"
                                        onClick={() => {
                                          setCertDialogMode('edit');
                                          setEditingCertId(cert.id);
                                          setCertDialogOpen(true);
                                        }}
                                        data-testid={`cert-edit-btn-${cert.id}`}
                                      >
                                        <ProjectIcon name="edit" />
                                        <span>{t('actions.editCert')}</span>
                                      </Button>
                                    )}
                                    {(canApprove || canReject) && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        className="min-h-11"
                                        onClick={() => setDecidingCertId(cert.id)}
                                        data-testid={`cert-decide-btn-${cert.id}`}
                                      >
                                        <ProjectIcon name="check" />
                                        <span>{t('actions.decideCert')}</span>
                                      </Button>
                                    )}
                                    {canDelete && (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-11 text-destructive hover:text-destructive"
                                        onClick={() => {
                                          setDeleteCertError(null);
                                          setDeleteCertTarget(cert);
                                        }}
                                        data-testid={`cert-delete-btn-${cert.id}`}
                                      >
                                        <ProjectIcon name="trash" />
                                        <span>{t('actions.deleteCert')}</span>
                                      </Button>
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Financial Breakdown Grid */}
                              <dl className="grid grid-cols-2 gap-2.5 rounded-md border border-border bg-muted/20 p-2.5 text-xs sm:grid-cols-4">
                                <div>
                                  <dt className="text-muted-foreground">{t('detail.claimedLabel')}</dt>
                                  <dd className="font-semibold tabular-nums text-foreground">
                                    {formatSubcontractAmount(cert.claimedAmount, cert.currency, f.money)}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">
                                    {t('detail.certifiedLabel')}
                                  </dt>
                                  <dd className="font-semibold tabular-nums text-foreground">
                                    {formatSubcontractAmount(
                                      cert.certifiedAmount,
                                      cert.currency,
                                      f.money,
                                    )}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">
                                    {t('detail.retentionShort')}
                                  </dt>
                                  <dd className="font-semibold tabular-nums text-foreground">
                                    {formatSubcontractAmount(
                                      cert.retentionHeld,
                                      cert.currency,
                                      f.money,
                                    )}
                                  </dd>
                                </div>
                                <div>
                                  <dt className="text-muted-foreground">
                                    {t('detail.netPayableShort')}
                                  </dt>
                                  <dd className="font-semibold tabular-nums text-primary">
                                    {formatSubcontractAmount(cert.netPayable, cert.currency, f.money)}
                                  </dd>
                                </div>
                              </dl>

                              {(cert.workSummary || cert.inspectionNotes) && (
                                <div className="grid gap-2 text-xs sm:grid-cols-2">
                                  {cert.workSummary && (
                                    <div>
                                      <p className="font-medium text-muted-foreground">
                                        {t('detail.workSummaryLabel')}
                                      </p>
                                      <p className="whitespace-pre-wrap text-foreground">
                                        {cert.workSummary}
                                      </p>
                                    </div>
                                  )}
                                  {cert.inspectionNotes && (
                                    <div>
                                      <p className="font-medium text-muted-foreground">
                                        {t('detail.inspectionNotesLabel')}
                                      </p>
                                      <p className="whitespace-pre-wrap text-foreground">
                                        {cert.inspectionNotes}
                                      </p>
                                    </div>
                                  )}
                                </div>
                              )}

                              {cert.status === 'approved' && cert.approvedAt && (
                                <p className="text-xs text-muted-foreground">
                                  {cert.approvedByName
                                    ? t('detail.approvedMeta', {
                                        name: cert.approvedByName,
                                        date: formatVietnamIsoDate(cert.approvedAt, f.date),
                                      })
                                    : t('detail.approvedMetaNoName', {
                                        date: formatVietnamIsoDate(cert.approvedAt, f.date),
                                      })}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
      )}

      {/* Create / Edit Package Dialog */}
      {resolvedCurrency !== null && (
        <SubcontractPackageFormDialog
          mode={packageDialogMode}
          projectId={projectId}
          currency={resolvedCurrency}
          subcontract={packageDialogMode === 'edit' ? editingPackage : null}
          budgetLines={budgetLines}
          open={packageDialogOpen && (packageDialogMode === 'create' || editingPackage !== null)}
          onOpenChange={(next) => {
            setPackageDialogOpen(next);
            if (!next) setEditingPackageId(null);
          }}
          onSaved={(savedPkg) => {
            setRecentSavedPackage(savedPkg);
            setSelectedSubcontractId(savedPkg.id);
            reloadAll();
          }}
          onReloadLatest={reloadAll}
        />
      )}

      {/* Delete Package Dialog */}
      <Dialog
        open={deletePackageTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            setDeletePackageTarget(null);
            setDeletePackageError(null);
          }
        }}
      >
        <DialogContent
          variant="destructive"
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="subcontract-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deletePackageDialog.title', { code: deletePackageTarget?.code ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('deletePackageDialog.description', { title: deletePackageTarget?.title ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {deletePackageError && <ErrorText>{deletePackageError}</ErrorText>}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={deletePackageMutation.isPending}
              onClick={() => setDeletePackageTarget(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={deletePackageMutation.isPending}
              disabled={deletePackageMutation.isPending || !deletePackageTarget}
              onClick={() => {
                if (!deletePackageTarget) return;
                deletePackageMutation.mutate({
                  projectId,
                  subcontractId: deletePackageTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="subcontract-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create / Edit Certificate Dialog */}
      {activePackage && (
        <SubcontractCertFormDialog
          mode={certDialogMode}
          projectId={projectId}
          subcontract={activePackage}
          cert={certDialogMode === 'edit' ? editingCert : null}
          siteLogs={siteLogs}
          hasInitialSiteLogs={initialSiteLogs !== undefined}
          open={certDialogOpen && (certDialogMode === 'create' || editingCert !== null)}
          onOpenChange={(next) => {
            setCertDialogOpen(next);
            if (!next) setEditingCertId(null);
          }}
          onSaved={reloadAll}
          onReloadLatest={reloadAll}
        />
      )}

      {/* Human-Approved Decide Certificate Dialog */}
      {activePackage && (
        <SubcontractCertDecideDialog
          projectId={projectId}
          subcontract={activePackage}
          cert={decidingCert}
          canApprove={
            decidingCert !== null && canApproveSubcontractCert(decidingCert, activePackage, canMutate)
          }
          open={decidingCert !== null}
          onOpenChange={(next) => {
            if (!next) setDecidingCertId(null);
          }}
          onDecided={(expenseCreated) => {
            reloadAll();
            if (expenseCreated) {
              void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
            }
          }}
          onReloadLatest={reloadAll}
        />
      )}

      {/* Delete Certificate Dialog */}
      <Dialog
        open={deleteCertTarget !== null}
        onOpenChange={(next) => {
          if (!next) {
            setDeleteCertTarget(null);
            setDeleteCertError(null);
          }
        }}
      >
        <DialogContent
          variant="destructive"
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="subcontract-cert-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deleteCertDialog.title', { certNo: String(deleteCertTarget?.certNo ?? '') })}
            </DialogTitle>
            <DialogDescription>{t('deleteCertDialog.description')}</DialogDescription>
          </DialogHeader>
          {deleteCertError && <ErrorText>{deleteCertError}</ErrorText>}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={deleteCertMutation.isPending}
              onClick={() => setDeleteCertTarget(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={deleteCertMutation.isPending}
              disabled={deleteCertMutation.isPending || !deleteCertTarget || !activePackage}
              onClick={() => {
                if (!deleteCertTarget || !activePackage) return;
                deleteCertMutation.mutate({
                  projectId,
                  subcontractId: activePackage.id,
                  certId: deleteCertTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="cert-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
