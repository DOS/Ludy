// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 2 (#9733, Refs #9731): Lazy-mounted Milestone Acceptance, Finance Draft Proposal & Live Collection Drawer.
// Enforces #9293 lazy-mount (zero queries when closed), #9331/#9364 org & cache-epoch guards,
// manager-only access, clean Sign OFF / Finance OFF degradation, and >= 44px mobile touch targets.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_MILESTONE_INVOICE_REF_MAX,
  isGlobalPack,
  vietnamToday,
  type ProjectMilestone,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneLiveBillingStatusItem,
  type ProjectMilestoneLiveBillingStatusResult,
  type ProjectMilestoneVatRate,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { Decimal, defaultSalesVatRate, reducedRateApplies } from '@ludy/l10n-vn';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { MILESTONE_BILLING_STATUS_VARIANT, projectVatRateOptions } from '../../lib/projects.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import {
  ProjectAcceptanceSignHandoff,
  useFinanceAppEnabled,
  useSignAppEnabled,
  type ProjectAcceptanceCompletedTask,
} from '../project-acceptance-sign-handoff.tsx';
import { ErrorText } from '../ui.tsx';
import { ProjectPortalCashCsatVyDialog } from './project-portal-cash-csat-vy-dialog.tsx';

export interface MilestoneBillingDrawerProject {
  id: string;
  name: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  clientPartyId?: string | null | undefined;
  targetOn?: string | null | undefined;
}

export interface MilestoneBillingDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: MilestoneBillingDrawerProject;
  slug: string;
  milestone: ProjectMilestone | null;
  completedTasks: readonly ProjectAcceptanceCompletedTask[];
  canManage: boolean;
  signEnabled?: boolean;
  financeEnabled?: boolean;
  initialLiveStatus?: ProjectMilestoneLiveBillingStatusResult;
  onUpdated?: () => Promise<void>;
  onOpenManualBilling?: (milestone: ProjectMilestone) => void;
}

const SIGN_STATUS_BADGE_VARIANT: Record<string, 'secondary' | 'warning' | 'success' | 'destructive' | 'outline'> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'outline',
  expired: 'warning',
};

const DRAFT_STATE_BADGE_VARIANT: Record<string, 'secondary' | 'success' | 'destructive' | 'outline'> = {
  draft: 'secondary',
  issued: 'success',
  cancelled: 'destructive',
  replaced: 'outline',
  adjusted: 'outline',
};

const INTENT_STATUS_BADGE_VARIANT: Record<string, 'secondary' | 'warning' | 'success' | 'destructive' | 'outline'> = {
  pending: 'warning',
  partial: 'warning',
  paid: 'success',
  cancelled: 'destructive',
  expired: 'outline',
};

function resolveVatRateFromPayload(
  payload: Record<string, unknown> | null,
  fallbackDate: string,
): ProjectMilestoneVatRate {
  const raw = payload?.vatRate;
  if (raw === '8%' || raw === '10%' || raw === '0%' || raw === 'KCT') return raw;
  return defaultSalesVatRate(fallbackDate);
}

function hasPositiveRemainingAmount(milestone: ProjectMilestone): boolean {
  const target = milestone.billedAmount ?? milestone.billableAmount;
  if (!target) return false;
  try {
    const remaining = new Decimal(target).minus(new Decimal(milestone.collectedAmount ?? '0'));
    return remaining.gt(0);
  } catch {
    return false;
  }
}

