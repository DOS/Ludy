// SPDX-License-Identifier: AGPL-3.0-only
// Milestone progress strip and management dialog for Projects Software Core Slice 1 (#6339, ADR-0064)
// and Wave 28A Slice 1 optional milestone billing & standalone cash-loop updates (#9732, Refs #9731).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_CURRENCIES,
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_MILESTONE_DESCRIPTION_MAX,
  PROJECT_MILESTONE_INVOICE_REF_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_MILESTONE_STANDALONE_BILLING_STATUSES,
  PROJECT_MILESTONE_STATUSES,
  type ProjectBudgetCurrency,
  type ProjectMilestone,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneStandaloneBillingStatus,
  type ProjectMilestoneStatus,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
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
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../lib/project-optimistic.ts';
import { MILESTONE_BILLING_STATUS_VARIANT, MILESTONE_STATUS_VARIANT } from '../lib/projects.ts';
import { formatDecimalMoney } from '../lib/projects-time.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import type { ProjectAcceptanceCompletedTask } from './project-acceptance-sign-handoff.tsx';
import { MilestoneGoalAlignment } from './project-goals-panel.tsx';
import { MilestoneBillingDrawer } from './projects/milestone-billing-drawer.tsx';
import { ErrorText } from './ui.tsx';

const MILESTONE_MONEY_PATTERN = /^\d{1,14}(\.\d{1,4})?$/;
const ZERO = new Decimal(0);

export function isValidMilestoneBillableInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!MILESTONE_MONEY_PATTERN.test(trimmed)) return false;
  return /[1-9]/.test(trimmed);
}

export function isValidMilestoneNonNegMoneyInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  return MILESTONE_MONEY_PATTERN.test(trimmed);
}

export function validateMilestoneBillingForm(input: {
  billingStatus: ProjectMilestoneStandaloneBillingStatus;
  billedAmount: string;
  collectedAmount: string;
  billableAmount: string | null | undefined;
}): boolean {
  if (!isValidMilestoneNonNegMoneyInput(input.billedAmount)) return false;
  if (!isValidMilestoneNonNegMoneyInput(input.collectedAmount)) return false;

  const billedRaw = input.billedAmount.trim();
  const collectedRaw = input.collectedAmount.trim();
  const fallbackBillable = input.billableAmount && input.billableAmount.trim() !== '' ? input.billableAmount.trim() : null;

  if (
    input.billingStatus === 'invoiced' ||
    input.billingStatus === 'partially_collected' ||
    input.billingStatus === 'collected'
  ) {
    const effectiveBilledRaw = billedRaw !== '' ? billedRaw : fallbackBillable;
    if (!effectiveBilledRaw) return false;
    const billedDec = money(effectiveBilledRaw);
    if (billedDec.lessThanOrEqualTo(ZERO)) return false;

    if (input.billingStatus === 'invoiced') {
      if (collectedRaw !== '' && money(collectedRaw).greaterThan(ZERO)) return false;
      return true;
    }
    if (input.billingStatus === 'partially_collected') {
      if (collectedRaw === '') return false;
      const collectedDec = money(collectedRaw);
      return collectedDec.greaterThan(ZERO) && collectedDec.lessThan(billedDec);
    }
    const effectiveCollectedRaw = collectedRaw !== '' ? collectedRaw : effectiveBilledRaw;
    const collectedDec = money(effectiveCollectedRaw);
    return collectedDec.equals(billedDec);
  }
  return true;
}

function coerceStandaloneBillingStatus(
  status: ProjectMilestoneBillingStatus | null | undefined,
): ProjectMilestoneStandaloneBillingStatus {
  if (
    status === 'none' ||
    status === 'ready_for_acceptance' ||
    status === 'accepted' ||
    status === 'invoiced' ||
    status === 'partially_collected' ||
    status === 'collected'
  ) {
    return status;
  }
  if (status === 'acceptance_sent') return 'accepted';
  if (status === 'invoice_proposed') return 'invoiced';
  return 'ready_for_acceptance';
}

