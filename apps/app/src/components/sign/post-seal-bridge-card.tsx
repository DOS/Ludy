// SPDX-License-Identifier: AGPL-3.0-only
// Post-seal Contract-to-Cash bridge card on sealed non-confidential eSign envelopes (#5964 Slice 7c-1).
// All cross-module transitions (Ludy Ke toan invoice drafts, Ludy CRM quote accept and deal stage updates)
// are explicit human clicks gated by installedModules(). AI coworker Vy (sign.post_seal_draft) is read-only
// and optional; the deterministic workflow works identically with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamToday,
  type Deal,
  type PipelineStage,
  type Quote,
  type SalesOrder,
  type SalesOrderHandoff,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toUnits } from '../../lib/decimal.ts';
import { ApiError } from '../../lib/errors.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { invoiceInput, invoicePlan } from '../../lib/order-handoff.ts';
import { buildSalesInvoiceEnvelopeSearch } from '../../lib/project-acceptance-pdf.ts';
import {
  signApi,
  type SignEnvelopeDepositRecordContract,
  type SignEnvelopeObligationRecordContract,
  type SignKycAttachmentSlotContract,
  type SignPostSealDraftResult,
} from '../../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { isDraftSignEnvelopeStale } from '../quote-sign-handoff.tsx';
import { ErrorText } from '../ui.tsx';

export interface PostSealBridgeCardProps {
  slug: string;
  envelope: {
    id: string;
    title: string;
    status: string;
    sealStatus: string | null;
    certificateCode?: string | null;
    sourceKind: string;
    sourceId: string | null;
    createdAt: string;
  };
  deposit: SignEnvelopeDepositRecordContract | null;
  canEdit: boolean;
}

export function canShowPostSealBridge(envelope: {
  status: string;
  sealStatus: string | null;
  sourceKind: string;
}): boolean {
  return (
    envelope.status === 'completed' &&
    envelope.sealStatus === 'sealed' &&
    envelope.sourceKind !== 'hr_contract' &&
    envelope.sourceKind !== 'meeting_minutes'
  );
}

export function findWonPipelineStage(stages: readonly PipelineStage[] | undefined): PipelineStage | null {
  if (!stages || stages.length === 0) return null;
  const wonStages = stages.filter((stage) => stage.kind === 'won').sort((a, b) => a.position - b.position);
  return wonStages[0] ?? null;
}

export function areSameMoneyAmounts(a: string, b: string): boolean {
  try {
    return toUnits(a) === toUnits(b);
  } catch {
    return a.trim() === b.trim();
  }
}

export function isPositiveMoneyAmount(value: string | null | undefined): boolean {
  if (!value || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return false;
  try {
    return toUnits(value.trim()) > 0n;
  } catch {
    return false;
  }
}

export function resolvePostSealCounterparty(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems: readonly SignKycAttachmentSlotContract[];
  quote: Quote | null;
  order: SalesOrder | null;
}): { buyerName: string | null; buyerTaxCode: string | null } {
  const crmBuyerName =
    input.order?.buyer?.name?.trim() ||
    input.order?.buyerName?.trim() ||
    input.quote?.buyer?.name?.trim() ||
    input.quote?.partyName?.trim() ||
    null;
  const crmTaxCode = input.order?.buyer?.taxCode?.trim() || input.quote?.buyer?.taxCode?.trim() || null;

  const matchedKyc = input.kycItems.find((item) => item.check?.status === 'matched') ?? null;
  const obligationName = input.obligation?.counterpartyName?.trim() || null;
  const kycName = matchedKyc?.check?.findings.expectedEntityName?.trim() || null;
  const buyerName = crmBuyerName || obligationName || kycName || null;

  let kycTaxCode: string | null = null;
  if (matchedKyc?.check) {
    const kycEntity = matchedKyc.check.findings.expectedEntityName?.trim() ?? null;
    const namesCompatible = !buyerName || !kycEntity || kycEntity.toLowerCase() === buyerName.toLowerCase();
    if (namesCompatible) {
      kycTaxCode =
        matchedKyc.check.findings.expectedTaxCode?.trim() ||
        matchedKyc.check.findings.extractedTaxCodes[0]?.trim() ||
        null;
    }
  }

  const buyerTaxCode = crmTaxCode || kycTaxCode || null;
  return {
    buyerName: buyerName && buyerName.length > 0 ? buyerName : null,
    buyerTaxCode: buyerTaxCode && buyerTaxCode.length > 0 ? buyerTaxCode : null,
  };
}

