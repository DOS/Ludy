// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 2 (#11107): Create / Edit Work Order Dialog with copy-once magic link banner,
// rotate/revoke/cancel actions, strict lazy mount (zero Finance queries when closed or Finance OFF),
// and optional scopeActionSlot for Slice 3 @Vy brief drafting.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
  PROJECT_WORK_ORDER_MAX_TTL_DAYS,
  PROJECT_WORK_ORDER_SCOPE_MD_MAX,
  PROJECT_WORK_ORDER_TITLE_MAX,
  PROJECT_WORK_ORDER_VAT_RATES,
  PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX,
  PROJECT_WORK_ORDER_VENDOR_KINDS,
  PROJECT_WORK_ORDER_VENDOR_NAME_MAX,
  PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX,
  isCalendarDate,
  type ProjectBudgetLine,
  type ProjectTaskCard,
  type ProjectWorkOrderCurrency,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderVatRate,
  type ProjectWorkOrderVendorKind,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import {
  isPitReminderRequired,
  isValidWorkOrderAmountInput,
  workOrderShareUrl,
} from '../../lib/project-work-orders.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker } from '../../lib/projects-time.ts';
import { taskTitleText } from '../../lib/task-title.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { ErrorText, focusFirstInvalid } from '../ui.tsx';

export interface ProjectWorkOrderScopeActionContext {
  title: string;
  vendorKind: ProjectWorkOrderVendorKind;
  vendorName?: string | undefined;
  taskId?: string | undefined;
  milestoneId?: string | undefined;
  dueOn?: string | undefined;
  agreedAmount: string;
  currency: ProjectWorkOrderCurrency;
  scopeMd: string;
  applyBrief: (markdown: string, suggestedTitle?: string) => void;
}

export interface ProjectWorkOrderFormDraft {
  vendorKind: ProjectWorkOrderVendorKind;
  vendorPartyId: string;
  vendorName: string;
  vendorContact: string;
  vendorTaxCode: string;
  title: string;
  scopeMd: string;
  taskId: string;
  milestoneId: string;
  budgetLineId: string;
  agreedAmount: string;
  vatRate: ProjectWorkOrderVatRate;
  dueOn: string;
  asDraft: boolean;
  linkTtlDays: string;
}

export type ProjectWorkOrderFormValidationError =
  | 'vendorNameRequiredError'
  | 'titleRequiredError'
  | 'amountInvalidError'
  | 'dueDateInvalidError'
  | 'ttlInvalidError';

export function initialWorkOrderFormDraft(
  editing: ProjectWorkOrderItem | null,
): ProjectWorkOrderFormDraft {
  if (editing) {
    return {
      vendorKind: editing.vendorKind,
      vendorPartyId: editing.vendorPartyId ?? '',
      vendorName: editing.vendorName,
      vendorContact: editing.vendorContact ?? '',
      vendorTaxCode: editing.vendorTaxCode ?? '',
      title: editing.title,
      scopeMd: editing.scopeMd ?? '',
      taskId: editing.taskId ?? '',
      milestoneId: editing.milestoneId ?? '',
      budgetLineId: editing.budgetLineId ?? '',
      agreedAmount: editing.agreedAmount,
      vatRate: editing.vatRate,
      dueOn: editing.dueOn ?? '',
      asDraft: false,
      linkTtlDays: String(PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS),
    };
  }
  return {
    vendorKind: 'person',
    vendorPartyId: '',
    vendorName: '',
    vendorContact: '',
    vendorTaxCode: '',
    title: '',
    scopeMd: '',
    taskId: '',
    milestoneId: '',
    budgetLineId: '',
    agreedAmount: '',
    vatRate: 'KCT',
    dueOn: '',
    asDraft: false,
    linkTtlDays: String(PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS),
  };
}