function MilestoneBillingDrawerContent({
  onOpenChange,
  project,
  slug,
  milestone,
  completedTasks,
  canManage,
  signEnabled,
  financeEnabled,
  initialLiveStatus,
  onUpdated,
  onOpenManualBilling,
}: Omit<MilestoneBillingDrawerProps, 'open' | 'milestone'> & { milestone: ProjectMilestone }) {
  const t = useTranslations('projects');
  const ta = useTranslations('projects.acceptance');
  const tv = useTranslations('projects.portal.vyCashCsat');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const vatId = useId();
  const invoiceRefId = useId();

  const contextKey = `${slug}:${project.id}:${milestone.id}`;
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;

  const detectedSignEnabled = useSignAppEnabled(signEnabled === undefined);
  const detectedFinanceEnabled = useFinanceAppEnabled(financeEnabled === undefined);

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: canManage,
    retry: false,
    staleTime: 60_000,
  });
  const orgLocalizationPack =
    orgQuery.data?.slug === slug ? orgQuery.data.localizationPack : undefined;
  const isGlobalOrg = isGlobalPack(orgLocalizationPack);

  const liveQuery = useQuery({
    ...orpc.projects.milestones.liveBillingStatus.queryOptions({
      input: { projectId: project.id, milestoneIds: [milestone.id] },
    }),
    enabled: canManage && initialLiveStatus === undefined,
    retry: false,
  });

  const liveData = initialLiveStatus ?? liveQuery.data;
  const effectiveSignEnabled = signEnabled ?? liveData?.signEnabled ?? detectedSignEnabled;
  const effectiveFinanceEnabled = financeEnabled ?? liveData?.financeEnabled ?? detectedFinanceEnabled;

  const liveItem: ProjectMilestoneLiveBillingStatusItem | null =
    liveData?.items.find((item) => item.milestoneId === milestone.id) ?? null;

  const todayVn = vietnamToday();
  const [acceptanceOpen, setAcceptanceOpen] = useState(false);
  const [vyPaymentNudgeOpen, setVyPaymentNudgeOpen] = useState(false);
  const [vatRate, setVatRate] = useState<ProjectMilestoneVatRate>(() => defaultSalesVatRate(todayVn));
  const [invoiceRef, setInvoiceRef] = useState(milestone.invoiceRef ?? '');
  const [createPaymentIntent, setCreatePaymentIntent] = useState(false);

  useEffect(() => {
    setInvoiceRef(milestone.invoiceRef ?? '');
    setVatRate(defaultSalesVatRate(vietnamToday()));
    setCreatePaymentIntent(false);
    setAcceptanceOpen(false);
    setVyPaymentNudgeOpen(false);
  }, [slug, project.id, milestone.id, milestone.invoiceRef]);

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      onUpdated ? onUpdated() : Promise.resolve(),
    ]);
  };

  const requestProposal = useMutation(
    orpc.projects.milestones.requestBillingProposal.mutationOptions({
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
        await invalidateAll();
      },
    }),
  );

  const approveProposal = useMutation(
    orpc.projects.automations.proposalApprove.mutationOptions({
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
        await invalidateAll();
      },
    }),
  );

  const rejectProposal = useMutation(
    orpc.projects.automations.proposalReject.mutationOptions({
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
        await invalidateAll();
      },
    }),
  );

  const msBillingStatus: ProjectMilestoneBillingStatus = milestone.billingStatus ?? 'none';
  const msCurrency = milestone.billingCurrency ?? 'VND';
  const isArchived = project.status === 'archived' || milestone.status === 'archived';
  const isPrivate = project.visibility === 'private';

  const acceptanceEnvelopeId = liveItem?.acceptanceEnvelopeId ?? milestone.acceptanceEnvelopeId ?? null;
  const financeDraftId = liveItem?.financeDraftId ?? milestone.financeDraftId ?? null;
  const paymentIntentId = liveItem?.paymentIntentId ?? milestone.paymentIntentId ?? null;
  const pendingProposalId =
    liveItem !== null
      ? liveItem.pendingProposalId
      : msBillingStatus === 'invoice_proposed'
        ? (milestone.billingProposalId ?? null)
        : null;
  const pendingPayload = liveItem?.pendingProposalPayload ?? null;
  const certCode = liveItem?.signCertificateCode ?? milestone.acceptanceCertificateCode ?? null;

  const isInvoicedOrCollected =
    financeDraftId !== null ||
    msBillingStatus === 'invoiced' ||
    msBillingStatus === 'partially_collected' ||
    msBillingStatus === 'collected';

  const canCreateAcceptance =
    canManage &&
    !isArchived &&
    !isPrivate &&
    effectiveSignEnabled &&
    acceptanceEnvelopeId === null &&
    !isInvoicedOrCollected;

  const canRequestProposal =
    canManage &&
    !isArchived &&
    milestone.billableAmount !== null &&
    !isInvoicedOrCollected &&
    pendingProposalId === null;

  const canDraftVyPaymentNudge =
    canManage &&
    !isArchived &&
    (msBillingStatus === 'invoiced' || msBillingStatus === 'partially_collected') &&
    hasPositiveRemainingAmount(milestone);

  const canCreatePaymentIntentOption = effectiveFinanceEnabled && msCurrency === 'VND';
  const mutationError =
    requestProposal.error ?? approveProposal.error ?? rejectProposal.error ?? liveQuery.error;

  const handleRequestProposal = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canRequestProposal || requestProposal.isPending) return;
    const trimmedRef = invoiceRef.trim();
    requestProposal.mutate({
      projectId: project.id,
      milestoneId: milestone.id,
      vatRate,
      createPaymentIntent: canCreatePaymentIntentOption ? createPaymentIntent : false,
      clientPartyId: project.clientPartyId ?? null,
      ...(certCode ? { acceptanceCertificateCode: certCode } : {}),
      ...(trimmedRef ? { invoiceRef: trimmedRef } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const vatEnforcementApplies = effectiveFinanceEnabled && msCurrency === 'VND' && !isGlobalOrg;
  const pendingVatRate = resolveVatRateFromPayload(pendingPayload, todayVn);
  const pendingVatExpired =
    vatEnforcementApplies && pendingVatRate === '8%' && !reducedRateApplies(todayVn);
  const vatRateOptions = projectVatRateOptions(todayVn, vatRate, orgLocalizationPack);
  const selectedVatExpired =
    vatEnforcementApplies && vatRate === '8%' && !reducedRateApplies(todayVn);
  const pendingInvoiceRef =
    typeof pendingPayload?.invoiceRef === 'string' && pendingPayload.invoiceRef.trim() !== ''
      ? pendingPayload.invoiceRef.trim()
      : milestone.invoiceRef;
  const pendingCreateIntent = pendingPayload?.createPaymentIntent === true;

  const signStatusKey = liveItem?.signStatus;
  const signStatusLabel =
    signStatusKey &&
    (signStatusKey === 'draft' ||
      signStatusKey === 'sent' ||
      signStatusKey === 'in_progress' ||
      signStatusKey === 'completed' ||
      signStatusKey === 'declined' ||
      signStatusKey === 'voided' ||
      signStatusKey === 'expired')
      ? ta(`status.${signStatusKey}`)
      : signStatusKey;

  const draftStateKey = liveItem?.financeDraftState;
  const draftStateLabel =
    draftStateKey &&
    (draftStateKey === 'draft' ||
      draftStateKey === 'issued' ||
      draftStateKey === 'cancelled' ||
      draftStateKey === 'replaced' ||
      draftStateKey === 'adjusted')
      ? t(`softwareMeta.milestoneBillingDraftStates.${draftStateKey}`)
      : draftStateKey;

  const intentStatusKey = liveItem?.paymentIntentStatus;
  const intentStatusLabel =
    intentStatusKey &&
    (intentStatusKey === 'pending' ||
      intentStatusKey === 'partial' ||
      intentStatusKey === 'paid' ||
      intentStatusKey === 'cancelled' ||
      intentStatusKey === 'expired')
      ? t(`softwareMeta.milestoneBillingIntentStatuses.${intentStatusKey}`)
      : intentStatusKey;

  return (
    <>
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          closeLabel={tc('close')}
          className="sm:max-w-lg"
          data-testid="milestone-billing-drawer"
        >
          <SheetHeader>
            <SheetTitle>{t('softwareMeta.milestoneBillingDrawerTitle')}</SheetTitle>
            <SheetDescription>
              {t('softwareMeta.milestoneBillingDrawerDesc', { name: milestone.name })}
            </SheetDescription>
          </SheetHeader>

          <SheetBody className="space-y-4">
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            <section className="space-y-2 rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{milestone.name}</span>
                <Badge
                  variant={MILESTONE_BILLING_STATUS_VARIANT[msBillingStatus]}
                  data-testid="milestone-drawer-status-badge"
                >
                  {t(`softwareMeta.milestoneBillingStatuses.${msBillingStatus}`)}
                </Badge>
              </div>
              {milestone.billableAmount && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
                  <span className="font-medium text-foreground" data-testid="milestone-drawer-billable">
                    {formatDecimalMoney(milestone.billableAmount, locale)} {msCurrency}
                  </span>
                  {(milestone.billedAmount || milestone.collectedAmount) && (
                    <span>
                      {t('softwareMeta.milestoneBillingBilledCollected', {
                        billed: formatDecimalMoney(milestone.billedAmount ?? '0', locale),
                        collected: formatDecimalMoney(milestone.collectedAmount ?? '0', locale),
                        currency: msCurrency,
                      })}
                    </span>
                  )}
                </div>
              )}
              {milestone.invoiceRef && (
                <p className="text-xs text-muted-foreground" data-testid="milestone-drawer-invoice-ref">
                  {t('softwareMeta.milestoneBillingInvoiceRefPrefix', { ref: milestone.invoiceRef })}
                </p>
              )}
              {canDraftVyPaymentNudge && (
                <div className="pt-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 w-full"
                    data-testid="milestone-drawer-vy-payment-nudge-btn"
                    onClick={() => setVyPaymentNudgeOpen(true)}
                  >
                    {tv('modes.payment_nudge.triggerBtn')}
                  </Button>
                </div>
              )}
            </section>

            {/* Live cross-app eSign / Finance / Payment Collection badges */}
            <section className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
              <h3 className="text-sm font-medium text-foreground">
                {t('softwareMeta.milestoneBillingLiveSectionTitle')}
              </h3>

              {/* eSign acceptance block */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('softwareMeta.milestoneBillingSignBadgeLabel')}:
                  </span>
                  {acceptanceEnvelopeId && signStatusLabel ? (
                    <Badge
                      variant={SIGN_STATUS_BADGE_VARIANT[signStatusKey ?? ''] ?? 'secondary'}
                      data-testid="milestone-drawer-sign-badge"
                    >
                      {signStatusLabel}
                    </Badge>
                  ) : null}
                  {certCode && (
                    <span className="text-xs text-muted-foreground" data-testid="milestone-drawer-cert-code">
                      {t('softwareMeta.milestoneBillingCertCodeLabel', { code: certCode })}
                    </span>
                  )}
                </div>

                {acceptanceEnvelopeId && effectiveSignEnabled && slug && (
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: acceptanceEnvelopeId }}
                    className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 md:min-h-8' })}
                    data-testid="milestone-drawer-open-envelope"
                  >
                    {t('softwareMeta.milestoneBillingSignOpenEnvelope')}
                  </Link>
                )}
              </div>

              {canCreateAcceptance && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAcceptanceOpen(true)}
                  className="min-h-11 w-full md:min-h-9"
                  data-testid="milestone-drawer-create-acceptance-btn"
                >
                  {t('softwareMeta.milestoneBillingCreateAcceptanceBtn')}
                </Button>
              )}

              {isPrivate && (
                <p className="text-xs text-muted-foreground" data-testid="milestone-drawer-private-note">
                  {t('softwareMeta.milestoneBillingPrivateSignNote')}
                </p>
              )}
              {!isPrivate && !effectiveSignEnabled && (
                <p className="text-xs text-muted-foreground" data-testid="milestone-drawer-sign-off-note">
                  {t('softwareMeta.milestoneBillingSignOffNote')}
                </p>
              )}

              {/* Finance draft block */}
              {financeDraftId && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('softwareMeta.milestoneBillingFinanceBadgeLabel')}:
                    </span>
                    {draftStateLabel && (
                      <Badge
                        variant={DRAFT_STATE_BADGE_VARIANT[draftStateKey ?? ''] ?? 'secondary'}
                        data-testid="milestone-drawer-finance-badge"
                      >
                        {draftStateLabel}
                      </Badge>
                    )}
                    {liveItem?.financeDraftTotal && (
                      <span className="text-xs tabular-nums text-foreground">
                        {formatDecimalMoney(liveItem.financeDraftTotal, locale)} VND
                      </span>
                    )}
                  </div>
                  {effectiveFinanceEnabled && slug && (
                    <Link
                      to="/$slug/sales-invoices"
                      params={{ slug }}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 md:min-h-8' })}
                      data-testid="milestone-drawer-open-sales-invoices"
                    >
                      {t('softwareMeta.milestoneBillingOpenSalesInvoices')}
                    </Link>
                  )}
                </div>
              )}

              {/* Payment collection intent block */}
              {paymentIntentId && effectiveFinanceEnabled && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('softwareMeta.milestoneBillingCollectionBadgeLabel')}:
                    </span>
                    {intentStatusLabel && (
                      <Badge
                        variant={INTENT_STATUS_BADGE_VARIANT[intentStatusKey ?? ''] ?? 'secondary'}
                        data-testid="milestone-drawer-collection-badge"
                      >
                        {intentStatusLabel}
                      </Badge>
                    )}
                    {liveItem?.paymentIntentAmount && (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {t('softwareMeta.milestoneBillingCollectionProgress', {
                          paid: formatDecimalMoney(liveItem.paymentIntentPaidAmount ?? '0', locale),
                          total: formatDecimalMoney(liveItem.paymentIntentAmount, locale),
                        })}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {!effectiveFinanceEnabled && (
                <p className="text-xs text-muted-foreground" data-testid="milestone-drawer-finance-off-note">
                  {t('softwareMeta.milestoneBillingFinanceOffNote')}
                </p>
              )}
              {effectiveFinanceEnabled && msCurrency !== 'VND' && (
                <p className="text-xs text-muted-foreground" data-testid="milestone-drawer-non-vnd-note">
                  {t('softwareMeta.milestoneBillingNonVndNote', { currency: msCurrency })}
                </p>
              )}
            </section>

            {/* Pending proposal Approve / Reject card */}
            {pendingProposalId && canManage && !isArchived && (
              <section
                className="space-y-3 rounded-lg border border-dashed border-proposal bg-card p-3"
                data-testid="milestone-drawer-pending-proposal-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-medium text-foreground">
                    {t('softwareMeta.milestoneBillingProposalPendingTitle')}
                  </h3>
                  <Badge variant="proposal">{ta('proposalBadge')}</Badge>
                </div>

                <Alert>
                  <AlertDescription className="text-xs">
                    {t('softwareMeta.milestoneBillingProposalPendingHint')}
                  </AlertDescription>
                </Alert>

                {pendingVatExpired && (
                  <Alert variant="destructive" data-testid="milestone-drawer-pending-vat-warning">
                    <AlertDescription className="text-xs">
                      {t('softwareMeta.milestoneBillingVatReducedExpiredWarning', { date: todayVn })}
                    </AlertDescription>
                  </Alert>
                )}

                <dl className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <dt className="text-muted-foreground">{t('softwareMeta.milestoneBillingProposalVatLabel')}</dt>
                    <dd className="font-medium text-foreground">{pendingVatRate}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">{t('softwareMeta.milestoneBillingCollectionBadgeLabel')}</dt>
                    <dd className="font-medium text-foreground">
                      {pendingCreateIntent
                        ? t('softwareMeta.milestoneBillingProposalPaymentIntentYes')
                        : t('softwareMeta.milestoneBillingProposalPaymentIntentNo')}
                    </dd>
                  </div>
                  {pendingInvoiceRef && (
                    <div className="col-span-2">
                      <dt className="text-muted-foreground">
                        {t('softwareMeta.milestoneBillingProposalInvoiceRefLabel')}
                      </dt>
                      <dd className="font-medium text-foreground">{pendingInvoiceRef}</dd>
                    </div>
                  )}
                </dl>

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    loading={approveProposal.isPending}
                    disabled={approveProposal.isPending || rejectProposal.isPending}
                    onClick={() => {
                      approveProposal.mutate({
                        projectId: project.id,
                        proposalId: pendingProposalId,
                        idempotencyKey: crypto.randomUUID(),
                      });
                    }}
                    className="min-h-11 flex-1 md:min-h-9"
                    data-testid="milestone-drawer-approve-proposal-btn"
                  >
                    {t('softwareMeta.milestoneBillingProposalApproveBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    loading={rejectProposal.isPending}
                    disabled={approveProposal.isPending || rejectProposal.isPending}
                    onClick={() => {
                      rejectProposal.mutate({
                        projectId: project.id,
                        proposalId: pendingProposalId,
                        idempotencyKey: crypto.randomUUID(),
                      });
                    }}
                    className="min-h-11 md:min-h-9"
                    data-testid="milestone-drawer-reject-proposal-btn"
                  >
                    {t('softwareMeta.milestoneBillingProposalRejectBtn')}
                  </Button>
                </div>
              </section>
            )}

            {/* Request new billing proposal form */}
            {canRequestProposal && (
              <form
                onSubmit={handleRequestProposal}
                noValidate
                className="space-y-3 rounded-lg border border-border bg-card p-3"
                data-testid="milestone-drawer-request-proposal-form"
              >
                <h3 className="text-sm font-medium text-foreground">
                  {t('softwareMeta.milestoneBillingProposalSectionTitle')}
                </h3>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={vatId}>{t('softwareMeta.milestoneBillingProposalVatLabel')}</Label>
                    <NativeSelect
                      id={vatId}
                      value={vatRate}
                      aria-describedby={selectedVatExpired ? `${vatId}-warning` : undefined}
                      onChange={(e) => setVatRate(e.target.value as ProjectMilestoneVatRate)}
                      className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                      data-testid="milestone-drawer-vat-select"
                    >
                      {vatRateOptions.map((rate) => (
                        <NativeSelectOption key={rate} value={rate}>
                          {rate}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {selectedVatExpired && (
                      <p id={`${vatId}-warning`} className="text-xs text-destructive" data-testid="milestone-drawer-vat-warning">
                        {t('softwareMeta.milestoneBillingVatReducedExpiredWarning', { date: todayVn })}
                      </p>
                    )}
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={invoiceRefId}>
                      {t('softwareMeta.milestoneBillingProposalInvoiceRefLabel')}
                    </Label>
                    <Input
                      id={invoiceRefId}
                      maxLength={PROJECT_MILESTONE_INVOICE_REF_MAX}
                      placeholder={t('softwareMeta.milestoneBillingInvoiceRefPlaceholder')}
                      value={invoiceRef}
                      onChange={(e) => setInvoiceRef(e.target.value)}
                      className="min-h-11 md:min-h-9"
                      data-testid="milestone-drawer-proposal-ref-input"
                    />
                  </div>
                </div>

                {canCreatePaymentIntentOption && (
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
                    <Checkbox
                      checked={createPaymentIntent}
                      onCheckedChange={(checked) => setCreatePaymentIntent(checked === true)}
                      data-testid="milestone-drawer-create-intent-checkbox"
                    />
                    <span>{t('softwareMeta.milestoneBillingProposalCreateIntentLabel')}</span>
                  </label>
                )}

                <Button
                  type="submit"
                  loading={requestProposal.isPending}
                  disabled={requestProposal.isPending}
                  className="min-h-11 w-full md:min-h-9"
                  data-testid="milestone-drawer-request-proposal-btn"
                >
                  {t('softwareMeta.milestoneBillingProposalRequestBtn')}
                </Button>
              </form>
            )}
          </SheetBody>

          <SheetFooter>
            {onOpenManualBilling && canManage && !isArchived && milestone.billableAmount !== null && (
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenManualBilling(milestone)}
                className="min-h-11 md:min-h-9"
                data-testid="milestone-drawer-manual-update-btn"
              >
                {t('softwareMeta.milestoneBillingManualUpdateBtn')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="min-h-11 md:min-h-9"
            >
              {tc('close')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {vyPaymentNudgeOpen && canDraftVyPaymentNudge && (
        <ProjectPortalCashCsatVyDialog
          open
          onOpenChange={setVyPaymentNudgeOpen}
          slug={slug}
          projectId={project.id}
          mode="payment_nudge"
          milestoneId={milestone.id}
        />
      )}

      {acceptanceOpen && !isPrivate && effectiveSignEnabled && (
        <ProjectAcceptanceSignHandoff
          project={{ id: project.id, name: project.name, status: project.status }}
          milestone={{
            id: milestone.id,
            name: milestone.name,
            billableAmount: milestone.billableAmount
              ? formatDecimalMoney(milestone.billableAmount, locale)
              : null,
            billingCurrency: milestone.billingCurrency ?? null,
          }}
          completedTasks={completedTasks}
          canEdit={canManage}
          signEnabled={effectiveSignEnabled}
          financeEnabled={effectiveFinanceEnabled}
          open={acceptanceOpen}
          onOpenChange={setAcceptanceOpen}
          hideOpenButton={true}
          onCreated={() => {
            void invalidateAll();
          }}
        />
      )}
    </>
  );
}

/** Lazy-mounted wrapper (#9293): renders null and fires zero queries when closed. */
export function MilestoneBillingDrawer({
  open,
  milestone,
  ...rest
}: MilestoneBillingDrawerProps) {
  if (!open || !milestone) return null;
  return <MilestoneBillingDrawerContent milestone={milestone} {...rest} />;
}