export function resolvePostSealInvoiceAmount(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  quote: Quote | null;
  order: SalesOrder | null;
}): string | null {
  if (input.obligation?.contractValue && input.obligation.currency === 'VND') {
    return input.obligation.contractValue;
  }
  if (input.order?.total) return input.order.total;
  if (input.quote?.total) return input.quote.total;
  return null;
}

export function resolveSalesInvoicePrefillPricing(input: {
  quote: Quote | null;
}): { amount: string | null; vatRate: string | null } {
  if (!input.quote) return { amount: null, vatRate: null };
  const itemLines = input.quote.lines.filter((line) => line.kind === 'item');
  if (itemLines.length === 0) return { amount: null, vatRate: null };
  const distinctRates = new Set(itemLines.map((line) => line.vatRate?.trim() ?? ''));
  if (distinctRates.size !== 1) return { amount: null, vatRate: null };
  const singleRate = itemLines[0]?.vatRate?.trim() ?? '';
  if (!singleRate || !isPositiveMoneyAmount(input.quote.subtotal)) {
    return { amount: null, vatRate: null };
  }
  return { amount: input.quote.subtotal, vatRate: singleRate };
}

function errorCodeOf(error: unknown): string | null {
  if (error instanceof ApiError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function errorStatusOf(error: unknown): number | null {
  if (error instanceof ApiError) return error.status;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function isOrderAlreadyInvoicedError(error: unknown): boolean {
  return errorCodeOf(error) === 'ORDER_LINE_ALREADY_INVOICED';
}

function isDefinitiveClientRefusal(error: unknown): boolean {
  if (isOrderAlreadyInvoicedError(error)) return true;
  const status = errorStatusOf(error);
  if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
    return true;
  }
  const code = errorCodeOf(error);
  return code === 'ORDER_NOTHING_TO_INVOICE' || code === 'ORDER_LINE_DISCOUNTED' || code === 'CONFLICT';
}

function keyForPayload(prev: { payload: string; key: string } | null, payload: string): { payload: string; key: string } {
  return prev !== null && prev.payload === payload ? prev : { payload, key: crypto.randomUUID() };
}

function safeInstalledModules(): string[] {
  try {
    const mods = installedModules();
    return Array.isArray(mods) ? mods : [];
  } catch {
    return [];
  }
}

export function PostSealBridgeCard({ slug, envelope, deposit, canEdit }: PostSealBridgeCardProps) {
  const t = useTranslations('sign.postSealBridge');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();
  useModulesVersion();

  const eligible = canShowPostSealBridge(envelope);
  const modules = eligible ? safeInstalledModules() : [];
  const hasFinance = modules.includes('finance');
  const hasCrm = modules.includes('crm');
  const isCrmLinked = envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order';

  const [aiDraft, setAiDraft] = useState<SignPostSealDraftResult | null>(null);
  const [syncDealAmount, setSyncDealAmount] = useState(true);
  const [acceptedOrder, setAcceptedOrder] = useState<{ id: string; number: string | null } | null>(null);
  const [invoiceNotice, setInvoiceNotice] = useState<{
    kind: 'created' | 'already_invoiced' | 'nothing_to_invoice';
    skippedLines: number[];
  } | null>(null);
  const [dealSyncNotice, setDealSyncNotice] = useState<'moved_only_sync_failed' | null>(null);
  const orderAttemptRef = useRef<{ payload: string; key: string } | null>(null);
  const orderSentRef = useRef<{ handoff: SalesOrderHandoff; lineNos?: number[] } | null>(null);

  const obligationQuery = useQuery({
    queryKey: ['sign', 'obligation', envelope.id],
    queryFn: () => signApi.getObligation(envelope.id),
    enabled: eligible,
  });

  const kycQuery = useQuery({
    queryKey: ['sign', 'post-seal-kyc', envelope.id],
    queryFn: () => signApi.listKycChecks(envelope.id),
    enabled: eligible,
  });

  const quoteQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: envelope.sourceId ?? '' } }),
    enabled: eligible && hasCrm && envelope.sourceKind === 'crm_quote' && Boolean(envelope.sourceId),
    retry: false,
  });

  const directOrderQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId: envelope.sourceId ?? '' } }),
    enabled: eligible && hasCrm && envelope.sourceKind === 'crm_order' && Boolean(envelope.sourceId),
    retry: false,
  });

  const dealId = quoteQuery.data?.dealId ?? directOrderQuery.data?.dealId ?? null;

  const dealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: dealId ?? '' } }),
    enabled: eligible && hasCrm && Boolean(dealId),
    retry: false,
  });

  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: eligible && hasCrm && Boolean(dealId),
    retry: false,
  });

  const dealOrdersQuery = useQuery({
    ...orpc.crm.salesOrders.byDeal.queryOptions({ input: { dealId: dealId ?? '' } }),
    enabled:
      eligible &&
      hasCrm &&
      envelope.sourceKind === 'crm_quote' &&
      Boolean(dealId) &&
      quoteQuery.data?.status === 'accepted',
    retry: false,
  });

  const linkedOrderSummary: SalesOrderSummary | null = useMemo(() => {
    if (directOrderQuery.data) return directOrderQuery.data;
    const quoteData = quoteQuery.data;
    if (!quoteData || !dealOrdersQuery.data) return null;
    return dealOrdersQuery.data.find((order) => order.quoteId === quoteData.id && order.status === 'confirmed') ?? null;
  }, [directOrderQuery.data, quoteQuery.data, dealOrdersQuery.data]);

  const linkedConfirmedOrderId =
    acceptedOrder?.id ?? (linkedOrderSummary && linkedOrderSummary.status === 'confirmed' ? linkedOrderSummary.id : null);

  const obligation = obligationQuery.data?.obligation ?? null;
  const kycItems = kycQuery.data?.items ?? [];
  const quote = quoteQuery.data ?? null;
  const order = directOrderQuery.data ?? null;
  const deal: Deal | null = dealQuery.data ?? null;
  const wonStage = findWonPipelineStage(stagesQuery.data);

  const quoteIsStale = Boolean(
    quote &&
      isDraftSignEnvelopeStale(quote, {
        status: envelope.status as SignEnvelopeStatus,
        createdAt: envelope.createdAt,
      }),
  );

  const { buyerName, buyerTaxCode } = resolvePostSealCounterparty({
    obligation,
    kycItems,
    quote,
    order,
  });
  const contractAmount = resolvePostSealInvoiceAmount({
    obligation,
    quote,
    order,
  });
  const prefillPricing = resolveSalesInvoicePrefillPricing({ quote });

  const vyDraftMutation = useMutation({
    mutationFn: () => signApi.draftPostSealSummary(envelope.id, locale),
    onSuccess: (res) => {
      setAiDraft(res);
      if (res.proposedByAi) {
        toast(t('vyDraftReadyToast'));
      }
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const orderInvoiceMutation = useMutation({
    mutationFn: async (orderId: string) => {
      if (orderSentRef.current !== null && orderAttemptRef.current !== null) {
        const draft = await client.einvoice.drafts.fromOrder({
          ...orderSentRef.current,
          idempotencyKey: orderAttemptRef.current.key,
        });
        return { draft, skipped: invoicePlan(orderSentRef.current.handoff.lines).skipped };
      }
      const handoff = await client.crm.salesOrders.handoff({ orderId });
      const fresh = await client.einvoice.drafts.orderLines({ orderIds: [orderId] }).catch(() => null);
      const heldNow = new Set((fresh?.orders.find((o) => o.orderId === orderId)?.lines ?? []).map((l) => l.lineNo));
      const input = invoiceInput(handoff, heldNow);
      if (input === null) {
        throw new ApiError(heldNow.size > 0 ? 'ORDER_LINE_ALREADY_INVOICED' : 'ORDER_NOTHING_TO_INVOICE', 409, null);
      }
      orderAttemptRef.current = keyForPayload(orderAttemptRef.current, JSON.stringify(input));
      orderSentRef.current = input;
      const draft = await client.einvoice.drafts.fromOrder({
        ...input,
        idempotencyKey: orderAttemptRef.current.key,
      });
      return { draft, skipped: invoicePlan(handoff.lines, heldNow).skipped };
    },
    onSuccess: (res) => {
      orderAttemptRef.current = null;
      orderSentRef.current = null;
      setInvoiceNotice({ kind: 'created', skippedLines: res.skipped });
      toast(t('invoiceFromOrderToast'));
      void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
    },
    onError: (err) => {
      const code = errorCodeOf(err);
      if (isOrderAlreadyInvoicedError(err)) {
        orderAttemptRef.current = null;
        orderSentRef.current = null;
        setInvoiceNotice({ kind: 'already_invoiced', skippedLines: [] });
        toast(t('orderAlreadyInvoicedToast'));
      } else if (code === 'ORDER_NOTHING_TO_INVOICE' || code === 'ORDER_LINE_DISCOUNTED') {
        orderAttemptRef.current = null;
        orderSentRef.current = null;
        setInvoiceNotice({ kind: 'nothing_to_invoice', skippedLines: [] });
        toast(t('orderNothingToInvoiceToast'));
      } else {
        if (isDefinitiveClientRefusal(err)) {
          orderAttemptRef.current = null;
          orderSentRef.current = null;
        }
        toast(errorMessage(err), 'error');
      }
      void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
    },
  });

  const acceptQuoteMutation = useMutation({
    mutationFn: async () => {
      if (!quote) throw new Error('Quote is not loaded');
      if (quoteIsStale) throw new ApiError('SIGN_ENVELOPE_STALE', 409, t('quoteStaleWarning'));
      return client.crm.quotes.accept({
        quoteId: quote.id,
        version: quote.version,
        acceptedOn: vietnamToday(),
      });
    },
    onSuccess: async (res) => {
      if (res.orderId) {
        setAcceptedOrder({ id: res.orderId, number: res.orderNumber });
      }
      toast(t('quoteAcceptedToast', { orderNumber: res.orderNumber ?? '' }));
      await queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const targetDealAmount = order?.total ?? quote?.total ?? contractAmount ?? null;
  const shouldOfferAmountSync = Boolean(
    deal &&
      targetDealAmount &&
      isPositiveMoneyAmount(targetDealAmount) &&
      !areSameMoneyAmounts(targetDealAmount, deal.amount),
  );

  const winDealMutation = useMutation({
    mutationFn: async () => {
      if (!deal || !wonStage) throw new Error('Deal or won stage unavailable');
      setDealSyncNotice(null);
      const moved = await client.crm.deals.move({
        dealId: deal.id,
        version: deal.version,
        stageId: wonStage.id,
      });
      await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
      if (
        syncDealAmount &&
        targetDealAmount &&
        isPositiveMoneyAmount(targetDealAmount) &&
        !areSameMoneyAmounts(targetDealAmount, moved.amount)
      ) {
        try {
          await client.crm.deals.update({
            dealId: moved.id,
            version: moved.version,
            partyId: moved.partyId,
            title: moved.title,
            amount: targetDealAmount,
            expectedClose: moved.expectedClose,
            ownerUserId: moved.ownerUserId,
          });
          await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
        } catch (syncErr) {
          setDealSyncNotice('moved_only_sync_failed');
          return { moved, syncFailed: syncErr };
        }
      }
      return { moved, syncFailed: null };
    },
    onSuccess: (res) => {
      if (res.syncFailed) {
        toast(t('moveSucceededSyncFailedToast'), 'error');
      } else {
        toast(t('dealWonToast'));
      }
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const syncDealAmountMutation = useMutation({
    mutationFn: async () => {
      if (!deal || !targetDealAmount || !isPositiveMoneyAmount(targetDealAmount)) {
        throw new Error('Target deal amount unavailable');
      }
      const updated = await client.crm.deals.update({
        dealId: deal.id,
        version: deal.version,
        partyId: deal.partyId,
        title: deal.title,
        amount: targetDealAmount,
        expectedClose: deal.expectedClose,
        ownerUserId: deal.ownerUserId,
      });
      setDealSyncNotice(null);
      return updated;
    },
    onSuccess: async () => {
      toast(t('dealAmountSyncedToast'));
      await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  if (!eligible || (!hasFinance && !(hasCrm && isCrmLinked))) {
    return null;
  }

  // Order-backed envelopes MUST route strictly through einvoice.drafts.fromOrder (never bypass line deduplication with free-form /sales-invoices).
  const requiresOrderHandoff =
    envelope.sourceKind === 'crm_order' ||
    (envelope.sourceKind === 'crm_quote' && quote?.status === 'accepted');

  // A CRM-linked envelope whose CRM module is now off cannot load its source quote or order, so the
  // invoice action stays blocked (never a free-form /sales-invoices prefill that skips order dedup).
  const crmSourceUnavailable = isCrmLinked && !hasCrm;

  const sourceStateLoadingOrMissing =
    crmSourceUnavailable ||
    (envelope.sourceKind === 'crm_order' &&
      (directOrderQuery.isPending || directOrderQuery.isError || !linkedConfirmedOrderId)) ||
    (envelope.sourceKind === 'crm_quote' &&
      (quoteQuery.isPending ||
        quoteQuery.isError ||
        (quote?.status === 'accepted' && (dealOrdersQuery.isPending || dealOrdersQuery.isError || !linkedConfirmedOrderId))));

  const handleOpenInvoicePrefill = () => {
    if (linkedConfirmedOrderId) {
      orderInvoiceMutation.mutate(linkedConfirmedOrderId);
      return;
    }
    if (requiresOrderHandoff || sourceStateLoadingOrMissing) {
      return;
    }
    void navigate({
      to: '/o/$slug/sales-invoices',
      params: { slug },
      search: buildSalesInvoiceEnvelopeSearch({
        title: envelope.title,
        envelopeId: envelope.id,
        certificateCode: envelope.certificateCode ?? null,
        depositMemoToken: deposit?.memoToken ?? null,
        amount: prefillPricing.amount,
        vatRate: prefillPricing.vatRate,
        buyerName,
        buyerTaxCode,
        sourceKind: envelope.sourceKind,
        descriptionOverride: aiDraft?.invoiceDescription ?? null,
      }),
    });
  };

  const canAcceptQuote = Boolean(
    hasCrm && canEdit && quote && quote.status === 'sent' && !quote.expired && !acceptedOrder && !quoteIsStale,
  );
  const canWinDeal = Boolean(hasCrm && canEdit && deal && deal.stageKind === 'open' && wonStage);
  const canRetryAmountSync = Boolean(hasCrm && canEdit && deal && deal.stageKind === 'won' && shouldOfferAmountSync);

  const invoiceButtonDisabled = sourceStateLoadingOrMissing || (requiresOrderHandoff && !linkedConfirmedOrderId);
  const showCrmDisabledNote = crmSourceUnavailable;
  const showOrderCancelledNote = Boolean(envelope.sourceKind === 'crm_order' && order && order.status !== 'confirmed');
  const crmDisabledNoteId = `${idPrefix}-crm-disabled-note`;
  const orderCancelledNoteId = `${idPrefix}-order-cancelled-note`;
  const invoiceDescribedByIds: string[] = [];
  if (showCrmDisabledNote) invoiceDescribedByIds.push(crmDisabledNoteId);
  if (showOrderCancelledNote) invoiceDescribedByIds.push(orderCancelledNoteId);
  const invoiceDescribedBy =
    invoiceButtonDisabled && invoiceDescribedByIds.length > 0 ? invoiceDescribedByIds.join(' ') : undefined;

  return (
    <Card data-testid="sign-post-seal-bridge-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('title')}</CardTitle>
          <Badge variant="success">{t('sealedBadge')}</Badge>
        </div>
        <CardDescription className="text-xs">{t('subtitle')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        <dl className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">{t('contractTotalLabel')}</dt>
            <dd className="font-mono font-semibold text-foreground" data-testid="post-seal-contract-total">
              {contractAmount ? f.money(contractAmount) : t('contractTotalMissing')}
            </dd>
          </div>
          {buyerName ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('counterpartyLabel')}</dt>
              <dd className="text-right text-foreground">
                {buyerName}
                {buyerTaxCode ? ` (MST ${buyerTaxCode})` : ''}
              </dd>
            </div>
          ) : null}
          {deposit ? (
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('depositStatusLabel')}</dt>
              <dd className="text-right font-medium text-foreground">
                {deposit.amount ? f.money(deposit.amount) : t('depositPending')} -{' '}
                {deposit.signerNoticeAt ? t('depositNoticed') : t('depositAwaiting')}
              </dd>
            </div>
          ) : null}
        </dl>

        {hasFinance ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                disabled={invoiceButtonDisabled}
                aria-describedby={invoiceDescribedBy}
                loading={orderInvoiceMutation.isPending}
                onClick={handleOpenInvoicePrefill}
                data-testid="post-seal-create-invoice-btn"
              >
                {t('createInvoiceDraft')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={vyDraftMutation.isPending}
                onClick={() => vyDraftMutation.mutate()}
                data-testid="post-seal-vy-draft-btn"
              >
                {t('vySuggestButton')}
              </Button>
            </div>

            {showCrmDisabledNote ? (
              <p id={crmDisabledNoteId} className="text-warning" data-testid="post-seal-crm-disabled-note">
                {t('crmDisabledInvoiceUnavailable')}
              </p>
            ) : null}

            {showOrderCancelledNote ? (
              <p id={orderCancelledNoteId} className="text-muted-foreground" data-testid="post-seal-order-cancelled-note">
                {t('orderInvoiceUnavailable')}
              </p>
            ) : null}

            {orderInvoiceMutation.error && !isOrderAlreadyInvoicedError(orderInvoiceMutation.error) ? (
              <ErrorText>{errorMessage(orderInvoiceMutation.error)}</ErrorText>
            ) : null}

            {invoiceNotice ? (
              <div className="rounded-md border border-border bg-muted/20 p-2.5" data-testid="post-seal-invoice-link-box">
                <p className="text-foreground">
                  {invoiceNotice.kind === 'already_invoiced'
                    ? t('orderAlreadyInvoicedToast')
                    : invoiceNotice.kind === 'nothing_to_invoice'
                      ? t('orderNothingToInvoiceToast')
                      : t('invoiceFromOrderToast')}
                </p>
                {invoiceNotice.skippedLines.length > 0 ? (
                  <p className="mt-1 text-muted-foreground" data-testid="post-seal-skipped-lines">
                    {t('skippedLinesNote', { lines: invoiceNotice.skippedLines.join(', ') })}
                  </p>
                ) : null}
                <Link
                  to="/o/$slug/sales-invoices"
                  params={{ slug }}
                  className="mt-1 inline-flex min-h-11 items-center font-medium text-link underline"
                  data-testid="post-seal-open-invoices-link"
                >
                  {t('openSalesInvoicesLink')}
                </Link>
              </div>
            ) : null}

            {aiDraft ? (
              <ProposalSurface
                proposed={aiDraft.proposedByAi}
                className="space-y-1.5 p-3"
                data-testid="post-seal-vy-draft-surface"
              >
                <CoworkerAttribution
                  coworker="gm"
                  badgeLabel={aiDraft.proposedByAi ? t('proposedBadge') : t('deterministicBadge')}
                  badgeVariant={aiDraft.proposedByAi ? 'proposal' : 'secondary'}
                  badgeTestId="post-seal-vy-badge"
                  tag={aiDraft.proposedByAi ? 'ai' : null}
                />
                <p className="font-medium text-foreground">{aiDraft.invoiceDescription}</p>
                {aiDraft.summaryNote ? <p className="text-muted-foreground">{aiDraft.summaryNote}</p> : null}
              </ProposalSurface>
            ) : null}
          </div>
        ) : null}

        {hasCrm && isCrmLinked ? (
          <div className="space-y-2 border-t border-border pt-2.5" data-testid="post-seal-crm-section">
            <p className="font-medium text-foreground">{t('crmSectionTitle')}</p>

            {acceptedOrder ? (
              <p className="text-foreground" data-testid="post-seal-order-created-note">
                {t('quoteAcceptedToast', { orderNumber: acceptedOrder.number ?? '' })}
              </p>
            ) : null}

            {quoteIsStale && quote?.status === 'sent' ? (
              <p className="text-warning" data-testid="post-seal-quote-stale-warning">
                {t('quoteStaleWarning')}
              </p>
            ) : null}

            {canAcceptQuote ? (
              <div className="space-y-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={acceptQuoteMutation.isPending}
                  onClick={() => acceptQuoteMutation.mutate()}
                  data-testid="post-seal-accept-quote-btn"
                >
                  {t('acceptQuoteCreateOrder')}
                </Button>
                {acceptQuoteMutation.error ? <ErrorText>{errorMessage(acceptQuoteMutation.error)}</ErrorText> : null}
              </div>
            ) : null}

            {canWinDeal ? (
              <div className="space-y-2">
                {shouldOfferAmountSync && targetDealAmount ? (
                  <div className="flex min-h-11 items-center gap-2">
                    <Checkbox
                      id={`${idPrefix}-sync-deal-amount`}
                      checked={syncDealAmount}
                      onCheckedChange={(checked) => setSyncDealAmount(Boolean(checked))}
                      data-testid="post-seal-sync-deal-amount-checkbox"
                    />
                    <Label htmlFor={`${idPrefix}-sync-deal-amount`} className="cursor-pointer text-xs text-foreground">
                      {t('syncDealAmountLabel', { amount: f.money(targetDealAmount) })}
                    </Label>
                  </div>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={winDealMutation.isPending}
                  onClick={() => winDealMutation.mutate()}
                  data-testid="post-seal-win-deal-btn"
                >
                  {t('winDealButton')}
                </Button>
                {winDealMutation.error ? <ErrorText>{errorMessage(winDealMutation.error)}</ErrorText> : null}
              </div>
            ) : deal && deal.stageKind === 'won' ? (
              <div className="space-y-1.5" data-testid="post-seal-deal-won-box">
                <p className="text-muted-foreground" data-testid="post-seal-deal-already-won">
                  {t('dealAlreadyWon')}
                </p>
                {dealSyncNotice === 'moved_only_sync_failed' ? (
                  <p className="text-warning" data-testid="post-seal-deal-sync-warning">
                    {t('moveSucceededSyncFailedToast')}
                  </p>
                ) : null}
                {canRetryAmountSync && targetDealAmount ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    loading={syncDealAmountMutation.isPending}
                    onClick={() => syncDealAmountMutation.mutate()}
                    data-testid="post-seal-sync-deal-amount-btn"
                  >
                    {t('syncDealAmountButton', { amount: f.money(targetDealAmount) })}
                  </Button>
                ) : null}
                {syncDealAmountMutation.error ? (
                  <ErrorText>{errorMessage(syncDealAmountMutation.error)}</ErrorText>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
