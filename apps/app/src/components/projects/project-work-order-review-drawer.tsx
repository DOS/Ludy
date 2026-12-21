// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36A Slice 2 (#11107): Subcontractor Work Order Review & Acceptance Drawer.
// Displays submission rounds (tainted external badge, safe https:// links, authenticated attachment downloads,
// bank info), Request Revision form, Accept & Record Cost form with explicit diff confirmation checkbox,
// deterministic Circular 111/2013 10% PIT reminder (08/CK-TNCN / TK 3335), Finance AP proposal handoff
// with graceful manual fallback, and optional auditPanelSlot for Slice 3 @Vy delivery auditor.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_WORK_ORDER_DECISION_NOTE_MAX,
  PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
  PROJECT_WORK_ORDER_VAT_RATES,
  isCalendarDate,
  type ProjectWorkOrderAcceptResult,
  type ProjectWorkOrderDetail,
  type ProjectWorkOrderStatus,
  type ProjectWorkOrderSubmissionItem,
  type ProjectWorkOrderVatRate,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { accountLabel, pickableAccounts, type ChartAccount } from '../../lib/accounts.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { fetchProjectWorkOrderAttachmentBlob, triggerBlobDownload } from '../../lib/attachments.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import {
  computeWorkOrderVatPreview,
  formatWorkOrderFileSize,
  isPitReminderRequired,
  isValidWorkOrderAmountInput,
  safeWorkOrderDeliverableUrl,
  workOrderAmountsDiffer,
  workOrderShareUrl,
} from '../../lib/project-work-orders.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX } from '../../lib/projects.ts';
import { createTimeEntryIdempotencyTracker, formatDecimalMoney } from '../../lib/projects-time.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { PartyCombobox } from '../party-combobox.tsx';
import { SafeRoadmapMarkdown } from '../roadmap-markdown.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

const FALLBACK_EXPENSE_ACCOUNTS: readonly ChartAccount[] = [
  { code: '154', name: 'Chi phí sản xuất, kinh doanh dở dang', parentCode: null, rootCode: '154', active: true, custom: false },
  { code: '6422', name: 'Chi phí quản lý doanh nghiệp', parentCode: '642', rootCode: '642', active: true, custom: false },
  { code: '6421', name: 'Chi phí bán hàng', parentCode: '642', rootCode: '642', active: true, custom: false },
  { code: '632', name: 'Giá vốn hàng bán', parentCode: null, rootCode: '632', active: true, custom: false },
];

export const WORK_ORDER_STATUS_BADGE_VARIANT: Readonly<
  Record<ProjectWorkOrderStatus, 'outline' | 'brand' | 'warning' | 'success' | 'destructive'>
> = {
  draft: 'outline',
  sent: 'brand',
  submitted: 'warning',
  revision_requested: 'warning',
  accepted: 'success',
  cancelled: 'destructive',
};

function todayLocalIsoDate(): string {
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ProjectWorkOrderAuditSlotContext {
  workOrder: ProjectWorkOrderDetail;
  latestSubmission: ProjectWorkOrderSubmissionItem | null;
  applyFeedbackNote: (note: string) => void;
}

export interface ProjectWorkOrderReviewDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  workOrderId: string | null;
  canManage: boolean;
  isArchived?: boolean | undefined;
  onMutated?: (() => void) | undefined;
  auditPanelSlot?: ((ctx: ProjectWorkOrderAuditSlotContext) => ReactNode) | undefined;
  initialDetail?: ProjectWorkOrderDetail | undefined;
}

interface AcceptDraftState {
  acceptedAmount: string;
  confirmDiff: boolean;
  vatRate: ProjectWorkOrderVatRate;
  deductibleVat: boolean;
  incurredOn: string;
  billable: boolean;
  decisionNote: string;
  createFinancePayableProposal: boolean;
  expenseAccount: string;
  vendorPartyId: string;
  createVendorPartyIfMissing: boolean;
  legalEntityId: string;
}

function initialAcceptDraft(detail: ProjectWorkOrderDetail): AcceptDraftState {
  return {
    acceptedAmount: detail.agreedAmount,
    confirmDiff: false,
    vatRate: detail.vatRate,
    deductibleVat: false,
    incurredOn: todayLocalIsoDate(),
    billable: false,
    decisionNote: '',
    createFinancePayableProposal: detail.financeEnabled && detail.currency === 'VND',
    expenseAccount: '154',
    vendorPartyId: detail.vendorPartyId ?? '',
    createVendorPartyIfMissing: detail.vendorPartyId === null,
    legalEntityId: '',
  };
}

function invalidateAfterWorkOrderChange(includeInbox = false) {
  void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
  void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
  if (includeInbox) {
    void queryClient.invalidateQueries({ queryKey: orpc.inbox.key() });
  }
}