export function validateWorkOrderFormDraft(
  draft: ProjectWorkOrderFormDraft,
  isEditing: boolean,
): ProjectWorkOrderFormValidationError | null {
  if (draft.vendorName.trim().length === 0) return 'vendorNameRequiredError';
  if (draft.title.trim().length === 0) return 'titleRequiredError';
  if (!isValidWorkOrderAmountInput(draft.agreedAmount)) return 'amountInvalidError';
  const trimmedDue = draft.dueOn.trim();
  if (trimmedDue !== '' && !isCalendarDate(trimmedDue)) return 'dueDateInvalidError';
  if (!isEditing && !draft.asDraft) {
    const ttl = Number(draft.linkTtlDays.trim());
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > PROJECT_WORK_ORDER_MAX_TTL_DAYS) {
      return 'ttlInvalidError';
    }
  }
  return null;
}

function invalidateWorkOrderQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
}

export interface ProjectWorkOrderFormDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectCurrency: ProjectWorkOrderCurrency;
  financeEnabled: boolean;
  tasks?: readonly ProjectTaskCard[] | undefined;
  budgetLines?: readonly ProjectBudgetLine[] | undefined;
  editingWorkOrder: ProjectWorkOrderItem | null;
  onSaved?: ((result?: { magicUrl?: string | null; workOrder?: ProjectWorkOrderItem }) => void) | undefined;
  scopeActionSlot?: ((ctx: ProjectWorkOrderScopeActionContext) => ReactNode) | undefined;
}

function LockedVendorPartyValue({
  id,
  vendorPartyId,
  fallbackName,
}: {
  id: string;
  vendorPartyId: string;
  fallbackName: string;
}) {
  const chosenQuery = useQuery({
    ...orpc.parties.pick.queryOptions({ input: { all: true, include: [vendorPartyId] } }),
    retry: false,
    staleTime: 60_000,
  });
  const chosenName = chosenQuery.data?.items.find((p) => p.id === vendorPartyId)?.name;
  return (
    <Input
      id={id}
      type="text"
      disabled
      value={chosenName ?? fallbackName}
      className="min-h-11 text-xs"
      data-testid="work-order-vendor-party-locked"
    />
  );
}