function milestonePct(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

/** Slim strip shown on board/list only when at least 1 active milestone exists (zero clutter at default). */
export function ProjectMilestonesStrip({
  milestones,
  selectedMilestoneId,
  onSelectMilestoneId,
}: {
  milestones: readonly ProjectMilestone[];
  selectedMilestoneId: string;
  onSelectMilestoneId: (milestoneId: string) => void;
}) {
  const t = useTranslations('projects');
  const f = useFormat();

  if (milestones.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2"
      data-testid="project-milestones-strip"
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ProjectIcon name="target" className="size-3.5" />
        <span>{t('softwareMeta.milestonesLabel')}:</span>
      </span>
      {milestones.map((ms) => {
        const active = selectedMilestoneId === ms.id;
        return (
          <button
            key={ms.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelectMilestoneId(active ? '' : ms.id)}
            data-testid={`milestone-strip-chip-${ms.id}`}
            className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-2.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8 ${
              active
                ? 'border-primary bg-primary/10 font-medium text-primary'
                : 'border-border bg-muted/35 text-foreground hover:bg-muted/70'
            }`}
          >
            <span className="max-w-44 truncate">{ms.name}</span>
            {ms.retainerPeriodKey && (
              <Badge
                variant="outline"
                className="px-1.5 py-0 text-xs tabular-nums"
                data-testid={`milestone-strip-retainer-period-${ms.id}`}
              >
                <span className="sr-only">
                  {t('softwareMeta.milestoneRetainerPeriodBadge', { periodKey: ms.retainerPeriodKey })}
                </span>
                <span aria-hidden="true">{ms.retainerPeriodKey}</span>
              </Badge>
            )}
            <span className="tabular-nums text-muted-foreground">
              {t('softwareMeta.milestoneProgress', {
                done: String(ms.doneTaskCount),
                total: String(ms.taskCount),
              })}
            </span>
            {ms.targetOn && <span className="tabular-nums text-muted-foreground">{f.date(ms.targetOn)}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Lazy-mounted standalone billing/collection dialog for managers (#9293, #9732). */
export function MilestoneBillingUpdateDialog({
  projectId,
  slug,
  milestone,
  onClose,
  onSaved,
}: {
  projectId: string;
  slug?: string | undefined;
  milestone: ProjectMilestone;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const statusId = useId();
  const invoiceRefId = useId();
  const billedId = useId();
  const collectedId = useId();
  const dueId = useId();
  const amountErrId = useId();

  const contextKey = `${slug ?? ''}:${projectId}:${milestone.id}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  const [billingStatus, setBillingStatus] = useState<ProjectMilestoneStandaloneBillingStatus>(() =>
    coerceStandaloneBillingStatus(milestone.billingStatus),
  );
  const [invoiceRef, setInvoiceRef] = useState(milestone.invoiceRef ?? '');
  const [billedAmount, setBilledAmount] = useState(milestone.billedAmount ?? milestone.billableAmount ?? '');
  const [collectedAmount, setCollectedAmount] = useState(milestone.collectedAmount ?? '');
  const [billingDueOn, setBillingDueOn] = useState(milestone.billingDueOn ?? '');
  const [amountError, setAmountError] = useState(false);

  const showMoneyInputs =
    billingStatus === 'invoiced' || billingStatus === 'partially_collected' || billingStatus === 'collected';

  const updateBilling = useMutation(
    orpc.projects.milestones.updateBilling.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originContext: contextRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, _vars, context) => {
        const isCurrentContext = () =>
          isSameOrgContext(context?.originOrg) &&
          context?.originContext === contextRef.current &&
          context?.originEpoch === getCacheEpoch(queryClient);
        if (!isCurrentContext()) return;
        await onSaved();
        if (!isCurrentContext()) return;
        onClose();
      },
    }),
  );

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (updateBilling.isPending || hasInvalidDate(e.currentTarget)) return;
    const valid = validateMilestoneBillingForm({
      billingStatus,
      billedAmount,
      collectedAmount,
      billableAmount: milestone.billableAmount,
    });
    setAmountError(!valid);
    if (!valid) return;

    const trimmedInvoice = invoiceRef.trim();
    const trimmedBilled = billedAmount.trim();
    const trimmedCollected = collectedAmount.trim();

    updateBilling.mutate({
      projectId,
      milestoneId: milestone.id,
      billingStatus,
      invoiceRef: showMoneyInputs ? (trimmedInvoice === '' ? null : trimmedInvoice) : null,
      ...(showMoneyInputs
        ? {
            ...(trimmedBilled !== '' ? { billedAmount: trimmedBilled } : {}),
            ...(trimmedCollected !== ''
              ? { collectedAmount: trimmedCollected }
              : billingStatus === 'invoiced'
                ? { collectedAmount: '0' }
                : {}),
          }
        : {}),
      billingDueOn: billingDueOn.trim() || null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-md"
        data-testid="milestone-billing-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('softwareMeta.milestoneBillingDialogTitle')}</DialogTitle>
          <DialogDescription>
            {t('softwareMeta.milestoneBillingDialogDesc', { name: milestone.name })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} noValidate className="space-y-3 py-1">
          {updateBilling.error && <ErrorText>{errorMessage(updateBilling.error)}</ErrorText>}

          <div className="space-y-1">
            <Label htmlFor={statusId}>{t('softwareMeta.milestoneBillingStatusLabel')}</Label>
            <NativeSelect
              id={statusId}
              value={billingStatus}
              onChange={(e) => {
                const next = e.target.value as ProjectMilestoneStandaloneBillingStatus;
                setBillingStatus(next);
                if (next === 'collected') {
                  setCollectedAmount(billedAmount.trim() || milestone.billableAmount || '');
                } else if (next === 'invoiced') {
                  setCollectedAmount('0');
                }
                setAmountError(false);
              }}
              className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
              data-testid="milestone-billing-status-select"
            >
              {PROJECT_MILESTONE_STANDALONE_BILLING_STATUSES.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {t(`softwareMeta.milestoneBillingStatuses.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor={dueId}>{t('softwareMeta.milestoneBillingDueOnLabel')}</Label>
            <DateInput
              id={dueId}
              value={billingDueOn}
              onChange={setBillingDueOn}
              aria-label={t('softwareMeta.milestoneBillingDueOnLabel')}
            />
          </div>

          {showMoneyInputs && (
            <>
              <div className="space-y-1">
                <Label htmlFor={invoiceRefId}>{t('softwareMeta.milestoneBillingInvoiceRefLabel')}</Label>
                <Input
                  id={invoiceRefId}
                  maxLength={PROJECT_MILESTONE_INVOICE_REF_MAX}
                  placeholder={t('softwareMeta.milestoneBillingInvoiceRefPlaceholder')}
                  value={invoiceRef}
                  onChange={(e) => setInvoiceRef(e.target.value)}
                  className="min-h-11 md:min-h-9"
                  data-testid="milestone-billing-invoice-ref-input"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={billedId}>
                    {t('softwareMeta.milestoneBillingBilledAmountLabel')} ({milestone.billingCurrency ?? 'VND'})
                  </Label>
                  <Input
                    id={billedId}
                    type="text"
                    inputMode="decimal"
                    value={billedAmount}
                    aria-invalid={amountError}
                    aria-describedby={amountError ? amountErrId : undefined}
                    onChange={(e) => {
                      setBilledAmount(e.target.value);
                      setAmountError(false);
                    }}
                    className="min-h-11 tabular-nums md:min-h-9"
                    data-testid="milestone-billing-billed-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={collectedId}>
                    {t('softwareMeta.milestoneBillingCollectedAmountLabel')} ({milestone.billingCurrency ?? 'VND'})
                  </Label>
                  <Input
                    id={collectedId}
                    type="text"
                    inputMode="decimal"
                    value={collectedAmount}
                    aria-invalid={amountError}
                    aria-describedby={amountError ? amountErrId : undefined}
                    onChange={(e) => {
                      setCollectedAmount(e.target.value);
                      setAmountError(false);
                    }}
                    className="min-h-11 tabular-nums md:min-h-9"
                    data-testid="milestone-billing-collected-input"
                  />
                </div>
              </div>
            </>
          )}

          {amountError && (
            <p id={amountErrId} className="text-xs text-destructive" data-testid="milestone-billing-amount-error">
              {t('softwareMeta.milestoneBillingAmountInvalidError')}
            </p>
          )}

          <DialogFooter className="gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={updateBilling.isPending}
              className="min-h-11 md:min-h-9"
            >
              {t('softwareMeta.milestoneCancelBtn')}
            </Button>
            <Button
              type="submit"
              loading={updateBilling.isPending}
              data-testid="milestone-billing-save-btn"
              className="min-h-11 md:min-h-9"
            >
              {t('softwareMeta.milestoneBillingSaveBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectMilestonesDialog({
  open,
  onOpenChange,
  projectId,
  projectName = '',
  projectStatus = 'active',
  projectVisibility = 'org',
  clientPartyId = null,
  completedTasks = [],
  slug,
  projectCurrency = 'VND',
  activeMilestones,
  canManage,
  canViewFinancials = canManage,
  goalsEnabled = false,
  selectedMilestoneId,
  onFilterMilestone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName?: string | undefined;
  projectStatus?: ProjectStatus | undefined;
  projectVisibility?: ProjectVisibility | undefined;
  clientPartyId?: string | null | undefined;
  completedTasks?: readonly ProjectAcceptanceCompletedTask[] | undefined;
  slug?: string | undefined;
  projectCurrency?: ProjectBudgetCurrency | undefined;
  activeMilestones: readonly ProjectMilestone[];
  canManage: boolean;
  canViewFinancials?: boolean;
  goalsEnabled?: boolean;
  selectedMilestoneId: string;
  onFilterMilestone: (milestoneId: string) => void;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const createNameId = useId();
  const createTargetId = useId();
  const createDescId = useId();
  const createBillableId = useId();
  const createCurrencyId = useId();
  const createBillingDueId = useId();
  const createBillableErrId = useId();

  const contextKey = `${slug ?? ''}:${projectId}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  const [includeArchived, setIncludeArchived] = useState(false);
  const [name, setName] = useState('');
  const [targetOn, setTargetOn] = useState('');
  const [description, setDescription] = useState('');
  const [billableAmount, setBillableAmount] = useState('');
  const [billingCurrency, setBillingCurrency] = useState<ProjectBudgetCurrency>(projectCurrency);
  const [billingDueOn, setBillingDueOn] = useState('');
  const [createBillableError, setCreateBillableError] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editTargetOn, setEditTargetOn] = useState('');
  const [editStatus, setEditStatus] = useState<ProjectMilestoneStatus>('open');
  const [editBillableAmount, setEditBillableAmount] = useState('');
  const [editBillingCurrency, setEditBillingCurrency] = useState<ProjectBudgetCurrency>(projectCurrency);
  const [editBillingDueOn, setEditBillingDueOn] = useState('');
  const [editBillableError, setEditBillableError] = useState(false);

  const [confirmDelete, setConfirmDelete] = useState<ProjectMilestone | null>(null);
  const [billingTarget, setBillingTarget] = useState<ProjectMilestone | null>(null);
  const [drawerMilestoneId, setDrawerMilestoneId] = useState<string | null>(null);

  useEffect(() => {
    setEditingId(null);
    setConfirmDelete(null);
    setBillingTarget(null);
    setDrawerMilestoneId(null);
    setBillableAmount('');
    setBillingDueOn('');
    setCreateBillableError(false);
    setEditBillableError(false);
    setBillingCurrency(projectCurrency);
  }, [slug, projectId, projectCurrency]);

  const listQuery = useQuery({
    ...orpc.projects.milestones.list.queryOptions({ input: { projectId, includeArchived: true } }),
    enabled: open && includeArchived,
  });

  const milestones = includeArchived && listQuery.data ? listQuery.data.milestones : activeMilestones;
  const drawerMilestone = drawerMilestoneId
    ? (milestones.find((m) => m.id === drawerMilestoneId) ?? null)
    : null;
  const activeCount = activeMilestones.filter((m) => m.status !== 'archived').length;
  const atCap = activeCount >= PROJECT_MILESTONES_ACTIVE_MAX;

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
    ]);
  };

  const createMs = useMutation(
    orpc.projects.milestones.create.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originContext: contextRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originContext !== contextRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        setName('');
        setTargetOn('');
        setDescription('');
        setBillableAmount('');
        setBillingDueOn('');
        setCreateBillableError(false);
        await invalidate();
      },
    }),
  );

  const updateMs = useMutation(
    orpc.projects.milestones.update.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originContext: contextRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originContext !== contextRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        setEditingId(null);
        setEditBillableError(false);
        await invalidate();
      },
    }),
  );

  const deleteMs = useMutation(
    orpc.projects.milestones.delete.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originContext: contextRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (_res, vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originContext !== contextRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        if (selectedMilestoneId === vars.milestoneId) {
          onFilterMilestone('');
        }
        setConfirmDelete(null);
        await invalidate();
      },
    }),
  );

  const mutationError = createMs.error ?? updateMs.error ?? deleteMs.error ?? listQuery.error;

  const handleCreate = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || atCap || createMs.isPending || hasInvalidDate(e.currentTarget)) return;
    const validBillable = isValidMilestoneBillableInput(billableAmount);
    setCreateBillableError(!validBillable);
    if (!validBillable) return;
    const billableTrimmed = billableAmount.trim();
    createMs.mutate({
      projectId,
      name: trimmed,
      description: description.trim() || null,
      targetOn: targetOn.trim() || null,
      ...(billableTrimmed !== ''
        ? {
            billableAmount: billableTrimmed,
            billingCurrency,
            billingDueOn: billingDueOn.trim() || null,
          }
        : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveEdit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editingId || updateMs.isPending || hasInvalidDate(e.currentTarget)) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    const validBillable = isValidMilestoneBillableInput(editBillableAmount);
    setEditBillableError(!validBillable);
    if (!validBillable) return;
    const billableTrimmed = editBillableAmount.trim();
    updateMs.mutate({
      projectId,
      milestoneId: editingId,
      name: trimmed,
      description: editDesc.trim() || null,
      targetOn: editTargetOn.trim() || null,
      status: editStatus,
      billableAmount: billableTrimmed === '' ? null : billableTrimmed,
      billingCurrency: editBillingCurrency,
      billingDueOn: editBillingDueOn.trim() || null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent closeLabel={tc('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-xl" data-testid="project-milestones-dialog">
          <DialogHeader>
            <DialogTitle>{t('softwareMeta.milestonesDialogTitle')}</DialogTitle>
            <DialogDescription>{t('softwareMeta.milestonesDialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
              <Checkbox
                checked={includeArchived}
                onCheckedChange={(checked) => setIncludeArchived(checked === true)}
              />
              <span>{t('softwareMeta.milestoneShowArchived')}</span>
            </label>

            {milestones.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                {t('softwareMeta.milestoneEmpty')}
              </p>
            ) : (
              <ul className="space-y-2.5" aria-label={t('softwareMeta.milestonesDialogTitle')}>
                {milestones.map((ms) => {
                  const isEditing = editingId === ms.id;
                  const pctValue = milestonePct(ms.doneTaskCount, ms.taskCount);
                  const isFiltering = selectedMilestoneId === ms.id;
                  const showBilling = canViewFinancials && ms.billableAmount !== null && ms.billableAmount !== undefined;
                  const canUpdateBilling = canManage && showBilling && ms.status !== 'archived';
                  const msBillingStatus: ProjectMilestoneBillingStatus = ms.billingStatus ?? 'none';
                  const msCurrency = ms.billingCurrency ?? projectCurrency;
                  return (
                    <li
                      key={ms.id}
                      data-testid={`project-milestone-row-${ms.id}`}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      {isEditing ? (
                        <form onSubmit={handleSaveEdit} noValidate className="space-y-2.5">
                          <div className="space-y-1">
                            <Label htmlFor={`edit-ms-name-${ms.id}`}>{t('softwareMeta.milestoneNameLabel')}</Label>
                            <Input
                              id={`edit-ms-name-${ms.id}`}
                              required
                              maxLength={PROJECT_MILESTONE_NAME_MAX}
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              className="min-h-11 md:min-h-9"
                            />
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-target-${ms.id}`}>{t('softwareMeta.milestoneTargetOnLabel')}</Label>
                              <DateInput
                                id={`edit-ms-target-${ms.id}`}
                                value={editTargetOn}
                                onChange={setEditTargetOn}
                                aria-label={t('softwareMeta.milestoneTargetOnLabel')}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-status-${ms.id}`}>{t('softwareMeta.milestoneStatusLabel')}</Label>
                              <NativeSelect
                                id={`edit-ms-status-${ms.id}`}
                                value={editStatus}
                                onChange={(e) => setEditStatus(e.target.value as ProjectMilestoneStatus)}
                                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                              >
                                {PROJECT_MILESTONE_STATUSES.map((st) => (
                                  <NativeSelectOption key={st} value={st}>
                                    {t(`softwareMeta.milestoneStatuses.${st}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                          </div>
                          <div className="grid gap-3 sm:grid-cols-3">
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-billable-${ms.id}`}>{t('softwareMeta.milestoneBillableAmountLabel')}</Label>
                              <Input
                                id={`edit-ms-billable-${ms.id}`}
                                type="text"
                                inputMode="decimal"
                                placeholder={t('softwareMeta.milestoneBillableAmountPlaceholder')}
                                value={editBillableAmount}
                                aria-invalid={editBillableError}
                                aria-describedby={editBillableError ? `edit-ms-billable-err-${ms.id}` : undefined}
                                onChange={(e) => {
                                  setEditBillableAmount(e.target.value);
                                  if (editBillableError && isValidMilestoneBillableInput(e.target.value)) {
                                    setEditBillableError(false);
                                  }
                                }}
                                className="min-h-11 tabular-nums md:min-h-9"
                                data-testid={`edit-milestone-billable-input-${ms.id}`}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-currency-${ms.id}`}>{t('softwareMeta.milestoneBillingCurrencyLabel')}</Label>
                              <NativeSelect
                                id={`edit-ms-currency-${ms.id}`}
                                value={editBillingCurrency}
                                onChange={(e) => setEditBillingCurrency(e.target.value as ProjectBudgetCurrency)}
                                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                              >
                                {PROJECT_BUDGET_CURRENCIES.map((code) => (
                                  <NativeSelectOption key={code} value={code}>
                                    {code}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-billing-due-${ms.id}`}>{t('softwareMeta.milestoneBillingDueOnLabel')}</Label>
                              <DateInput
                                id={`edit-ms-billing-due-${ms.id}`}
                                value={editBillingDueOn}
                                onChange={setEditBillingDueOn}
                                aria-label={t('softwareMeta.milestoneBillingDueOnLabel')}
                              />
                            </div>
                          </div>
                          {editBillableError && (
                            <p id={`edit-ms-billable-err-${ms.id}`} className="text-xs text-destructive">
                              {t('softwareMeta.milestoneBillableInvalidError')}
                            </p>
                          )}
                          <div className="space-y-1">
                            <Label htmlFor={`edit-ms-desc-${ms.id}`}>{t('softwareMeta.milestoneDescLabel')}</Label>
                            <Textarea
                              id={`edit-ms-desc-${ms.id}`}
                              rows={2}
                              maxLength={PROJECT_MILESTONE_DESCRIPTION_MAX}
                              value={editDesc}
                              onChange={(e) => setEditDesc(e.target.value)}
                            />
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingId(null)}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.milestoneCancelBtn')}
                            </Button>
                            <Button
                              type="submit"
                              size="sm"
                              disabled={!editName.trim()}
                              loading={updateMs.isPending}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.milestoneSaveBtn')}
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground">{ms.name}</span>
                                {ms.retainerPeriodKey && (
                                  <Badge
                                    variant="outline"
                                    className="text-xs tabular-nums"
                                    data-testid={`milestone-retainer-period-badge-${ms.id}`}
                                  >
                                    <span className="sr-only">
                                      {t('softwareMeta.milestoneRetainerPeriodBadge', {
                                        periodKey: ms.retainerPeriodKey,
                                      })}
                                    </span>
                                    <span aria-hidden="true">{ms.retainerPeriodKey}</span>
                                  </Badge>
                                )}
                                <Badge variant={MILESTONE_STATUS_VARIANT[ms.status]}>
                                  {t(`softwareMeta.milestoneStatuses.${ms.status}`)}
                                </Badge>
                                {showBilling && (
                                  <Badge
                                    variant={MILESTONE_BILLING_STATUS_VARIANT[msBillingStatus]}
                                    data-testid={`milestone-billing-badge-${ms.id}`}
                                  >
                                    {t(`softwareMeta.milestoneBillingStatuses.${msBillingStatus}`)}
                                  </Badge>
                                )}
                                {ms.targetOn && (
                                  <span className="text-xs tabular-nums text-muted-foreground">
                                    {t('softwareMeta.milestoneTargetPrefix', { date: f.date(ms.targetOn) })}
                                  </span>
                                )}
                              </div>
                              {ms.description && <p className="text-xs text-muted-foreground">{ms.description}</p>}
                              {showBilling && ms.billableAmount && (
                                <div
                                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums"
                                  data-testid={`milestone-billing-meta-${ms.id}`}
                                >
                                  <span className="font-medium text-foreground">
                                    {formatDecimalMoney(ms.billableAmount, locale)} {msCurrency}
                                  </span>
                                  {ms.billingDueOn && (
                                    <span>
                                      {t('softwareMeta.milestoneBillingDuePrefix', { date: f.date(ms.billingDueOn) })}
                                    </span>
                                  )}
                                  {ms.invoiceRef && (
                                    <span>
                                      {t('softwareMeta.milestoneBillingInvoiceRefPrefix', { ref: ms.invoiceRef })}
                                    </span>
                                  )}
                                  {(ms.billedAmount || ms.collectedAmount) && (
                                    <span>
                                      {t('softwareMeta.milestoneBillingBilledCollected', {
                                        billed: formatDecimalMoney(ms.billedAmount ?? '0', locale),
                                        collected: formatDecimalMoney(ms.collectedAmount ?? '0', locale),
                                        currency: msCurrency,
                                      })}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                              {canUpdateBilling && (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setDrawerMilestoneId(ms.id)}
                                    data-testid={`milestone-billing-drawer-btn-${ms.id}`}
                                    className="min-h-11 text-xs md:min-h-8"
                                  >
                                    {t('softwareMeta.milestoneBillingDrawerBtn')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => setBillingTarget(ms)}
                                    data-testid={`milestone-billing-update-btn-${ms.id}`}
                                    className="min-h-11 text-xs md:min-h-8"
                                  >
                                    {t('softwareMeta.milestoneBillingUpdateBtn')}
                                  </Button>
                                </>
                              )}
                              <Button
                                type="button"
                                size="sm"
                                variant={isFiltering ? 'secondary' : 'outline'}
                                onClick={() => {
                                  onFilterMilestone(isFiltering ? '' : ms.id);
                                  onOpenChange(false);
                                }}
                                className="min-h-11 md:min-h-8"
                              >
                                <ProjectIcon name="filters" className="size-3.5" />
                                <span>{isFiltering ? t('softwareMeta.milestoneActiveFilter') : t('softwareMeta.milestoneFilterAction')}</span>
                              </Button>
                              {canManage && (
                                <>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={`${t('softwareMeta.milestoneEditBtn')}: ${ms.name}`}
                                    onClick={() => {
                                      setEditingId(ms.id);
                                      setEditName(ms.name);
                                      setEditDesc(ms.description ?? '');
                                      setEditTargetOn(ms.targetOn ?? '');
                                      setEditStatus(ms.status);
                                      setEditBillableAmount(ms.billableAmount ?? '');
                                      setEditBillingCurrency(ms.billingCurrency ?? projectCurrency);
                                      setEditBillingDueOn(ms.billingDueOn ?? '');
                                      setEditBillableError(false);
                                    }}
                                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="edit" className="size-3.5" />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={`${t('softwareMeta.milestoneDeleteBtn')}: ${ms.name}`}
                                    onClick={() => setConfirmDelete(ms)}
                                    className="min-h-11 min-w-11 text-destructive hover:bg-destructive/10 hover:text-destructive md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="remove" className="size-3.5" />
                                  </Button>
                                </>
                              )}
                            </div>
                          </div>
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-xs tabular-nums text-muted-foreground">
                              <span>
                                {t('softwareMeta.milestoneProgress', {
                                  done: String(ms.doneTaskCount),
                                  total: String(ms.taskCount),
                                })}
                              </span>
                              <span>{pctValue}%</span>
                            </div>
                            <div
                              role="progressbar"
                              aria-valuenow={pctValue}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-label={ms.name}
                              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                            >
                              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pctValue}%` }} />
                            </div>
                          </div>
                          <MilestoneGoalAlignment
                            projectId={projectId}
                            milestone={ms}
                            goalsEnabled={goalsEnabled}
                            canManage={canManage}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {canManage && (
              atCap ? (
                <Alert>
                  <AlertDescription className="text-xs">{t('softwareMeta.milestoneCapHint')}</AlertDescription>
                </Alert>
              ) : (
                <form onSubmit={handleCreate} noValidate className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={createNameId}>{t('softwareMeta.milestoneNameLabel')}</Label>
                      <Input
                        id={createNameId}
                        required
                        maxLength={PROJECT_MILESTONE_NAME_MAX}
                        placeholder={t('softwareMeta.milestoneNamePlaceholder')}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        className="min-h-11 md:min-h-9"
                        data-testid="project-milestone-name-input"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={createTargetId}>{t('softwareMeta.milestoneTargetOnLabel')}</Label>
                      <DateInput
                        id={createTargetId}
                        value={targetOn}
                        onChange={setTargetOn}
                        aria-label={t('softwareMeta.milestoneTargetOnLabel')}
                      />
                    </div>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={createBillableId}>{t('softwareMeta.milestoneBillableAmountLabel')}</Label>
                      <Input
                        id={createBillableId}
                        type="text"
                        inputMode="decimal"
                        placeholder={t('softwareMeta.milestoneBillableAmountPlaceholder')}
                        value={billableAmount}
                        aria-invalid={createBillableError}
                        aria-describedby={createBillableError ? createBillableErrId : undefined}
                        onChange={(e) => {
                          setBillableAmount(e.target.value);
                          if (createBillableError && isValidMilestoneBillableInput(e.target.value)) {
                            setCreateBillableError(false);
                          }
                        }}
                        className="min-h-11 tabular-nums md:min-h-9"
                        data-testid="project-milestone-billable-input"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={createCurrencyId}>{t('softwareMeta.milestoneBillingCurrencyLabel')}</Label>
                      <NativeSelect
                        id={createCurrencyId}
                        value={billingCurrency}
                        onChange={(e) => setBillingCurrency(e.target.value as ProjectBudgetCurrency)}
                        className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="project-milestone-currency-select"
                      >
                        {PROJECT_BUDGET_CURRENCIES.map((code) => (
                          <NativeSelectOption key={code} value={code}>
                            {code}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={createBillingDueId}>{t('softwareMeta.milestoneBillingDueOnLabel')}</Label>
                      <DateInput
                        id={createBillingDueId}
                        value={billingDueOn}
                        onChange={setBillingDueOn}
                        aria-label={t('softwareMeta.milestoneBillingDueOnLabel')}
                      />
                    </div>
                  </div>
                  {createBillableError && (
                    <p id={createBillableErrId} className="text-xs text-destructive" data-testid="project-milestone-billable-error">
                      {t('softwareMeta.milestoneBillableInvalidError')}
                    </p>
                  )}
                  <div className="space-y-1.5">
                    <Label htmlFor={createDescId}>{t('softwareMeta.milestoneDescLabel')}</Label>
                    <Textarea
                      id={createDescId}
                      rows={2}
                      maxLength={PROJECT_MILESTONE_DESCRIPTION_MAX}
                      placeholder={t('softwareMeta.milestoneDescPlaceholder')}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      disabled={!name.trim()}
                      loading={createMs.isPending}
                      data-testid="project-milestone-create-submit"
                      className="min-h-11 md:min-h-9"
                    >
                      <ProjectIcon name="plus" />
                      {t('softwareMeta.milestoneCreateBtn')}
                    </Button>
                  </div>
                </form>
              )
            )}
          </div>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 md:min-h-9" />}>
              {tc('close')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {billingTarget !== null && (
        <MilestoneBillingUpdateDialog
          projectId={projectId}
          slug={slug}
          milestone={billingTarget}
          onClose={() => setBillingTarget(null)}
          onSaved={invalidate}
        />
      )}

      <MilestoneBillingDrawer
        open={drawerMilestone !== null}
        onOpenChange={(next) => {
          if (!next) setDrawerMilestoneId(null);
        }}
        project={{
          id: projectId,
          name: projectName,
          status: projectStatus,
          visibility: projectVisibility,
          clientPartyId,
        }}
        slug={slug ?? ''}
        milestone={drawerMilestone}
        completedTasks={completedTasks}
        canManage={canManage}
        onUpdated={invalidate}
        onOpenManualBilling={(ms) => {
          setDrawerMilestoneId(null);
          setBillingTarget(ms);
        }}
      />

      {confirmDelete !== null && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirmDelete(null);
          }}
          destructive
          disabled={deleteMs.isPending}
          title={t('softwareMeta.milestoneDeleteConfirmTitle', { name: confirmDelete.name })}
          description={t('softwareMeta.milestoneDeleteConfirmDesc')}
          confirm={t('softwareMeta.milestoneDeleteBtn')}
          onConfirm={() => {
            deleteMs.mutate({
              projectId,
              milestoneId: confirmDelete.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}
    </>
  );
}