function FinanceAcceptSelectors({
  idPrefix,
  expenseAccount,
  vendorPartyId,
  createVendorPartyIfMissing,
  legalEntityId,
  onChange,
}: {
  idPrefix: string;
  expenseAccount: string;
  vendorPartyId: string;
  createVendorPartyIfMissing: boolean;
  legalEntityId: string;
  onChange: (patch: Partial<AcceptDraftState>) => void;
}) {
  const t = useTranslations('projects.workOrders');

  const accountsQuery = useQuery({
    ...orpc.accounts.list.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });

  const entitiesQuery = useQuery({
    ...orpc.bookEntities.list.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });

  const allAccounts: readonly ChartAccount[] = accountsQuery.data ?? [];
  const expenseAccountChoices = useMemo(() => {
    if (allAccounts.length === 0) return pickableAccounts(FALLBACK_EXPENSE_ACCOUNTS, expenseAccount);
    const filtered = pickableAccounts(allAccounts, expenseAccount).filter(
      (a) =>
        (!a.code.startsWith('111') && !a.code.startsWith('112') && !a.code.startsWith('331')) ||
        a.code === expenseAccount,
    );
    return filtered.length > 0 ? filtered : pickableAccounts(FALLBACK_EXPENSE_ACCOUNTS, expenseAccount);
  }, [allAccounts, expenseAccount]);

  const entities = entitiesQuery.data ?? [];

  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="work-order-finance-ap-fields">
      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-expense-account`} className="text-xs">
          {t('acceptExpenseAccountLabel')}
        </Label>
        <NativeSelect
          id={`${idPrefix}-expense-account`}
          value={expenseAccount}
          onChange={(e) => onChange({ expenseAccount: e.target.value })}
          className="w-full text-xs [&>select]:min-h-11"
          data-testid="work-order-accept-expense-account"
        >
          {expenseAccountChoices.map((acct) => (
            <NativeSelectOption key={acct.code} value={acct.code}>
              {accountLabel(acct)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1">
        <Label htmlFor={`${idPrefix}-vendor-party`} className="text-xs">
          {t('acceptVendorPartyLabel')}
        </Label>
        <PartyCombobox
          value={vendorPartyId}
          onChange={(partyId) =>
            onChange({
              vendorPartyId: partyId,
              createVendorPartyIfMissing: partyId === '' ? createVendorPartyIfMissing : false,
            })
          }
          noneLabel={t('vendorPartyNone')}
          inputProps={{
            id: `${idPrefix}-vendor-party`,
            className: 'min-h-11 text-xs',
          }}
          testId="work-order-accept-vendor-party"
        />
      </div>

      {vendorPartyId.trim() === '' && (
        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
          <Checkbox
            checked={createVendorPartyIfMissing}
            onCheckedChange={(c) => onChange({ createVendorPartyIfMissing: c === true })}
            data-testid="work-order-accept-auto-party-checkbox"
          />
          <span>{t('acceptAutoCreateVendorPartyLabel')}</span>
        </label>
      )}

      {entities.length > 0 && (
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-legal-entity`} className="text-xs">
            {t('acceptLegalEntityLabel')}
          </Label>
          <NativeSelect
            id={`${idPrefix}-legal-entity`}
            value={legalEntityId}
            onChange={(e) => onChange({ legalEntityId: e.target.value })}
            className="w-full text-xs [&>select]:min-h-11"
            data-testid="work-order-accept-legal-entity"
          >
            <NativeSelectOption value="">{t('acceptLegalEntityDefault')}</NativeSelectOption>
            {entities.map((entity) => (
              <NativeSelectOption key={entity.id} value={entity.id}>
                {entity.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      <p className="text-xs text-muted-foreground">{t('acceptFinanceFallbackHint')}</p>
    </div>
  );
}

function ProjectWorkOrderReviewDrawerContent({
  onOpenChange,
  slug,
  projectId,
  workOrderId,
  canManage,
  isArchived = false,
  onMutated,
  auditPanelSlot,
  initialDetail,
}: Omit<ProjectWorkOrderReviewDrawerProps, 'open' | 'workOrderId'> & {
  workOrderId: string;
}) {
  const t = useTranslations('projects.workOrders');
  const common = useTranslations('common');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const resolvedSlug = slug ?? captureCurrentOrg() ?? '';
  const mountedRef = useRef(true);
  const acceptIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());
  const revisionIdempotencyRef = useRef(createTimeEntryIdempotencyTracker());

  const [revisionNote, setRevisionNote] = useState('');
  const [revisionError, setRevisionError] = useState<string | null>(null);
  const [acceptDraft, setAcceptDraft] = useState<AcceptDraftState | null>(null);
  const [acceptValidationError, setAcceptValidationError] = useState<string | null>(null);
  const [acceptResult, setAcceptResult] = useState<ProjectWorkOrderAcceptResult | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [rotatedLink, setRotatedLink] = useState<{ magicUrl: string; expiresAt: string | null } | null>(null);
  const [confirmRotateOpen, setConfirmRotateOpen] = useState(false);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const [confirmCancelOpen, setConfirmCancelOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const detailQuery = useQuery({
    ...orpc.projects.workOrders.get.queryOptions({
      input: { projectId, workOrderId },
    }),
    enabled: initialDetail === undefined && projectId !== '' && workOrderId !== '',
    retry: false,
  });

  const detail: ProjectWorkOrderDetail | null = initialDetail ?? detailQuery.data?.workOrder ?? null;
  const detailKey = detail ? `${detail.id}:${detail.status}:${detail.submissions[0]?.id ?? ''}` : '';

  useEffect(() => {
    if (!detail) return;
    acceptIdempotencyRef.current.rotate();
    revisionIdempotencyRef.current.rotate();
    setAcceptDraft(initialAcceptDraft(detail));
    setAcceptValidationError(null);
    setRevisionError(null);
  }, [detailKey]);

  const revisionMutation = useMutation(orpc.projects.workOrders.requestRevision.mutationOptions());
  const acceptMutation = useMutation(orpc.projects.workOrders.accept.mutationOptions());
  const rotateMutation = useMutation(orpc.projects.workOrders.rotateLink.mutationOptions());
  const revokeMutation = useMutation(orpc.projects.workOrders.revokeLink.mutationOptions());
  const cancelMutation = useMutation(orpc.projects.workOrders.cancel.mutationOptions());

  const effectiveCanManage = canManage && !isArchived;
  const latestSubmission = detail?.submissions[0] ?? null;
  const latestPendingSubmission =
    latestSubmission && latestSubmission.decision === 'pending' ? latestSubmission : null;

  const activeAcceptDraft = acceptDraft ?? (detail ? initialAcceptDraft(detail) : null);

  const claimedDiffersFromAccepted =
    latestPendingSubmission !== null &&
    activeAcceptDraft !== null &&
    workOrderAmountsDiffer(activeAcceptDraft.acceptedAmount, latestPendingSubmission.claimedAmount);

  const showPitReminder =
    detail !== null &&
    activeAcceptDraft !== null &&
    isPitReminderRequired(detail.vendorKind, detail.currency, activeAcceptDraft.acceptedAmount);

  const vatPreview =
    detail !== null && activeAcceptDraft !== null
      ? computeWorkOrderVatPreview(
          activeAcceptDraft.acceptedAmount,
          detail.currency,
          activeAcceptDraft.vatRate,
          activeAcceptDraft.deductibleVat,
        )
      : null;

  const updateAcceptDraft = (patch: Partial<AcceptDraftState>) => {
    acceptIdempotencyRef.current.rotate();
    setAcceptValidationError(null);
    setAcceptDraft((prev) => {
      const base = prev ?? (detail ? initialAcceptDraft(detail) : null);
      if (!base) return null;
      return { ...base, ...patch };
    });
  };

  const handleDownloadAttachment = async (attachmentId: string, filename: string) => {
    setDownloadingId(attachmentId);
    setDownloadError(null);
    try {
      const blob = await fetchProjectWorkOrderAttachmentBlob(attachmentId, resolvedSlug || undefined);
      triggerBlobDownload(blob, filename);
    } catch (err) {
      if (mountedRef.current) setDownloadError(errorMessage(err));
    } finally {
      if (mountedRef.current) setDownloadingId(null);
    }
  };

  const handleRequestRevision = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!detail || !effectiveCanManage || revisionMutation.isPending) return;
    const trimmed = revisionNote.trim();
    if (trimmed.length === 0) {
      setRevisionError(t('errors.revisionNoteRequiredError'));
      return;
    }
    setRevisionError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    revisionMutation.mutate(
      {
        projectId,
        workOrderId: detail.id,
        decisionNote: trimmed,
        idempotencyKey: revisionIdempotencyRef.current.current(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          revisionIdempotencyRef.current.rotate();
          invalidateAfterWorkOrderChange();
          onMutated?.();
          if (mountedRef.current) {
            setRevisionNote('');
            void detailQuery.refetch();
          }
        },
      },
    );
  };

  const handleAccept = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!detail || !activeAcceptDraft || !effectiveCanManage || acceptMutation.isPending) return;
    if (hasInvalidDate(event.currentTarget)) return;

    if (!isValidWorkOrderAmountInput(activeAcceptDraft.acceptedAmount)) {
      setAcceptValidationError(t('errors.amountInvalidError'));
      return;
    }
    if (claimedDiffersFromAccepted && !activeAcceptDraft.confirmDiff) {
      setAcceptValidationError(t('errors.confirmDiffRequiredError'));
      return;
    }
    if (!isCalendarDate(activeAcceptDraft.incurredOn.trim())) {
      setAcceptValidationError(t('errors.incurredDateInvalidError'));
      return;
    }

    setAcceptValidationError(null);
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    const canProposeFinance = detail.financeEnabled && detail.currency === 'VND';
    const wantFinance = canProposeFinance && activeAcceptDraft.createFinancePayableProposal;
    const trimmedNote = activeAcceptDraft.decisionNote.trim();
    const trimmedVendorParty = activeAcceptDraft.vendorPartyId.trim();
    const trimmedEntity = activeAcceptDraft.legalEntityId.trim();

    acceptMutation.mutate(
      {
        projectId,
        workOrderId: detail.id,
        acceptedAmount: activeAcceptDraft.acceptedAmount.trim(),
        vatRate: activeAcceptDraft.vatRate,
        deductibleVat:
          activeAcceptDraft.vatRate !== 'KCT' &&
          activeAcceptDraft.vatRate !== '0%' &&
          activeAcceptDraft.deductibleVat,
        incurredOn: activeAcceptDraft.incurredOn.trim(),
        billable: activeAcceptDraft.billable,
        ...(trimmedNote ? { decisionNote: trimmedNote } : {}),
        createFinancePayableProposal: wantFinance,
        ...(wantFinance ? { vendorPartyId: trimmedVendorParty || null } : {}),
        ...(wantFinance && !trimmedVendorParty
          ? { createVendorPartyIfMissing: activeAcceptDraft.createVendorPartyIfMissing }
          : {}),
        ...(wantFinance ? { expenseAccount: activeAcceptDraft.expenseAccount } : {}),
        ...(wantFinance && trimmedEntity ? { legalEntityId: trimmedEntity } : {}),
        idempotencyKey: acceptIdempotencyRef.current.current(),
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          acceptIdempotencyRef.current.rotate();
          invalidateAfterWorkOrderChange(res.financeProposalId !== null);
          onMutated?.();
          if (mountedRef.current) {
            setAcceptResult(res);
            void detailQuery.refetch();
          }
        },
      },
    );
  };

  const handleRotateLink = () => {
    if (!detail || !effectiveCanManage || rotateMutation.isPending) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    rotateMutation.mutate(
      {
        projectId,
        workOrderId: detail.id,
        linkTtlDays: PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS,
      },
      {
        onSuccess: (res) => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateAfterWorkOrderChange();
          onMutated?.();
          if (mountedRef.current) {
            setConfirmRotateOpen(false);
            setRotatedLink({
              magicUrl: res.magicUrl,
              expiresAt: res.workOrder.linkExpiresAt,
            });
            void detailQuery.refetch();
          }
        },
      },
    );
  };

  const handleRevokeLink = () => {
    if (!detail || !effectiveCanManage || revokeMutation.isPending) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    revokeMutation.mutate(
      {
        projectId,
        workOrderId: detail.id,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateAfterWorkOrderChange();
          onMutated?.();
          if (mountedRef.current) {
            setConfirmRevokeOpen(false);
            setRotatedLink(null);
            void detailQuery.refetch();
          }
        },
      },
    );
  };

  const handleCancelWorkOrder = () => {
    if (!detail || !effectiveCanManage || cancelMutation.isPending) return;
    const originEpoch = getCacheEpoch(queryClient);
    const originLiveOrg = captureCurrentOrg();
    cancelMutation.mutate(
      {
        projectId,
        workOrderId: detail.id,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          if (getCacheEpoch(queryClient) !== originEpoch || !isSameOrgContext(originLiveOrg)) return;
          invalidateAfterWorkOrderChange();
          onMutated?.();
          if (mountedRef.current) {
            setConfirmCancelOpen(false);
            setRotatedLink(null);
            void detailQuery.refetch();
          }
        },
      },
    );
  };

  const canAcceptStatus =
    detail !== null &&
    (detail.status === 'sent' ||
      detail.status === 'submitted' ||
      detail.status === 'revision_requested');
  const canManageLink =
    effectiveCanManage &&
    detail !== null &&
    detail.status !== 'accepted' &&
    detail.status !== 'cancelled';

  const fullRotatedUrl = rotatedLink
    ? workOrderShareUrl(
        typeof window !== 'undefined' ? window.location.origin : '',
        rotatedLink.magicUrl,
      )
    : '';

  const effectiveProposalId =
    acceptResult?.financeProposalId ??
    detail?.financeProposalLive?.latestProposalId ??
    detail?.financeProposalId ??
    null;

  return (
    <>
      <SheetContent
        closeLabel={common('close')}
        className="sm:max-w-xl"
        data-testid="work-order-review-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            {detail && (
              <>
                <Badge variant={WORK_ORDER_STATUS_BADGE_VARIANT[detail.status]} data-testid="work-order-drawer-status">
                  {t(`status.${detail.status}`)}
                </Badge>
                <Badge variant="outline">{t(`vendorKinds.${detail.vendorKind}`)}</Badge>
              </>
            )}
          </div>
          <SheetTitle>{detail ? detail.title : t('reviewDrawerTitle')}</SheetTitle>
          <SheetDescription>
            {detail
              ? `${detail.vendorName} · ${formatDecimalMoney(detail.agreedAmount, locale)} ${detail.currency}`
              : t('reviewDrawerLoading')}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {detailQuery.error && !detail && (
            <ErrorText>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{errorMessage(detailQuery.error)}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 text-xs md:min-h-8"
                  onClick={() => void detailQuery.refetch()}
                >
                  {t('retryBtn')}
                </Button>
              </div>
            </ErrorText>
          )}

          {detailQuery.isPending && !detail && <RowsSkeleton rows={4} />}

          {detail && (
            <>
              {/* Summary grid */}
              <dl className="grid grid-cols-2 gap-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                <div>
                  <dt className="text-muted-foreground">{t('vendorNameLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground">{detail.vendorName}</dd>
                  {detail.vendorContact && (
                    <dd className="text-muted-foreground">{detail.vendorContact}</dd>
                  )}
                  {detail.vendorTaxCode && (
                    <dd className="text-muted-foreground tabular-nums">
                      {t('taxCodePrefix', { code: detail.vendorTaxCode })}
                    </dd>
                  )}
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('agreedAmountShortLabel')}</dt>
                  <dd className="mt-0.5 font-semibold text-foreground tabular-nums">
                    {formatDecimalMoney(detail.agreedAmount, locale)} {detail.currency}
                  </dd>
                  <dd className="text-muted-foreground">
                    {t('vatBadge', { rate: detail.vatRate === 'KCT' ? t('vatKctShort') : detail.vatRate })}
                  </dd>
                  {detail.dueOn && (
                    <dd className="text-muted-foreground tabular-nums">
                      {t('dueOnBadge', { date: f.date(`${detail.dueOn}T00:00:00Z`) })}
                    </dd>
                  )}
                </div>
              </dl>

              {/* Rotated magic link copy-once banner */}
              {rotatedLink && (
                <div
                  className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
                  data-testid="work-order-drawer-rotated-link"
                >
                  <p className="text-xs font-semibold text-warning">{t('magicLinkOnceTitle')}</p>
                  <p className="text-xs text-foreground">{t('magicLinkOnceWarning')}</p>
                  <CopyField
                    value={fullRotatedUrl}
                    copyLabel={t('copyLinkBtn')}
                    copiedLabel={t('copiedLinkBtn')}
                    inputAriaLabel={t('magicLinkFieldLabel')}
                    inputTestId="work-order-drawer-magic-link-input"
                    inputClassName="min-h-11 text-xs"
                    buttonClassName="min-h-11"
                  />
                </div>
              )}

              {/* Link controls */}
              {canManageLink && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={detail.hasActiveLink ? 'success' : 'outline'}>
                      {detail.hasActiveLink ? t('linkActiveBadge') : t('linkInactiveBadge')}
                    </Badge>
                    {detail.linkExpiresAt && detail.hasActiveLink && (
                      <span className="text-muted-foreground">
                        {t('linkExpiresAtLabel', { date: f.dateTime(detail.linkExpiresAt) })}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 text-xs md:min-h-8"
                      onClick={() => setConfirmRotateOpen(true)}
                      data-testid="work-order-drawer-rotate-link-btn"
                    >
                      {t('rotateLinkBtn')}
                    </Button>
                    {detail.hasActiveLink && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 text-xs md:min-h-8"
                        onClick={() => setConfirmRevokeOpen(true)}
                        data-testid="work-order-drawer-revoke-link-btn"
                      >
                        {t('revokeLinkBtn')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 text-xs text-destructive hover:text-destructive md:min-h-8"
                      onClick={() => setConfirmCancelOpen(true)}
                      data-testid="work-order-drawer-cancel-btn"
                    >
                      {t('cancelWorkOrderBtn')}
                    </Button>
                  </div>
                </div>
              )}

              {(rotateMutation.error ?? revokeMutation.error ?? cancelMutation.error) != null && (
                <ErrorText>
                  {errorMessage(
                    rotateMutation.error ?? revokeMutation.error ?? cancelMutation.error,
                  )}
                </ErrorText>
              )}

              {/* Scope */}
              {detail.scopeMd && (
                <section className="space-y-1.5 rounded-lg border border-border p-3">
                  <h3 className="text-xs font-semibold text-foreground">{t('scopeSectionTitle')}</h3>
                  <div data-testid="work-order-drawer-scope">
                    <SafeRoadmapMarkdown markdown={detail.scopeMd} />
                  </div>
                </section>
              )}

              {/* Optional Slice 3 @Vy Delivery Auditor slot */}
              {auditPanelSlot?.({
                workOrder: detail,
                latestSubmission,
                applyFeedbackNote: (note) => setRevisionNote(note),
              })}

              {/* Acceptance success result or accepted summary */}
              {(acceptResult || detail.status === 'accepted') && (
                <section
                  className="space-y-2.5 rounded-lg border border-success/40 bg-success/10 p-3 text-xs"
                  data-testid="work-order-accepted-summary"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="success">{t('status.accepted')}</Badge>
                    {(acceptResult?.expenseId || detail.expenseId) && (
                      <Badge variant="outline" data-testid="work-order-linked-expense-badge">
                        {t('linkedExpenseBadge')}
                      </Badge>
                    )}
                    {(acceptResult?.payableStatus ?? detail.payableStatus) === 'proposal_pending' ? (
                      <Badge variant="proposal" data-testid="work-order-payable-proposal-badge">
                        {detail.financeProposalLive
                          ? t(`proposalStatuses.${detail.financeProposalLive.status}`)
                          : t('payableStatuses.proposal_pending')}
                      </Badge>
                    ) : (
                      <Badge variant="outline" data-testid="work-order-payable-manual-badge">
                        {t('payableStatuses.manual_recorded')}
                      </Badge>
                    )}
                  </div>

                  <div className="space-y-0.5 text-foreground tabular-nums">
                    <p>
                      {t('acceptedNetSummary', {
                        amount: formatDecimalMoney(
                          acceptResult?.netAmount ?? detail.acceptedAmount ?? detail.agreedAmount,
                          locale,
                        ),
                        currency: detail.currency,
                      })}
                    </p>
                    {(acceptResult?.vatAmount ?? detail.acceptedVatAmount) && (
                      <p className="text-muted-foreground">
                        {t('acceptedVatSummary', {
                          amount: formatDecimalMoney(
                            acceptResult?.vatAmount ?? detail.acceptedVatAmount ?? '0',
                            locale,
                          ),
                          currency: detail.currency,
                        })}
                      </p>
                    )}
                  </div>

                  {acceptResult?.financeFallbackReason && (
                    <p className="text-muted-foreground" data-testid="work-order-fallback-reason">
                      {t(`fallbackReasons.${acceptResult.financeFallbackReason}`)}
                    </p>
                  )}

                  {resolvedSlug !== '' && effectiveProposalId && (
                    <div>
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug: resolvedSlug, id: effectiveProposalId }}
                        className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4 md:min-h-0"
                        data-testid="work-order-inbox-proposal-link"
                      >
                        {t('openFinanceProposalLink')}
                      </Link>
                    </div>
                  )}

                  {(acceptResult?.pitReminderRequired ?? detail.pitReminderRequired) && (
                    <Alert className="border-warning/40 bg-card" data-testid="work-order-accepted-pit-reminder">
                      <AlertTitle className="text-xs font-semibold text-warning">
                        {t('pitReminderTitle')}
                      </AlertTitle>
                      <AlertDescription className="text-xs text-foreground">
                        {t('pitReminderBody')}
                      </AlertDescription>
                    </Alert>
                  )}
                </section>
              )}

              {/* Submission History */}
              <section className="space-y-2.5" data-testid="work-order-submissions-section">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('submissionsSectionTitle', { count: String(detail.submissions.length) })}
                  </h3>
                </div>

                {downloadError && <ErrorText>{downloadError}</ErrorText>}

                {detail.submissions.length === 0 ? (
                  <p className="rounded-lg border border-border bg-muted/15 p-3 text-xs text-muted-foreground">
                    {t('noSubmissionsHint')}
                  </p>
                ) : (
                  <ul className="space-y-3">
                    {detail.submissions.map((sub) => {
                      const differsFromAgreed = workOrderAmountsDiffer(
                        sub.claimedAmount,
                        detail.agreedAmount,
                      );
                      return (
                        <li
                          key={sub.id}
                          className="space-y-2 rounded-lg border border-border bg-card p-3 text-xs"
                          data-testid={`work-order-submission-round-${sub.roundNo}`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="secondary">
                                {t('roundBadge', { round: String(sub.roundNo) })}
                              </Badge>
                              <Badge
                                variant={
                                  sub.decision === 'accepted'
                                    ? 'success'
                                    : sub.decision === 'revision_requested'
                                      ? 'warning'
                                      : 'brand'
                                }
                              >
                                {t(`submissionDecisions.${sub.decision}`)}
                              </Badge>
                              <Badge
                                variant="warning"
                                data-testid={`work-order-tainted-badge-${sub.roundNo}`}
                              >
                                {t('taintedExternalBadge')}
                              </Badge>
                            </div>
                            <span className="text-muted-foreground tabular-nums">
                              {f.dateTime(sub.createdAt)}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span className="font-semibold text-foreground tabular-nums">
                              {t('claimedAmountInline', {
                                amount: formatDecimalMoney(sub.claimedAmount, locale),
                                currency: detail.currency,
                              })}
                            </span>
                            {differsFromAgreed && (
                              <Badge variant="warning" data-testid={`work-order-claimed-diff-badge-${sub.roundNo}`}>
                                {t('claimedDiffersFromAgreedBadge')}
                              </Badge>
                            )}
                            {sub.submitterName && (
                              <span className="text-muted-foreground">
                                {t('submitterNameInline', { name: sub.submitterName })}
                              </span>
                            )}
                            {sub.invoiceRef && (
                              <span className="text-muted-foreground">
                                {t('invoiceRefInline', { ref: sub.invoiceRef })}
                              </span>
                            )}
                          </div>

                          {sub.deliveryNote && (
                            <p className="whitespace-pre-wrap break-words rounded-md bg-muted/30 p-2 text-foreground">
                              {sub.deliveryNote}
                            </p>
                          )}

                          {sub.deliverableLinks.length > 0 && (
                            <div className="space-y-1">
                              <p className="font-medium text-muted-foreground">
                                {t('deliverableLinksTitle')}
                              </p>
                              <ul className="space-y-1">
                                {sub.deliverableLinks.map((link, idx) => {
                                  const safeHref = safeWorkOrderDeliverableUrl(link.url);
                                  if (!safeHref) return null;
                                  return (
                                    <li key={`${sub.id}-link-${idx}`}>
                                      <a
                                        href={safeHref}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex min-h-11 items-center break-all text-primary underline underline-offset-4 md:min-h-6"
                                        data-testid={`work-order-deliverable-link-${sub.roundNo}-${idx}`}
                                      >
                                        {link.label ? `${link.label} (${safeHref})` : safeHref}
                                      </a>
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          )}

                          {sub.attachments.length > 0 && (
                            <div className="space-y-1">
                              <p className="font-medium text-muted-foreground">
                                {t('attachmentsTitle')}
                              </p>
                              <ul className="space-y-1.5">
                                {sub.attachments.map((att) => (
                                  <li
                                    key={att.id}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/15 px-2.5 py-1.5"
                                  >
                                    <div className="min-w-0">
                                      <p className="truncate font-medium text-foreground">
                                        {att.filename}
                                      </p>
                                      <p className="text-muted-foreground tabular-nums">
                                        {formatWorkOrderFileSize(att.sizeBytes)}
                                      </p>
                                    </div>
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="min-h-11 text-xs md:min-h-8"
                                      loading={downloadingId === att.id}
                                      disabled={downloadingId !== null}
                                      onClick={() =>
                                        void handleDownloadAttachment(att.id, att.filename)
                                      }
                                      data-testid={`work-order-download-attachment-${att.id}`}
                                    >
                                      {t('downloadAttachmentBtn')}
                                    </Button>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {sub.bankInfo && (
                            <div
                              className="space-y-0.5 rounded-md border border-border/70 bg-muted/20 p-2"
                              data-testid={`work-order-bank-info-${sub.roundNo}`}
                            >
                              <p className="font-medium text-foreground">{t('bankInfoTitle')}</p>
                              <p className="text-muted-foreground">
                                {sub.bankInfo.bankName} · {sub.bankInfo.accountNumber} ·{' '}
                                {sub.bankInfo.accountHolder}
                                {sub.bankInfo.branch ? ` (${sub.bankInfo.branch})` : ''}
                              </p>
                            </div>
                          )}

                          {sub.decisionNote && (
                            <p className="rounded-md border border-border/70 bg-muted/15 p-2 text-muted-foreground">
                              <strong className="font-medium text-foreground">
                                {t('managerNotePrefix')}
                              </strong>{' '}
                              {sub.decisionNote}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* Request Revision Form (only when submitted) */}
              {effectiveCanManage && detail.status === 'submitted' && (
                <form
                  onSubmit={handleRequestRevision}
                  className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3"
                  data-testid="work-order-revision-form"
                >
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('requestRevisionSectionTitle')}
                  </h3>
                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-revision-note`} className="text-xs">
                      {t('revisionNoteLabel')}
                    </Label>
                    <Textarea
                      id={`${idPrefix}-revision-note`}
                      rows={3}
                      maxLength={PROJECT_WORK_ORDER_DECISION_NOTE_MAX}
                      value={revisionNote}
                      placeholder={t('revisionNotePlaceholder')}
                      onChange={(e) => {
                        revisionIdempotencyRef.current.rotate();
                        setRevisionError(null);
                        setRevisionNote(e.target.value);
                      }}
                      className="text-xs"
                      data-testid="work-order-revision-note-input"
                    />
                  </div>
                  {revisionError && (
                    <p role="alert" className="text-xs text-destructive">
                      {revisionError}
                    </p>
                  )}
                  {revisionMutation.error && (
                    <ErrorText>{errorMessage(revisionMutation.error)}</ErrorText>
                  )}
                  <Button
                    type="submit"
                    variant="outline"
                    className="min-h-11 text-xs"
                    loading={revisionMutation.isPending}
                    data-testid="work-order-revision-submit-btn"
                  >
                    {revisionMutation.isPending ? t('sendingRevisionBtn') : t('requestRevisionBtn')}
                  </Button>
                </form>
              )}

              {/* Accept & Record Cost Form */}
              {effectiveCanManage && canAcceptStatus && activeAcceptDraft && (
                <form
                  noValidate
                  onSubmit={handleAccept}
                  className="space-y-3 rounded-lg border border-border bg-card p-3"
                  data-testid="work-order-accept-form"
                >
                  <div className="space-y-0.5">
                    <h3 className="text-xs font-semibold text-foreground">
                      {t('acceptSectionTitle')}
                    </h3>
                    <p className="text-xs text-muted-foreground">{t('acceptSectionDesc')}</p>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-accepted-amount`} className="text-xs">
                        {t('acceptedAmountLabel', { currency: detail.currency })}
                      </Label>
                      <Input
                        id={`${idPrefix}-accepted-amount`}
                        type="text"
                        inputMode="decimal"
                        value={activeAcceptDraft.acceptedAmount}
                        onChange={(e) =>
                          updateAcceptDraft({
                            acceptedAmount: e.target.value,
                            confirmDiff: false,
                          })
                        }
                        className="min-h-11 text-xs tabular-nums"
                        data-testid="work-order-accept-amount-input"
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-accept-vat`} className="text-xs">
                        {t('vatRateLabel')}
                      </Label>
                      <NativeSelect
                        id={`${idPrefix}-accept-vat`}
                        value={activeAcceptDraft.vatRate}
                        onChange={(e) => {
                          const nextVat = e.target.value as ProjectWorkOrderVatRate;
                          updateAcceptDraft({
                            vatRate: nextVat,
                            ...(nextVat === 'KCT' || nextVat === '0%'
                              ? { deductibleVat: false }
                              : {}),
                          });
                        }}
                        className="w-full text-xs [&>select]:min-h-11"
                        data-testid="work-order-accept-vat-select"
                      >
                        {PROJECT_WORK_ORDER_VAT_RATES.map((rate) => (
                          <NativeSelectOption key={rate} value={rate}>
                            {rate === 'KCT' ? t('vatKctOption') : rate}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`${idPrefix}-incurred-on`} className="text-xs">
                        {t('incurredOnLabel')}
                      </Label>
                      <DateInput
                        id={`${idPrefix}-incurred-on`}
                        value={activeAcceptDraft.incurredOn}
                        inputClassName="min-h-11"
                        onChange={(nextDate) => updateAcceptDraft({ incurredOn: nextDate })}
                        data-testid="work-order-accept-incurred-input"
                      />
                    </div>

                    <div className="flex items-end">
                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                        <Checkbox
                          checked={activeAcceptDraft.billable}
                          onCheckedChange={(c) => updateAcceptDraft({ billable: c === true })}
                          data-testid="work-order-accept-billable-checkbox"
                        />
                        <span>{t('acceptBillableLabel')}</span>
                      </label>
                    </div>
                  </div>

                  {activeAcceptDraft.vatRate !== 'KCT' && activeAcceptDraft.vatRate !== '0%' && (
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={activeAcceptDraft.deductibleVat}
                        onCheckedChange={(c) => updateAcceptDraft({ deductibleVat: c === true })}
                        data-testid="work-order-accept-deductible-vat-checkbox"
                      />
                      <span>{t('acceptDeductibleVatLabel')}</span>
                    </label>
                  )}

                  {vatPreview?.ok && (
                    <div
                      className="rounded-md bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground tabular-nums"
                      data-testid="work-order-accept-vat-preview"
                    >
                      {t('acceptAmountPreview', {
                        net: formatDecimalMoney(vatPreview.net, locale),
                        vat: formatDecimalMoney(vatPreview.vat, locale),
                        gross: formatDecimalMoney(vatPreview.gross, locale),
                        expense: formatDecimalMoney(vatPreview.expenseAmount, locale),
                        currency: detail.currency,
                      })}
                    </div>
                  )}

                  {claimedDiffersFromAccepted && latestPendingSubmission && (
                    <Alert
                      className="border-warning/40 bg-warning/10"
                      data-testid="work-order-amount-diff-alert"
                    >
                      <AlertTitle className="text-xs font-semibold text-warning">
                        {t('amountDiffAlertTitle')}
                      </AlertTitle>
                      <AlertDescription className="space-y-2 text-xs text-foreground">
                        <p>
                          {t('amountDiffAlertBody', {
                            claimed: formatDecimalMoney(
                              latestPendingSubmission.claimedAmount,
                              locale,
                            ),
                            accepted: formatDecimalMoney(
                              activeAcceptDraft.acceptedAmount,
                              locale,
                            ),
                            currency: detail.currency,
                          })}
                        </p>
                        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 font-medium text-foreground">
                          <Checkbox
                            checked={activeAcceptDraft.confirmDiff}
                            onCheckedChange={(c) => updateAcceptDraft({ confirmDiff: c === true })}
                            data-testid="work-order-amount-diff-confirm-checkbox"
                          />
                          <span>{t('amountDiffConfirmCheckboxLabel')}</span>
                        </label>
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Deterministic Circular 111/2013 10% PIT Accounting Reminder */}
                  {showPitReminder && (
                    <Alert
                      className="border-warning/40 bg-warning/10"
                      data-testid="work-order-pit-reminder"
                    >
                      <AlertTitle className="text-xs font-semibold text-warning">
                        {t('pitReminderTitle')}
                      </AlertTitle>
                      <AlertDescription className="text-xs text-foreground">
                        {t('pitReminderBody')}
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Finance AP Proposal Toggle vs Manual Explanation */}
                  {detail.financeEnabled && detail.currency === 'VND' ? (
                    <div className="space-y-2">
                      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-foreground">
                        <Checkbox
                          checked={activeAcceptDraft.createFinancePayableProposal}
                          onCheckedChange={(c) =>
                            updateAcceptDraft({ createFinancePayableProposal: c === true })
                          }
                          data-testid="work-order-accept-finance-toggle"
                        />
                        <span>{t('acceptFinanceToggleLabel')}</span>
                      </label>

                      {activeAcceptDraft.createFinancePayableProposal ? (
                        <FinanceAcceptSelectors
                          idPrefix={idPrefix}
                          expenseAccount={activeAcceptDraft.expenseAccount}
                          vendorPartyId={activeAcceptDraft.vendorPartyId}
                          createVendorPartyIfMissing={activeAcceptDraft.createVendorPartyIfMissing}
                          legalEntityId={activeAcceptDraft.legalEntityId}
                          onChange={updateAcceptDraft}
                        />
                      ) : (
                        <p className="text-xs text-muted-foreground" data-testid="work-order-manual-opted-out-hint">
                          {t('acceptManualOptedOutHint')}
                        </p>
                      )}
                    </div>
                  ) : (
                    <Alert
                      className="border-border bg-muted/20"
                      data-testid="work-order-manual-recorded-alert"
                    >
                      <AlertDescription className="text-xs text-muted-foreground">
                        {!detail.financeEnabled
                          ? t('acceptFinanceOffHint')
                          : t('acceptNonVndHint', { currency: detail.currency })}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="space-y-1">
                    <Label htmlFor={`${idPrefix}-accept-note`} className="text-xs">
                      {t('acceptNoteLabel')}
                    </Label>
                    <Textarea
                      id={`${idPrefix}-accept-note`}
                      rows={2}
                      maxLength={PROJECT_WORK_ORDER_DECISION_NOTE_MAX}
                      value={activeAcceptDraft.decisionNote}
                      placeholder={t('acceptNotePlaceholder')}
                      onChange={(e) => updateAcceptDraft({ decisionNote: e.target.value })}
                      className="text-xs"
                      data-testid="work-order-accept-note-input"
                    />
                  </div>

                  {acceptValidationError && (
                    <p role="alert" className="text-xs text-destructive" data-testid="work-order-accept-validation-error">
                      {acceptValidationError}
                    </p>
                  )}
                  {acceptMutation.error && (
                    <ErrorText>{errorMessage(acceptMutation.error)}</ErrorText>
                  )}

                  <Button
                    type="submit"
                    className="min-h-11 w-full text-xs"
                    loading={acceptMutation.isPending}
                    data-testid="work-order-accept-submit-btn"
                  >
                    {acceptMutation.isPending ? t('acceptingBtn') : t('acceptAndRecordCostBtn')}
                  </Button>
                </form>
              )}
            </>
          )}
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {t('closeBtn')}
          </Button>
        </SheetFooter>
      </SheetContent>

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

export function ProjectWorkOrderReviewDrawer(props: ProjectWorkOrderReviewDrawerProps) {
  return (
    <Sheet open={props.open && props.workOrderId !== null} onOpenChange={props.onOpenChange}>
      {props.open && props.workOrderId !== null && (
        <ProjectWorkOrderReviewDrawerContent
          key={props.workOrderId}
          onOpenChange={props.onOpenChange}
          slug={props.slug}
          projectId={props.projectId}
          workOrderId={props.workOrderId}
          canManage={props.canManage}
          isArchived={props.isArchived}
          onMutated={props.onMutated}
          auditPanelSlot={props.auditPanelSlot}
          initialDetail={props.initialDetail}
        />
      )}
    </Sheet>
  );
}