function ProjectWorkOrderFormDialogContent({
  onOpenChange,
  projectId,
  projectCurrency,
  financeEnabled,
  tasks = [],
  budgetLines,
  editingWorkOrder,
  onSaved,
  scopeActionSlot,
}: Omit<ProjectWorkOrderFormDialogProps, 'open'>) {
  const t = useTranslations('projects.workOrders');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const mountedRef = useRef(true);
  const idempotencyTrackerRef = useRef(createTimeEntryIdempotencyTracker());

  const [draft, setDraft] = useState<ProjectWorkOrderFormDraft>(() =>
    initialWorkOrderFormDraft(editingWorkOrder),
  );
  const [validationError, setValidationError] = useState<{
    key: ProjectWorkOrderFormValidationError;
    seq: number;
  } | null>(null);
  const validationSeqRef = useRef(0);
  const [issuedLink, setIssuedLink] = useState<{
    magicUrl: string;
    expiresAt: string | null;
    workOrderTitle: string;
    isRotated: boolean;
  } | null>(null);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    idempotencyTrackerRef.current.rotate();
    setDraft(initialWorkOrderFormDraft(editingWorkOrder));
    setValidationError(null);
    setIssuedLink(null);
  }, [projectId, editingWorkOrder]);

  useEffect(() => {
    if (validationError) {
      focusFirstInvalid(formRef.current);
    }
  }, [validationError]);

  const milestonesQuery = useQuery({
    ...orpc.projects.milestones.list.queryOptions({ input: { projectId } }),
    enabled: projectId !== '',
    retry: false,
    staleTime: 60_000,
  });

  const budgetLinesQuery = useQuery({
    ...orpc.projects.budgetLines.list.queryOptions({
      input: { projectId, includeArchived: true },
    }),
    enabled: projectId !== '' && budgetLines === undefined,
    retry: false,
    staleTime: 60_000,
  });

  const resolvedBudgetLines = useMemo<readonly ProjectBudgetLine[]>(
    () =>
      budgetLines ??
      (Array.isArray(budgetLinesQuery.data?.lines) ? budgetLinesQuery.data.lines : []),
    [budgetLines, budgetLinesQuery.data?.lines],
  );
  const selectableBudgetLines = useMemo(
    () =>
      resolvedBudgetLines.filter(
        (line) => line.status !== 'archived' || line.id === draft.budgetLineId,
      ),
    [resolvedBudgetLines, draft.budgetLineId],
  );

  const createMutation = useMutation(orpc.projects.workOrders.create.mutationOptions());
  const updateMutation = useMutation(orpc.projects.workOrders.update.mutationOptions());
  const rotateMutation = useMutation(orpc.projects.workOrders.rotateLink.mutationOptions());
  const revokeMutation = useMutation(orpc.projects.workOrders.revokeLink.mutationOptions());
  const cancelMutation = useMutation(orpc.projects.workOrders.cancel.mutationOptions());

  const isEditing = editingWorkOrder !== null;
  const vendorFieldsLocked = isEditing && editingWorkOrder.status !== 'draft';
  const canManageLink =
    isEditing &&
    editingWorkOrder.status !== 'accepted' &&
    editingWorkOrder.status !== 'cancelled';

  const milestones = milestonesQuery.data?.milestones ?? [];
  const effectiveCurrency: ProjectWorkOrderCurrency = editingWorkOrder?.currency ?? projectCurrency;
  const showPitHint = isPitReminderRequired(draft.vendorKind, effectiveCurrency, draft.agreedAmount);

  const updateDraft = (updater: (prev: ProjectWorkOrderFormDraft) => ProjectWorkOrderFormDraft) => {
    idempotencyTrackerRef.current.rotate();
    setValidationError(null);
    setDraft(updater);
  };

  const mutationError =
    createMutation.error ??
    updateMutation.error ??
    rotateMutation.error ??
    revokeMutation.error ??
    cancelMutation.error;
  const submitting =
    createMutation.isPending ||
    updateMutation.isPending ||
    rotateMutation.isPending ||
    revokeMutation.isPending ||
    cancelMutation.isPending;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting || hasInvalidDate(event.currentTarget)) return;

    const err = validateWorkOrderFormDraft(draft, isEditing);
    if (err) {
      setValidationError({ key: err, seq: ++validationSeqRef.current });
      return;
    }

    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    const trimmedVendorName = draft.vendorName.trim();
    const trimmedContact = draft.vendorContact.trim();
    const trimmedTaxCode = draft.vendorTaxCode.trim();
    const trimmedTitle = draft.title.trim();
    const trimmedScope = draft.scopeMd.trim();
    const trimmedAmount = draft.agreedAmount.trim();
    const trimmedDue = draft.dueOn.trim();

    if (editingWorkOrder) {
      updateMutation.mutate(
        {
          projectId,
          workOrderId: editingWorkOrder.id,
          ...(!vendorFieldsLocked
            ? {
                vendorKind: draft.vendorKind,
                vendorPartyId: draft.vendorPartyId.trim() || null,
                vendorName: trimmedVendorName,
                vendorContact: trimmedContact === '' ? null : trimmedContact,
                vendorTaxCode: trimmedTaxCode === '' ? null : trimmedTaxCode,
              }
            : {}),
          title: trimmedTitle,
          scopeMd: trimmedScope === '' ? null : trimmedScope,
          taskId: draft.taskId.trim() || null,
          milestoneId: draft.milestoneId.trim() || null,
          budgetLineId: draft.budgetLineId.trim() || null,
          agreedAmount: trimmedAmount,
          currency: effectiveCurrency,
          vatRate: draft.vatRate,
          dueOn: trimmedDue === '' ? null : trimmedDue,
          idempotencyKey: idempotencyTrackerRef.current.current(),
        },
        {
          onSuccess: (res) => {
            if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
            idempotencyTrackerRef.current.rotate();
            invalidateWorkOrderQueries();
            onSaved?.({ workOrder: res.workOrder });
            if (mountedRef.current) onOpenChange(false);
          },
        },
      );
      return;
    }

    const ttlDays = draft.asDraft
      ? undefined
      : Number(draft.linkTtlDays.trim()) || PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS;

    createMutation.mutate(
      {
        projectId,
        vendorKind: draft.vendorKind,
        vendorPartyId: draft.vendorPartyId.trim() || null,
        vendorName: trimmedVendorName,
        vendorContact: trimmedContact === '' ? null : trimmedContact,
        vendorTaxCode: trimmedTaxCode === '' ? null : trimmedTaxCode,
        title: trimmedTitle,
        scopeMd: trimmedScope === '' ? null : trimmedScope,
        taskId: draft.taskId.trim() || null,
        milestoneId: draft.milestoneId.trim() || null,
        budgetLineId: draft.budgetLineId.trim() || null,
        agreedAmount: trimmedAmount,
        currency: projectCurrency,
        vatRate: draft.vatRate,
        dueOn: trimmedDue === '' ? null : trimmedDue,
        asDraft: draft.asDraft,
        ...(ttlDays !== undefined ? { linkTtlDays: ttlDays } : {}),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateWorkOrderQueries();
          onSaved?.({ magicUrl: res.magicUrl, workOrder: res.workOrder });
          if (!mountedRef.current) return;
          if (res.magicUrl) {
            setIssuedLink({
              magicUrl: res.magicUrl,
              expiresAt: res.workOrder.linkExpiresAt,
              workOrderTitle: res.workOrder.title,
              isRotated: false,
            });
          } else {
            onOpenChange(false);
          }
        },
      },
    );
  };

  const handleRotateLink = () => {
    if (!editingWorkOrder || submitting) return;
    const ttl = Number(draft.linkTtlDays.trim());
    const validTtl =
      Number.isInteger(ttl) && ttl >= 1 && ttl <= PROJECT_WORK_ORDER_MAX_TTL_DAYS
        ? ttl
        : PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    rotateMutation.mutate(
      {
        projectId,
        workOrderId: editingWorkOrder.id,
        linkTtlDays: validTtl,
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateWorkOrderQueries();
          onSaved?.({ magicUrl: res.magicUrl, workOrder: res.workOrder });
          if (mountedRef.current) {
            setConfirmRotateOpen(false);
            setIssuedLink({
              magicUrl: res.magicUrl,
              expiresAt: res.workOrder.linkExpiresAt,
              workOrderTitle: res.workOrder.title,
              isRotated: true,
            });
          }
        },
      },
    );
  };

  const handleRevokeLink = () => {
    if (!editingWorkOrder || submitting) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    revokeMutation.mutate(
      {
        projectId,
        workOrderId: editingWorkOrder.id,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateWorkOrderQueries();
          onSaved?.({ workOrder: res.workOrder });
          if (mountedRef.current) {
            setConfirmRevokeOpen(false);
            onOpenChange(false);
          }
        },
      },
    );
  };

  const handleCancelWorkOrder = () => {
    if (!editingWorkOrder || submitting) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    cancelMutation.mutate(
      {
        projectId,
        workOrderId: editingWorkOrder.id,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateWorkOrderQueries();
          onSaved?.({ workOrder: res.workOrder });
          if (mountedRef.current) {
            setConfirmCancelOpen(false);
            onOpenChange(false);
          }
        },
      },
    );
  };

  const fullMagicUrl = issuedLink
    ? workOrderShareUrl(
        typeof window !== 'undefined' ? window.location.origin : '',
        issuedLink.magicUrl,
      )
    : '';

  const errId = `${idPrefix}-error`;
  const errKey = validationError?.key ?? null;

  return (
    <>
      <DialogContent
        closeLabel={common('close')}
        className="sm:max-w-2xl"
        data-testid="work-order-form-dialog"
      >
        {issuedLink ? (
          <div className="space-y-4" data-testid="work-order-magic-link-view">
            <DialogHeader>
              <DialogTitle>
                {issuedLink.isRotated ? t('magicLinkRotatedTitle') : t('magicLinkCreatedTitle')}
              </DialogTitle>
              <DialogDescription>{issuedLink.workOrderTitle}</DialogDescription>
            </DialogHeader>

            <Alert className="border-warning/40 bg-warning/10" data-testid="work-order-magic-link-warning">
              <AlertTitle className="text-xs font-semibold text-warning">
                {t('magicLinkOnceTitle')}
              </AlertTitle>
              <AlertDescription className="text-xs text-foreground">
                {t('magicLinkOnceWarning')}
              </AlertDescription>
            </Alert>

            <CopyField
              value={fullMagicUrl}
              label={t('magicLinkFieldLabel')}
              copyLabel={t('copyLinkBtn')}
              copiedLabel={t('copiedLinkBtn')}
              inputAriaLabel={t('magicLinkFieldLabel')}
              inputTestId="work-order-magic-link-input"
              inputClassName="min-h-11 text-xs"
              buttonClassName="min-h-11"
            />

            {issuedLink.expiresAt && (
              <p className="text-xs text-muted-foreground" data-testid="work-order-magic-link-expiry">
                {t('linkExpiresAtLabel', { date: f.dateTime(issuedLink.expiresAt) })}
              </p>
            )}

            <DialogFooter>
              <Button
                type="button"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
                data-testid="work-order-magic-link-done-btn"
              >
                {t('doneBtn')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form ref={formRef} noValidate onSubmit={handleSubmit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>
                {isEditing ? t('editDialogTitle') : t('createDialogTitle')}
              </DialogTitle>
              <DialogDescription>
                {isEditing ? t('editDialogDesc') : t('createDialogDesc')}
              </DialogDescription>
            </DialogHeader>

            {vendorFieldsLocked && (
              <Alert className="border-border bg-muted/30">
                <AlertDescription className="text-xs text-muted-foreground">
                  {t('vendorLockedHint')}
                </AlertDescription>
              </Alert>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vendor-kind`} className="text-xs">
                  {t('vendorKindLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-vendor-kind`}
                  value={draft.vendorKind}
                  disabled={vendorFieldsLocked}
                  onChange={(e) =>
                    updateDraft((prev) => ({
                      ...prev,
                      vendorKind: e.target.value as ProjectWorkOrderVendorKind,
                    }))
                  }
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="work-order-vendor-kind-select"
                >
                  {PROJECT_WORK_ORDER_VENDOR_KINDS.map((kind) => (
                    <NativeSelectOption key={kind} value={kind}>
                      {t(`vendorKinds.${kind}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vendor-name`} className="text-xs">
                  {t('vendorNameLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-vendor-name`}
                  type="text"
                  maxLength={PROJECT_WORK_ORDER_VENDOR_NAME_MAX}
                  disabled={vendorFieldsLocked}
                  value={draft.vendorName}
                  placeholder={t('vendorNamePlaceholder')}
                  aria-invalid={errKey === 'vendorNameRequiredError' || undefined}
                  aria-describedby={errKey === 'vendorNameRequiredError' ? errId : undefined}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, vendorName: e.target.value }))}
                  className="min-h-11 text-xs"
                  data-testid="work-order-vendor-name-input"
                />
              </div>

              {financeEnabled && (
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-vendor-party`} className="text-xs">
                    {t('vendorPartyLabel')}
                  </Label>
                  {vendorFieldsLocked ? (
                    draft.vendorPartyId !== '' ? (
                      <LockedVendorPartyValue
                        id={`${idPrefix}-vendor-party`}
                        vendorPartyId={draft.vendorPartyId}
                        fallbackName={draft.vendorName}
                      />
                    ) : (
                      <Input
                        id={`${idPrefix}-vendor-party`}
                        type="text"
                        disabled
                        value={t('vendorPartyNone')}
                        className="min-h-11 text-xs"
                        data-testid="work-order-vendor-party-locked"
                      />
                    )
                  ) : (
                    <PartyCombobox
                      value={draft.vendorPartyId}
                      onChange={(partyId) =>
                        updateDraft((prev) => ({ ...prev, vendorPartyId: partyId }))
                      }
                      noneLabel={t('vendorPartyNone')}
                      inputProps={{
                        id: `${idPrefix}-vendor-party`,
                        className: 'min-h-11 text-xs',
                      }}
                      testId="work-order-vendor-party-combobox"
                    />
                  )}
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vendor-contact`} className="text-xs">
                  {t('vendorContactLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-vendor-contact`}
                  type="text"
                  maxLength={PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX}
                  disabled={vendorFieldsLocked}
                  value={draft.vendorContact}
                  placeholder={t('vendorContactPlaceholder')}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, vendorContact: e.target.value }))
                  }
                  className="min-h-11 text-xs"
                  data-testid="work-order-vendor-contact-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vendor-tax`} className="text-xs">
                  {t('vendorTaxCodeLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-vendor-tax`}
                  type="text"
                  maxLength={PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX}
                  disabled={vendorFieldsLocked}
                  value={draft.vendorTaxCode}
                  placeholder={t('vendorTaxCodePlaceholder')}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, vendorTaxCode: e.target.value }))
                  }
                  className="min-h-11 text-xs"
                  data-testid="work-order-vendor-tax-input"
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-title`} className="text-xs">
                  {t('titleLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-title`}
                  type="text"
                  maxLength={PROJECT_WORK_ORDER_TITLE_MAX}
                  value={draft.title}
                  placeholder={t('titlePlaceholder')}
                  aria-invalid={errKey === 'titleRequiredError' || undefined}
                  aria-describedby={errKey === 'titleRequiredError' ? errId : undefined}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, title: e.target.value }))}
                  className="min-h-11 text-xs"
                  data-testid="work-order-title-input"
                />
              </div>

              <div className="space-y-1 sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor={`${idPrefix}-scope`} className="text-xs">
                    {t('scopeLabel')}
                  </Label>
                  {scopeActionSlot?.({
                    title: draft.title,
                    vendorKind: draft.vendorKind,
                    vendorName: draft.vendorName,
                    taskId: draft.taskId,
                    milestoneId: draft.milestoneId,
                    dueOn: draft.dueOn,
                    agreedAmount: draft.agreedAmount,
                    currency: effectiveCurrency,
                    scopeMd: draft.scopeMd,
                    applyBrief: (markdown, suggestedTitle) =>
                      updateDraft((prev) => ({
                        ...prev,
                        scopeMd: markdown,
                        ...(suggestedTitle && prev.title.trim() === ''
                          ? { title: suggestedTitle }
                          : {}),
                      })),
                  })}
                </div>
                <Textarea
                  id={`${idPrefix}-scope`}
                  rows={4}
                  maxLength={PROJECT_WORK_ORDER_SCOPE_MD_MAX}
                  value={draft.scopeMd}
                  placeholder={t('scopePlaceholder')}
                  onChange={(e) => updateDraft((prev) => ({ ...prev, scopeMd: e.target.value }))}
                  className="text-xs"
                  data-testid="work-order-scope-input"
                />
              </div>

              {tasks.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-task`} className="text-xs">
                    {t('linkedTaskLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-task`}
                    value={draft.taskId}
                    onChange={(e) => updateDraft((prev) => ({ ...prev, taskId: e.target.value }))}
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="work-order-task-select"
                  >
                    <NativeSelectOption value="">{t('noneSelectedOption')}</NativeSelectOption>
                    {tasks.map((task) => (
                      <NativeSelectOption key={task.id} value={task.id}>
                        {taskTitleText(task)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              {milestones.length > 0 && (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-milestone`} className="text-xs">
                    {t('linkedMilestoneLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-milestone`}
                    value={draft.milestoneId}
                    onChange={(e) =>
                      updateDraft((prev) => ({ ...prev, milestoneId: e.target.value }))
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="work-order-milestone-select"
                  >
                    <NativeSelectOption value="">{t('noneSelectedOption')}</NativeSelectOption>
                    {milestones.map((m) => (
                      <NativeSelectOption key={m.id} value={m.id}>
                        {m.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              {(selectableBudgetLines.length > 0 || draft.budgetLineId !== '') && (
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-budget-line`} className="text-xs">
                    {t('budgetLineLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-budget-line`}
                    value={draft.budgetLineId}
                    onChange={(e) =>
                      updateDraft((prev) => ({ ...prev, budgetLineId: e.target.value }))
                    }
                    className="w-full text-xs [&>select]:min-h-11"
                    data-testid="work-order-budget-line-select"
                  >
                    <NativeSelectOption value="">{t('noneSelectedOption')}</NativeSelectOption>
                    {selectableBudgetLines.map((line) => (
                      <NativeSelectOption key={line.id} value={line.id}>
                        {line.code} - {line.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-amount`} className="text-xs">
                  {t('agreedAmountLabel', { currency: effectiveCurrency })}
                </Label>
                <Input
                  id={`${idPrefix}-amount`}
                  type="text"
                  inputMode="decimal"
                  value={draft.agreedAmount}
                  placeholder={t('agreedAmountPlaceholder')}
                  aria-invalid={errKey === 'amountInvalidError' || undefined}
                  aria-describedby={errKey === 'amountInvalidError' ? errId : undefined}
                  onChange={(e) =>
                    updateDraft((prev) => ({ ...prev, agreedAmount: e.target.value }))
                  }
                  className="min-h-11 text-xs tabular-nums"
                  data-testid="work-order-amount-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-vat`} className="text-xs">
                  {t('vatRateLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-vat`}
                  value={draft.vatRate}
                  onChange={(e) =>
                    updateDraft((prev) => ({
                      ...prev,
                      vatRate: e.target.value as ProjectWorkOrderVatRate,
                    }))
                  }
                  className="w-full text-xs [&>select]:min-h-11"
                  data-testid="work-order-vat-select"
                >
                  {PROJECT_WORK_ORDER_VAT_RATES.map((rate) => (
                    <NativeSelectOption key={rate} value={rate}>
                      {rate === 'KCT' ? t('vatKctOption') : rate}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-due`} className="text-xs">
                  {t('dueOnLabel')}
                </Label>
                <DateInput
                  id={`${idPrefix}-due`}
                  value={draft.dueOn}
                  inputClassName="min-h-11"
                  aria-invalid={errKey === 'dueDateInvalidError' || undefined}
                  aria-describedby={errKey === 'dueDateInvalidError' ? errId : undefined}
                  onChange={(nextDate) => updateDraft((prev) => ({ ...prev, dueOn: nextDate }))}
                  data-testid="work-order-due-input"
                />
              </div>

              {(!isEditing && !draft.asDraft) || canManageLink ? (
                <div className="space-y-1">
                  <Label htmlFor={`${idPrefix}-ttl`} className="text-xs">
                    {t('linkTtlDaysLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-ttl`}
                    type="number"
                    min={1}
                    max={PROJECT_WORK_ORDER_MAX_TTL_DAYS}
                    value={draft.linkTtlDays}
                    aria-invalid={errKey === 'ttlInvalidError' || undefined}
                    aria-describedby={errKey === 'ttlInvalidError' ? errId : undefined}
                    onChange={(e) =>
                      updateDraft((prev) => ({ ...prev, linkTtlDays: e.target.value }))
                    }
                    className="min-h-11 text-xs tabular-nums"
                    data-testid="work-order-ttl-input"
                  />
                </div>
              ) : null}
            </div>

            {!isEditing && (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={draft.asDraft}
                  onCheckedChange={(c) =>
                    updateDraft((prev) => ({ ...prev, asDraft: c === true }))
                  }
                  data-testid="work-order-as-draft-checkbox"
                />
                <span>{t('saveAsDraftLabel')}</span>
              </label>
            )}

            {showPitHint && (
              <Alert
                className="border-warning/40 bg-warning/10"
                data-testid="work-order-form-pit-hint"
              >
                <AlertTitle className="text-xs font-semibold text-warning">
                  {t('pitReminderTitle')}
                </AlertTitle>
                <AlertDescription className="text-xs text-foreground">
                  {t('pitReminderBody')}
                </AlertDescription>
              </Alert>
            )}

            {canManageLink && editingWorkOrder && (
              <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    {t('linkManagementTitle')}
                  </span>
                  <Badge variant={editingWorkOrder.hasActiveLink ? 'success' : 'outline'}>
                    {editingWorkOrder.hasActiveLink ? t('linkActiveBadge') : t('linkInactiveBadge')}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 text-xs md:min-h-9"
                    disabled={submitting}
                    onClick={() => setConfirmRotateOpen(true)}
                    data-testid="work-order-dialog-rotate-link-btn"
                  >
                    {t('rotateLinkBtn')}
                  </Button>
                  {editingWorkOrder.hasActiveLink && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 text-xs md:min-h-9"
                      disabled={submitting}
                      onClick={() => setConfirmRevokeOpen(true)}
                      data-testid="work-order-dialog-revoke-link-btn"
                    >
                      {t('revokeLinkBtn')}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 text-xs text-destructive hover:text-destructive md:min-h-9"
                    disabled={submitting}
                    onClick={() => setConfirmCancelOpen(true)}
                    data-testid="work-order-dialog-cancel-order-btn"
                  >
                    {t('cancelWorkOrderBtn')}
                  </Button>
                </div>
              </div>
            )}

            {errKey && (
              <p id={errId} role="alert" className="text-xs text-destructive">
                {t(`errors.${errKey}`)}
              </p>
            )}
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            <DialogFooter>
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
                loading={createMutation.isPending || updateMutation.isPending}
                disabled={submitting}
                data-testid="work-order-form-submit-btn"
              >
                {isEditing
                  ? updateMutation.isPending
                    ? t('savingBtn')
                    : t('saveChangesBtn')
                  : createMutation.isPending
                    ? t('creatingBtn')
                    : draft.asDraft
                      ? t('createDraftBtn')
                      : t('createAndIssueLinkBtn')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>

      {canManageLink && (
        <>
          <ConfirmDialog
            open={confirmRotateOpen}
            onOpenChange={setConfirmRotateOpen}
            title={t('rotateLinkConfirmTitle')}
            description={t('rotateLinkConfirmDesc')}
            confirm={t('rotateLinkBtn')}
            disabled={rotateMutation.isPending}
            onConfirm={handleRotateLink}
          />
          <ConfirmDialog
            open={confirmRevokeOpen}
            onOpenChange={setConfirmRevokeOpen}
            title={t('revokeLinkConfirmTitle')}
            description={t('revokeLinkConfirmDesc')}
            confirm={t('revokeLinkBtn')}
            destructive
            disabled={revokeMutation.isPending}
            onConfirm={handleRevokeLink}
          />
          <ConfirmDialog
            open={confirmCancelOpen}
            onOpenChange={setConfirmCancelOpen}
            title={t('cancelWorkOrderConfirmTitle')}
            description={t('cancelWorkOrderConfirmDesc')}
            confirm={t('cancelWorkOrderBtn')}
            destructive
            disabled={cancelMutation.isPending}
            onConfirm={handleCancelWorkOrder}
          />
        </>
      )}
    </>
  );
}

export function ProjectWorkOrderFormDialog(props: ProjectWorkOrderFormDialogProps) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && (
        <ProjectWorkOrderFormDialogContent
          onOpenChange={props.onOpenChange}
          projectId={props.projectId}
          projectCurrency={props.projectCurrency}
          financeEnabled={props.financeEnabled}
          tasks={props.tasks}
          budgetLines={props.budgetLines}
          editingWorkOrder={props.editingWorkOrder}
          onSaved={props.onSaved}
          scopeActionSlot={props.scopeActionSlot}
        />
      )}
    </Dialog>
  );
}
