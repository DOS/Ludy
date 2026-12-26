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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toUnits } from '../../lib/decimal.ts';
import { ApiError } from '../../lib/errors.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { invoiceInput, invoicePlan } from '../../lib/order-handoff.ts';
import { stagesForPipeline } from '../../lib/pipelines.ts';
import { buildSalesInvoiceEnvelopeSearch } from '../../lib/project-acceptance-pdf.ts';
import {
  signApi,
  type SignEnvelopeDepositRecordContract,
  type SignEnvelopeObligationRecordContract,
  type SignKycAttachmentSlotContract,
  type SignPostSealDraftResult,
} from '../../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import {
  buildPricingTableEInvoiceDraftSaveInput,
  buildPricingTableEInvoiceLines,
  computeRemainingReceivable,
  computeSuggestedDueDateIso,
  extractSignedPricingTable,
  type SignPricingFieldLike,
} from '../../lib/sign-pricing-invoice.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { useLegalEntity } from '../entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { isDraftSignEnvelopeStale } from '../quote-sign-handoff.tsx';
import { ErrorText } from '../ui.tsx';
import { AcceptanceLiquidationDialog } from './acceptance-liquidation-dialog.tsx';
import { isPostSealExpenseEligible } from '../../features/sign/post-seal-expense.ts';
import {
  PostSealProjectKickoffDialog,
  type PostSealProjectKickoffCreated,
} from './post-seal-project-kickoff-dialog.tsx';
import { PostSealExpenseCard } from './post-seal-expense-card.tsx';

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
    completedAt?: string | null;
    sourceSha256?: string | null | undefined;
  };
  deposit: SignEnvelopeDepositRecordContract | null;
  fields?: ReadonlyArray<SignPricingFieldLike> | null | undefined;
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

export function normalizePostSealCurrency(code: string | null | undefined): string {
  const trimmed = code?.trim().toUpperCase();
  return trimmed && trimmed.length > 0 ? trimmed : 'VND';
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

export function resolvePostSealContractAmount(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  quote: Quote | null;
  order: Pick<SalesOrderSummary, 'total' | 'currency'> | null;
  pricingTable?: { grandTotal: string; currency: string } | null | undefined;
}): { amount: string; currency: string } | null {
  // Authoritative CRM order/quote amounts take precedence over extracted obligation metadata so
  // a default-VND obligation never masks a foreign-currency CRM contract.
  if (input.order?.total) {
    return {
      amount: input.order.total,
      currency: normalizePostSealCurrency(input.order.currency ?? input.quote?.currency),
    };
  }
  if (input.quote?.total) {
    return { amount: input.quote.total, currency: normalizePostSealCurrency(input.quote.currency) };
  }
  if (input.obligation?.contractValue) {
    return {
      amount: input.obligation.contractValue,
      currency: normalizePostSealCurrency(input.obligation.currency),
    };
  }
  if (input.pricingTable?.grandTotal) {
    return {
      amount: input.pricingTable.grandTotal,
      currency: normalizePostSealCurrency(input.pricingTable.currency),
    };
  }
  return null;
}

export interface PostSealDealAmountSyncPlan {
  targetAmount: string | null;
  targetCurrency: string;
  dealCurrency: string;
  currencyMismatch: boolean;
  canSync: boolean;
}

export function resolvePostSealDealAmountSync(input: {
  deal: Pick<Deal, 'amount' | 'currency'> | null;
  order: Pick<SalesOrderSummary, 'total' | 'currency'> | null;
  quote: Pick<Quote, 'total' | 'currency'> | null;
  contractAmount: string | null;
  contractCurrency?: string | null | undefined;
}): PostSealDealAmountSyncPlan {
  const dealCurrency = normalizePostSealCurrency(input.deal?.currency);
  let targetAmount: string | null = null;
  let targetCurrency = 'VND';
  if (input.order?.total) {
    targetAmount = input.order.total;
    targetCurrency = normalizePostSealCurrency(input.order.currency ?? input.quote?.currency);
  } else if (input.quote?.total) {
    targetAmount = input.quote.total;
    targetCurrency = normalizePostSealCurrency(input.quote.currency);
  } else if (input.contractAmount) {
    targetAmount = input.contractAmount;
    targetCurrency = normalizePostSealCurrency(input.contractCurrency);
  }
  const hasPositiveTarget = Boolean(targetAmount && isPositiveMoneyAmount(targetAmount));
  // Never overwrite a deal amount with a quote/order total in a different currency.
  const currencyMismatch = Boolean(input.deal && hasPositiveTarget && targetCurrency !== dealCurrency);
  const canSync = Boolean(
    input.deal &&
      targetAmount &&
      hasPositiveTarget &&
      !currencyMismatch &&
      !areSameMoneyAmounts(targetAmount, input.deal.amount),
  );
  return { targetAmount, targetCurrency, dealCurrency, currencyMismatch, canSync };
}

export function resolvePostSealInvoiceCurrency(input: {
  sourceKind: string;
  order: Pick<SalesOrderSummary, 'currency'> | null;
  quote: Pick<Quote, 'currency'> | null;
  obligation: Pick<SignEnvelopeObligationRecordContract, 'currency'> | null;
  pricingTable?: { currency: string } | null | undefined;
}): string | null {
  if (input.sourceKind === 'crm_order') {
    return input.order ? normalizePostSealCurrency(input.order.currency) : null;
  }
  if (input.sourceKind === 'crm_quote') {
    if (input.order?.currency) return normalizePostSealCurrency(input.order.currency);
    return input.quote ? normalizePostSealCurrency(input.quote.currency) : null;
  }
  if (input.pricingTable?.currency) {
    return normalizePostSealCurrency(input.pricingTable.currency);
  }
  if (input.obligation?.currency) {
    return normalizePostSealCurrency(input.obligation.currency);
  }
  return 'VND';
}

export function resolveSalesInvoicePrefillPricing(input: {
  quote: Quote | null;
}): { amount: string | null; vatRate: string | null } {
  if (!input.quote) return { amount: null, vatRate: null };
  // Vietnam e-invoice prefill only accepts VND amounts; never copy foreign-currency subtotals.
  if (normalizePostSealCurrency(input.quote.currency) !== 'VND') {
    return { amount: null, vatRate: null };
  }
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

interface PricingInvoiceDraftDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  envelope: PostSealBridgeCardProps['envelope'];
  pricingTable: NonNullable<ReturnType<typeof extractSignedPricingTable>>;
  deposit: SignEnvelopeDepositRecordContract | null;
  buyerName: string | null;
  buyerTaxCode: string | null;
  canEdit: boolean;
  aiDraft: SignPostSealDraftResult | null;
  vyPending: boolean;
  onRequestVyDraft: () => void;
  onBeforeSave?: (() => Promise<'ok' | 'already_recorded' | 'non_revenue' | 'unavailable'>) | undefined;
  onDraftRecorded?: ((draftId: string) => Promise<void>) | undefined;
  onDraftCreated: (draftId: string) => void;
}

function PricingInvoiceDraftDialog({
  open,
  onOpenChange,
  slug,
  envelope,
  pricingTable,
  deposit,
  buyerName,
  buyerTaxCode,
  canEdit,
  aiDraft,
  vyPending,
  onRequestVyDraft,
  onBeforeSave,
  onDraftRecorded,
  onDraftCreated,
}: PricingInvoiceDraftDialogProps) {
  const t = useTranslations('sign.postSealBridge');
  const f = useFormat();
  const seriesSelectId = useId();
  const { entityId } = useLegalEntity(slug);
  const aiAvailability = useAiAvailability('sign', { enabled: open });
  const [chosenSeriesId, setChosenSeriesId] = useState<string | null>(null);
  const [savedDraftId, setSavedDraftId] = useState<string | null>(null);

  const seriesQuery = useQuery({
    ...orpc.einvoice.series.list.queryOptions(),
    enabled: open,
    retry: false,
  });

  const filteredSeries = useMemo(() => {
    const all = seriesQuery.data ?? [];
    if (!entityId) return all;
    return all.filter((s) => s.legalEntityId === entityId);
  }, [seriesQuery.data, entityId]);

  const defaultSeries = useMemo(
    () => filteredSeries.find((s) => s.isDefault) ?? filteredSeries[0] ?? null,
    [filteredSeries],
  );

  const effectiveSeriesId =
    chosenSeriesId && filteredSeries.some((s) => s.id === chosenSeriesId)
      ? chosenSeriesId
      : (defaultSeries?.id ?? null);

  const mappedLines = useMemo(
    () =>
      buildPricingTableEInvoiceLines(pricingTable, {
        packageUnit: t('pricingPackageUnit'),
        addonUnit: t('pricingAddonUnit'),
        preSlice25AddonFallback: t('pricingLegacyAddonFallback'),
      }),
    [pricingTable, t],
  );

  const remainingReceivable = useMemo(
    () => (deposit?.amount ? computeRemainingReceivable(pricingTable.grandTotal, deposit.amount) : null),
    [pricingTable.grandTotal, deposit?.amount],
  );

  const deterministicDueDate = useMemo(
    () => computeSuggestedDueDateIso(envelope.completedAt ?? envelope.createdAt, deposit?.dueDays ?? null),
    [envelope.completedAt, envelope.createdAt, deposit?.dueDays],
  );

  const displayDueDate = aiDraft?.suggestedDueDate ?? deterministicDueDate;

  const saveDraftMutation = useMutation({
    mutationFn: async () => {
      if (onBeforeSave && !savedDraftId) {
        const verdict = await onBeforeSave();
        if (verdict === 'already_recorded') {
          throw new ApiError('SIGN_POST_SEAL_INVOICE_ALREADY_RECORDED', 409, t('persistedInvoiceCreatedNote'));
        }
        if (verdict === 'non_revenue') {
          throw new ApiError('CONFLICT', 409, t('directionExpenseFinanceHint'));
        }
        if (verdict === 'unavailable') {
          throw new ApiError('CONFLICT', 409, t('stateRetryButton'));
        }
      }
      const payload = buildPricingTableEInvoiceDraftSaveInput({
        computed: pricingTable,
        seriesId: effectiveSeriesId,
        legalEntityId: entityId ?? null,
        buyerName,
        buyerTaxCode,
        draftId: savedDraftId,
        labels: {
          packageUnit: t('pricingPackageUnit'),
          addonUnit: t('pricingAddonUnit'),
          preSlice25AddonFallback: t('pricingLegacyAddonFallback'),
        },
      });
      const draft = await client.einvoice.drafts.save(payload);
      setSavedDraftId(draft.id);
      if (onDraftRecorded) {
        await onDraftRecorded(draft.id);
      }
      return draft;
    },
    onSuccess: (draft) => {
      toast(t('pricingDraftCreatedToast'));
      void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
      onDraftCreated(draft.id);
      onOpenChange(false);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-xl"
        closeLabel={t('pricingCancelButton')}
        data-testid="post-seal-pricing-invoice-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('pricingDialogTitle')}</DialogTitle>
          <DialogDescription>{t('pricingDialogSubtitle')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="rounded-md border border-border bg-muted/20 p-2.5 space-y-1.5">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-muted-foreground">{t('counterpartyLabel')}</span>
              <span className="text-right font-medium text-foreground">
                {buyerName ? `${buyerName}${buyerTaxCode ? ` (MST ${buyerTaxCode})` : ''}` : t('pricingBuyerPending')}
              </span>
            </div>

            {seriesQuery.isPending ? (
              <p className="text-muted-foreground">{t('pricingSeriesLoading')}</p>
            ) : filteredSeries.length > 0 ? (
              <div className="space-y-1 pt-1">
                <Label htmlFor={seriesSelectId} className="text-xs text-muted-foreground">
                  {t('pricingSeriesLabel')}
                </Label>
                <NativeSelect
                  id={seriesSelectId}
                  value={effectiveSeriesId ?? ''}
                  onChange={(e) => setChosenSeriesId(e.target.value || null)}
                  className="min-h-11 w-full text-xs"
                  data-testid="post-seal-pricing-series-select"
                >
                  {filteredSeries.map((s) => (
                    <NativeSelectOption key={s.id} value={s.id}>
                      {s.templateNo} - {s.symbol}
                      {s.isDefault ? ` (${t('pricingSeriesDefault')})` : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : (
              <div
                className="rounded border border-border bg-background p-2 space-y-1"
                data-testid="post-seal-pricing-no-series-note"
              >
                <p className="text-warning">{t('pricingNoSeriesHint')}</p>
                <Link
                  to="/$slug/sales-invoices"
                  params={{ slug }}
                  className="inline-flex min-h-11 items-center font-medium text-link underline"
                  data-testid="post-seal-pricing-fallback-invoices-link"
                >
                  {t('openSalesInvoicesLink')}
                </Link>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <p className="font-medium text-foreground">
              {t('pricingLinesHeading', { count: String(mappedLines.length) })}
            </p>
            <div className="overflow-x-auto rounded-md border border-border">
              <Table className="text-xs" data-testid="post-seal-pricing-lines-table">
                <TableHeader>
                  <TableRow className="bg-muted/30 hover:bg-muted/30">
                    <TableHead className="px-2.5 py-2 text-xs">{t('pricingColDescription')}</TableHead>
                    <TableHead className="px-2 py-2 text-right text-xs">{t('pricingColQty')}</TableHead>
                    <TableHead className="px-2 py-2 text-right text-xs">{t('pricingColUnitPrice')}</TableHead>
                    <TableHead className="px-2 py-2 text-right text-xs">{t('pricingColVat')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {mappedLines.map((line, idx) => (
                    <TableRow
                      key={`${line.description}-${idx}`}
                      data-testid={`post-seal-pricing-line-${idx}`}
                    >
                      <TableCell className="px-2.5 py-2 whitespace-normal text-foreground">
                        <span className="font-medium">{line.description}</span>
                        {line.unit ? <span className="ml-1 text-muted-foreground">({line.unit})</span> : null}
                      </TableCell>
                      <TableCell className="px-2 py-2 text-right font-sans tabular-nums whitespace-nowrap text-foreground">{line.quantity}</TableCell>
                      <TableCell className="px-2 py-2 text-right font-sans tabular-nums whitespace-nowrap text-foreground">{f.money(line.unitPrice, pricingTable.currency)}</TableCell>
                      <TableCell className="px-2 py-2 text-right font-sans tabular-nums whitespace-nowrap text-foreground">{line.vatRate}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>

          <dl className="space-y-1 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('pricingSubtotalLabel')}</dt>
              <dd className="font-sans tabular-nums whitespace-nowrap text-foreground">{f.money(pricingTable.subtotal, pricingTable.currency)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2">
              <dt className="text-muted-foreground">{t('pricingVatLabel', { rate: pricingTable.vatRate })}</dt>
              <dd className="font-sans tabular-nums whitespace-nowrap text-foreground">{f.money(pricingTable.vatAmount, pricingTable.currency)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-2 border-t border-border/60 pt-1">
              <dt className="font-medium text-foreground">{t('pricingGrandTotalLabel')}</dt>
              <dd className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="post-seal-pricing-grand-total">
                {f.money(pricingTable.grandTotal, pricingTable.currency)}
              </dd>
            </div>
            {deposit?.amount ? (
              <>
                <div className="flex items-baseline justify-between gap-2 pt-1">
                  <dt className="text-muted-foreground">
                    {t('pricingDepositRefLabel')}
                    {deposit.memoToken ? ` (${deposit.memoToken})` : ''}
                  </dt>
                  <dd className="font-sans tabular-nums whitespace-nowrap text-foreground" data-testid="post-seal-pricing-deposit-amount">
                    {f.money(deposit.amount, pricingTable.currency)}
                  </dd>
                </div>
                {remainingReceivable !== null ? (
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="font-medium text-foreground">{t('pricingRemainingReceivableLabel')}</dt>
                    <dd
                      className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground"
                      data-testid="post-seal-pricing-remaining-receivable"
                    >
                      {f.money(remainingReceivable, pricingTable.currency)}
                    </dd>
                  </div>
                ) : null}
              </>
            ) : null}
          </dl>

          <div className="rounded-md border border-border bg-muted/10 p-2.5 space-y-2" data-testid="post-seal-pricing-memo-box">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">{t('pricingPaymentMemoTitle')}</p>
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                aiModule="sign"
                className="min-h-11"
                loading={vyPending}
                onClick={onRequestVyDraft}
                data-testid="post-seal-pricing-vy-memo-btn"
              >
                {t('pricingVyMemoButton')}
              </AiActionButton>
            </div>

            {aiDraft ? (
              <ProposalSurface proposed={aiDraft.proposedByAi} className="space-y-1 p-2.5">
                <CoworkerAttribution
                  coworker="gm"
                  badgeLabel={aiDraft.proposedByAi ? t('proposedBadge') : t('deterministicBadge')}
                  badgeVariant={aiDraft.proposedByAi ? 'proposal' : 'secondary'}
                  tag={aiDraft.proposedByAi ? 'ai' : null}
                />
                <p className="text-foreground" data-testid="post-seal-pricing-payment-memo-text">
                  {aiDraft.paymentMemo ?? aiDraft.summaryNote}
                </p>
              </ProposalSurface>
            ) : (
              <p className="text-muted-foreground" data-testid="post-seal-pricing-payment-memo-text">
                {deposit?.amount && remainingReceivable !== null
                  ? t('pricingDeterministicDepositMemo', {
                      deposit: f.money(deposit.amount, pricingTable.currency),
                      memo: deposit.memoToken ?? '',
                      remaining: f.money(remainingReceivable, pricingTable.currency),
                    })
                  : t('pricingDeterministicDefaultMemo', { total: f.money(pricingTable.grandTotal, pricingTable.currency) })}
              </p>
            )}

            {displayDueDate ? (
              <p className="text-muted-foreground" data-testid="post-seal-pricing-due-date">
                {t('pricingSuggestedDueDate', { date: displayDueDate })}
              </p>
            ) : null}
            {aiAvailability.status === 'off' ? (
              <p className="text-muted-foreground">{t('pricingAiOffDeterministicNote')}</p>
            ) : null}
          </div>

          <p className="text-muted-foreground">{t('pricingDraftOnlyNote')}</p>

          {saveDraftMutation.error ? <ErrorText>{errorMessage(saveDraftMutation.error)}</ErrorText> : null}
        </div>

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="post-seal-pricing-cancel-btn"
          >
            {t('pricingCancelButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            disabled={!canEdit || seriesQuery.isPending}
            loading={saveDraftMutation.isPending}
            onClick={() => saveDraftMutation.mutate()}
            data-testid="post-seal-pricing-confirm-save-btn"
          >
            {t('pricingConfirmSaveButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PostSealBridgeCard({ slug, envelope, deposit, fields, canEdit }: PostSealBridgeCardProps) {
  const t = useTranslations('sign.postSealBridge');
  const tProtocol = useTranslations('sign.acceptanceProtocol');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();
  useModulesVersion();

  const eligible = canShowPostSealBridge(envelope);
  const modules = eligible ? safeInstalledModules() : [];
  const hasFinance = modules.includes('finance');
  const hasCrm = modules.includes('crm');
  const hasProjects = modules.includes('projects');
  const isCrmLinked = envelope.sourceKind === 'crm_quote' || envelope.sourceKind === 'crm_order';
  const signedPricingTable = useMemo(() => extractSignedPricingTable(fields), [fields]);
  const hasPricingTableDirectDraft = Boolean(eligible && hasFinance && !isCrmLinked && signedPricingTable);
  const canShowProjectKickoff = Boolean(eligible && hasProjects && canEdit);

  const [aiDraft, setAiDraft] = useState<SignPostSealDraftResult | null>(null);
  const [pricingDialogOpen, setPricingDialogOpen] = useState(false);
  const [pricingDialogResetKey, setPricingDialogResetKey] = useState(0);
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectDialogResetKey, setProjectDialogResetKey] = useState(0);
  const [hasPartialProjectKickoff, setHasPartialProjectKickoff] = useState(false);
  const [protocolDialogOpen, setProtocolDialogOpen] = useState(false);
  const [createdProject, setCreatedProject] = useState<PostSealProjectKickoffCreated | null>(null);
  const [syncDealAmount, setSyncDealAmount] = useState(true);
  const [acceptedOrder, setAcceptedOrder] = useState<{ id: string; number: string | null } | null>(null);
  const [invoiceNotice, setInvoiceNotice] = useState<{
    kind: 'created' | 'pricing_created' | 'already_invoiced' | 'nothing_to_invoice';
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

  const postSealStateQuery = useQuery({
    queryKey: ['sign', 'post-seal-state', envelope.id],
    queryFn: () => signApi.getPostSealState(envelope.id),
    enabled: eligible,
    retry: false,
  });

  const recordPostSealMutation = useMutation({
    mutationFn: (patch: {
      contractDirection?: 'revenue' | 'expense' | 'internal';
      salesInvoiceDraftId?: string | null;
      expenseBillRefId?: string | null;
      projectId?: string | null;
      crmSyncedAt?: string | null;
      opsStatus?: 'pending' | 'completed' | 'skipped';
    }) =>
      signApi.recordPostSealAction({
        envelopeId: envelope.id,
        ...patch,
      }),
    onSuccess: (res) => {
      queryClient.setQueryData(['sign', 'post-seal-state', envelope.id], res);
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  const postSealState = postSealStateQuery.data?.state ?? null;
  const contractDirection = postSealState?.contractDirection ?? 'revenue';
  const vyDraftEpochRef = useRef(0);
  const persistedInvoiceDraftId = postSealState?.salesInvoiceDraftId ?? null;
  const persistedExpenseBillRefId = postSealState?.expenseBillRefId ?? null;
  const persistedProjectId = postSealState?.projectId ?? null;
  const opsStatus = postSealState?.opsStatus ?? 'pending';
  const isStandalone = envelope.sourceKind === 'standalone';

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
  const wonStage = findWonPipelineStage(stagesQuery.data ? stagesForPipeline(stagesQuery.data, deal?.pipelineId) : undefined);

  const quoteIsStale = Boolean(
    quote &&
      isDraftSignEnvelopeStale(quote, {
        status: envelope.status as SignEnvelopeStatus,
        createdAt: envelope.createdAt,
        ...(envelope.sourceSha256 !== undefined ? { sourceSha256: envelope.sourceSha256 } : {}),
      }),
  );

  const { buyerName, buyerTaxCode } = resolvePostSealCounterparty({
    obligation,
    kycItems,
    quote,
    order,
  });
  const effectiveOrder = order ?? linkedOrderSummary;
  const contractDisplay = resolvePostSealContractAmount({
    obligation,
    quote,
    order: effectiveOrder,
    pricingTable: signedPricingTable,
  });
  const contractAmount = contractDisplay?.amount ?? null;
  const contractCurrency = contractDisplay?.currency ?? 'VND';
  const prefillPricing = resolveSalesInvoicePrefillPricing({ quote });

  const vyDraftMutation = useMutation({
    mutationFn: (epoch: number) =>
      signApi.draftPostSealSummary(envelope.id, locale).then((res) => ({ res, epoch })),
    onSuccess: ({ res, epoch }) => {
      if (vyDraftEpochRef.current !== epoch) {
        return;
      }
      setAiDraft(res);
      if (res.proposedByAi) {
        toast(t('vyDraftReadyToast'));
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  const invalidateVyDraft = () => {
    vyDraftEpochRef.current += 1;
    setAiDraft(null);
  };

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
      if (res.draft?.id) {
        recordPostSealMutation.mutate({ salesInvoiceDraftId: res.draft.id });
      }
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
      recordPostSealMutation.mutate({ crmSyncedAt: new Date().toISOString() });
      toast(t('quoteAcceptedToast', { orderNumber: res.orderNumber ?? '' }));
      await queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  const dealSyncPlan = resolvePostSealDealAmountSync({
    deal,
    order: effectiveOrder,
    quote,
    contractAmount,
    contractCurrency,
  });
  const targetDealAmount = dealSyncPlan.targetAmount;
  const shouldOfferAmountSync = dealSyncPlan.canSync;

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
      const movedDealCurrency = normalizePostSealCurrency(moved.currency);
      if (
        syncDealAmount &&
        !dealSyncPlan.currencyMismatch &&
        movedDealCurrency === dealSyncPlan.targetCurrency &&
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
        recordPostSealMutation.mutate({ crmSyncedAt: new Date().toISOString() });
        toast(t('dealWonToast'));
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  const syncDealAmountMutation = useMutation({
    mutationFn: async () => {
      if (!deal || !targetDealAmount || !isPositiveMoneyAmount(targetDealAmount)) {
        throw new Error('Target deal amount unavailable');
      }
      if (
        dealSyncPlan.currencyMismatch ||
        normalizePostSealCurrency(deal.currency) !== dealSyncPlan.targetCurrency
      ) {
        throw new ApiError(
          'DEAL_CURRENCY_MISMATCH',
          422,
          t('dealAmountCurrencyMismatch', {
            sourceCurrency: dealSyncPlan.targetCurrency,
            dealCurrency: dealSyncPlan.dealCurrency,
          }),
        );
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
      recordPostSealMutation.mutate({ crmSyncedAt: new Date().toISOString() });
      toast(t('dealAmountSyncedToast'));
      await queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
      void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelope.id] });
    },
  });

  if (!eligible || (!hasFinance && !(hasCrm && isCrmLinked) && !canShowProjectKickoff)) {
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

  // Vietnam e-invoices only support VND; block foreign-currency quotes/orders from prefilling /sales-invoices
  // or invoking order-to-invoice handoff.
  const invoiceCurrency = resolvePostSealInvoiceCurrency({
    sourceKind: envelope.sourceKind,
    order: effectiveOrder,
    quote,
    obligation,
    pricingTable: signedPricingTable,
  });
  const invoiceCurrencyUnsupported = Boolean(invoiceCurrency && invoiceCurrency !== 'VND');

  const handleOpenInvoicePrefill = () => {
    if (invoiceCurrencyUnsupported) {
      return;
    }
    if (linkedConfirmedOrderId) {
      orderInvoiceMutation.mutate(linkedConfirmedOrderId);
      return;
    }
    if (requiresOrderHandoff || sourceStateLoadingOrMissing) {
      return;
    }
    if (hasPricingTableDirectDraft) {
      setPricingDialogOpen(true);
      return;
    }
    void navigate({
      to: '/$slug/sales-invoices',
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

  const protocolCurrencyUnsupported = contractCurrency !== 'VND';
  const protocolCurrencyNoteId = `${idPrefix}-protocol-currency-unsupported-note`;
  const postSealStateUnavailable = postSealStateQuery.isPending || postSealStateQuery.isError;
  const isExpenseContract = isPostSealExpenseEligible(envelope, contractDirection);
  const isInternalContract = isStandalone && contractDirection === 'internal';
  const isNonRevenueContract = isExpenseContract || isInternalContract;
  const invoiceAlreadyCreated = Boolean(persistedInvoiceDraftId);
  const projectAlreadyCreated = Boolean(persistedProjectId || createdProject);
  const resolvedProjectId = persistedProjectId ?? createdProject?.projectId ?? null;
  const invoiceButtonDisabled =
    postSealStateUnavailable ||
    invoiceAlreadyCreated ||
    isNonRevenueContract ||
    sourceStateLoadingOrMissing ||
    invoiceCurrencyUnsupported ||
    (requiresOrderHandoff && !linkedConfirmedOrderId);
  const showCrmDisabledNote = crmSourceUnavailable;
  const showOrderCancelledNote = Boolean(envelope.sourceKind === 'crm_order' && order && order.status !== 'confirmed');
  const showCurrencyUnsupportedNote = invoiceCurrencyUnsupported && !crmSourceUnavailable;
  const crmDisabledNoteId = `${idPrefix}-crm-disabled-note`;
  const orderCancelledNoteId = `${idPrefix}-order-cancelled-note`;
  const currencyUnsupportedNoteId = `${idPrefix}-currency-unsupported-note`;
  const expenseHintNoteId = `${idPrefix}-expense-finance-hint`;
  const invoiceDescribedByIds: string[] = [];
  if (showCrmDisabledNote) invoiceDescribedByIds.push(crmDisabledNoteId);
  if (showOrderCancelledNote) invoiceDescribedByIds.push(orderCancelledNoteId);
  if (showCurrencyUnsupportedNote) invoiceDescribedByIds.push(currencyUnsupportedNoteId);
  if (isNonRevenueContract) invoiceDescribedByIds.push(expenseHintNoteId);
  const invoiceDescribedBy =
    invoiceButtonDisabled && invoiceDescribedByIds.length > 0 ? invoiceDescribedByIds.join(' ') : undefined;

  return (
    <Card data-testid="sign-post-seal-bridge-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('title')}</CardTitle>
          <div className="flex flex-wrap items-center gap-1.5">
            {opsStatus === 'completed' ? (
              <Badge variant="success" data-testid="post-seal-ops-completed-badge">
                {t('opsStatusCompletedBadge')}
              </Badge>
            ) : opsStatus === 'skipped' ? (
              <Badge variant="secondary" data-testid="post-seal-ops-skipped-badge">
                {t('opsStatusSkippedBadge')}
              </Badge>
            ) : null}
            <Badge variant="success">{t('sealedBadge')}</Badge>
          </div>
        </div>
        <CardDescription className="text-xs">{t('subtitle')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {postSealStateQuery.isError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5"
            data-testid="post-seal-state-error-box"
          >
            <ErrorText>{errorMessage(postSealStateQuery.error)}</ErrorText>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => void postSealStateQuery.refetch()}
              data-testid="post-seal-state-retry-btn"
            >
              {t('stateRetryButton')}
            </Button>
          </div>
        ) : null}

        {isStandalone ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/10 p-2"
            data-testid="post-seal-direction-toggle"
          >
            <span className="font-medium text-muted-foreground">{t('directionLabel')}</span>
            <div className="inline-flex rounded-md border border-border bg-background p-0.5" role="group" aria-label={t('directionLabel')}>
              <Button
                type="button"
                size="sm"
                variant={!postSealStateUnavailable && contractDirection === 'revenue' ? 'default' : 'ghost'}
                className="min-h-11 px-3 text-xs"
                disabled={!canEdit || postSealStateUnavailable || recordPostSealMutation.isPending}
                aria-pressed={!postSealStateUnavailable && contractDirection === 'revenue'}
                onClick={() => {
                  if (contractDirection !== 'revenue') {
                    invalidateVyDraft();
                    recordPostSealMutation.mutate(
                      { contractDirection: 'revenue' },
                      { onSuccess: () => toast(t('directionUpdatedToast')) },
                    );
                  }
                }}
                data-testid="post-seal-direction-revenue-btn"
              >
                {t('directionRevenueOption')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={!postSealStateUnavailable && contractDirection === 'expense' ? 'default' : 'ghost'}
                className="min-h-11 px-3 text-xs"
                disabled={!canEdit || postSealStateUnavailable || recordPostSealMutation.isPending}
                aria-pressed={!postSealStateUnavailable && contractDirection === 'expense'}
                onClick={() => {
                  if (contractDirection !== 'expense') {
                    invalidateVyDraft();
                    recordPostSealMutation.mutate(
                      { contractDirection: 'expense' },
                      { onSuccess: () => toast(t('directionUpdatedToast')) },
                    );
                  }
                }}
                data-testid="post-seal-direction-expense-btn"
              >
                {t('directionExpenseOption')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={!postSealStateUnavailable && contractDirection === 'internal' ? 'default' : 'ghost'}
                className="min-h-11 px-3 text-xs"
                disabled={!canEdit || postSealStateUnavailable || recordPostSealMutation.isPending}
                aria-pressed={!postSealStateUnavailable && contractDirection === 'internal'}
                onClick={() => {
                  if (contractDirection !== 'internal') {
                    invalidateVyDraft();
                    recordPostSealMutation.mutate(
                      { contractDirection: 'internal' },
                      { onSuccess: () => toast(t('directionUpdatedToast')) },
                    );
                  }
                }}
                data-testid="post-seal-direction-internal-btn"
              >
                {t('directionInternalOption')}
              </Button>
            </div>
          </div>
        ) : null}
        <dl className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">{t('contractTotalLabel')}</dt>
            <dd className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="post-seal-contract-total">
              {contractAmount ? f.money(contractAmount, contractCurrency) : t('contractTotalMissing')}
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
                {deposit.amount ? f.money(deposit.amount, deposit.currency) : t('depositPending')} -{' '}
                {deposit.signerNoticeAt ? t('depositNoticed') : t('depositAwaiting')}
              </dd>
            </div>
          ) : null}
        </dl>

        {hasFinance ? (
          isExpenseContract ? (
            <div className="space-y-2">
              <PostSealExpenseCard
                key={envelope.id}
                slug={slug}
                envelope={envelope}
                obligation={obligation}
                kycItems={kycItems}
                vendorName={buyerName}
                vendorTaxCode={buyerTaxCode}
                contractAmount={contractAmount}
                contractCurrency={contractCurrency}
                depositDueDays={deposit?.dueDays ?? null}
                persistedExpenseBillRefId={persistedExpenseBillRefId}
                canEdit={canEdit}
                disabled={
                  postSealStateUnavailable ||
                  obligationQuery.isPending ||
                  obligationQuery.isError ||
                  kycQuery.isPending ||
                  kycQuery.isError ||
                  recordPostSealMutation.isPending
                }
                aiDraft={aiDraft}
                vyPending={vyDraftMutation.isPending}
                onRequestVyDraft={() => vyDraftMutation.mutate(vyDraftEpochRef.current)}
                onResetExpenseBillRef={
                  persistedExpenseBillRefId && canEdit
                    ? () => recordPostSealMutation.mutate({ expenseBillRefId: null })
                    : undefined
                }
              />
              {persistedInvoiceDraftId ? (
                <div className="rounded-md border border-border bg-muted/20 p-2.5" data-testid="post-seal-invoice-link-box">
                  <p className="text-foreground">{t('persistedInvoiceCreatedNote')}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-3">
                    <Link
                      to="/$slug/sales-invoices"
                      params={{ slug }}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                      data-testid="post-seal-open-invoices-link"
                    >
                      {t('openSalesInvoicesLink')}
                    </Link>
                    {canEdit ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-xs text-muted-foreground"
                        disabled={recordPostSealMutation.isPending}
                        onClick={() => {
                          setInvoiceNotice(null);
                          setPricingDialogResetKey((k) => k + 1);
                          recordPostSealMutation.mutate({ salesInvoiceDraftId: null });
                        }}
                        data-testid="post-seal-reset-invoice-btn"
                      >
                        {t('resetHandoffLinkButton')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {aiDraft?.proposedByAi && aiDraft.contractDirection && aiDraft.contractDirection !== contractDirection ? (
                <div
                  className="space-y-1 rounded-md border border-border bg-muted/10 p-2.5"
                  data-testid="post-seal-vy-direction-box"
                >
                  <CoworkerAttribution
                    coworker="gm"
                    badgeLabel={t('proposedBadge')}
                    badgeVariant="proposal"
                    tag="ai"
                  />
                  <p className="font-medium text-foreground">
                    {t('vyDirectionLabel', {
                      direction:
                        aiDraft.contractDirection === 'expense'
                          ? t('directionExpenseOption')
                          : aiDraft.contractDirection === 'internal'
                            ? t('directionInternalOption')
                            : t('directionRevenueOption'),
                    })}
                  </p>
                  {aiDraft.directionRationale ? (
                    <p className="text-muted-foreground">{aiDraft.directionRationale}</p>
                  ) : null}
                  {aiDraft.directionQuoteExcerpt && aiDraft.directionPageNumber ? (
                    <p className="italic text-muted-foreground" data-testid="post-seal-vy-direction-quote">
                      {t('vyDirectionQuote', {
                        page: String(aiDraft.directionPageNumber),
                        quote: aiDraft.directionQuoteExcerpt,
                      })}
                    </p>
                  ) : null}
                  {canEdit ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      disabled={recordPostSealMutation.isPending}
                      onClick={() => {
                        if (aiDraft.contractDirection) {
                          invalidateVyDraft();
                          recordPostSealMutation.mutate(
                            { contractDirection: aiDraft.contractDirection },
                            { onSuccess: () => toast(t('directionUpdatedToast')) },
                          );
                        }
                      }}
                      data-testid="post-seal-vy-direction-apply-btn"
                    >
                      {t('vyDirectionApplyButton')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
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
                  {hasPricingTableDirectDraft ? t('pricingOpenDialogButton') : t('createInvoiceDraft')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={vyDraftMutation.isPending}
                  onClick={() => vyDraftMutation.mutate(vyDraftEpochRef.current)}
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

              {showCurrencyUnsupportedNote && invoiceCurrency ? (
                <p id={currencyUnsupportedNoteId} className="text-warning" data-testid="post-seal-currency-unsupported-note">
                  {t('currencyInvoiceUnavailable', { currency: invoiceCurrency })}
                </p>
              ) : null}

              {orderInvoiceMutation.error && !isOrderAlreadyInvoicedError(orderInvoiceMutation.error) ? (
                <ErrorText>{errorMessage(orderInvoiceMutation.error)}</ErrorText>
              ) : null}

              {isNonRevenueContract ? (
                <p id={expenseHintNoteId} className="text-muted-foreground" data-testid="post-seal-expense-finance-hint">
                  {isInternalContract ? t('directionInternalFinanceHint') : t('directionExpenseFinanceHint')}
                </p>
              ) : null}

              {invoiceNotice || persistedInvoiceDraftId ? (
                <div className="rounded-md border border-border bg-muted/20 p-2.5" data-testid="post-seal-invoice-link-box">
                  <p className="text-foreground">
                    {invoiceNotice
                      ? invoiceNotice.kind === 'already_invoiced'
                        ? t('orderAlreadyInvoicedToast')
                        : invoiceNotice.kind === 'nothing_to_invoice'
                          ? t('orderNothingToInvoiceToast')
                          : invoiceNotice.kind === 'pricing_created'
                            ? t('pricingDraftCreatedToast')
                            : t('invoiceFromOrderToast')
                      : t('persistedInvoiceCreatedNote')}
                  </p>
                  {invoiceNotice && invoiceNotice.skippedLines.length > 0 ? (
                    <p className="mt-1 text-muted-foreground" data-testid="post-seal-skipped-lines">
                      {t('skippedLinesNote', { lines: invoiceNotice.skippedLines.join(', ') })}
                    </p>
                  ) : null}
                  <div className="mt-1 flex flex-wrap items-center gap-3">
                    <Link
                      to="/$slug/sales-invoices"
                      params={{ slug }}
                      className="inline-flex min-h-11 items-center font-medium text-link underline"
                      data-testid="post-seal-open-invoices-link"
                    >
                      {t('openSalesInvoicesLink')}
                    </Link>
                    {persistedInvoiceDraftId && canEdit ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-xs text-muted-foreground"
                        disabled={recordPostSealMutation.isPending}
                        onClick={() => {
                          setInvoiceNotice(null);
                          setPricingDialogResetKey((k) => k + 1);
                          recordPostSealMutation.mutate({ salesInvoiceDraftId: null });
                        }}
                        data-testid="post-seal-reset-invoice-btn"
                      >
                        {t('resetHandoffLinkButton')}
                      </Button>
                    ) : null}
                  </div>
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
                  {aiDraft.paymentMemo ? <p className="text-muted-foreground">{aiDraft.paymentMemo}</p> : null}
                  {aiDraft.suggestedDueDate ? (
                    <p className="text-muted-foreground">
                      {t('pricingSuggestedDueDate', { date: aiDraft.suggestedDueDate })}
                    </p>
                  ) : null}
                  {isStandalone && aiDraft.contractDirection ? (
                    <div className="space-y-1 border-t border-border/60 pt-1.5" data-testid="post-seal-vy-direction-box">
                      <p className="font-medium text-foreground">
                        {t('vyDirectionLabel', {
                          direction:
                            aiDraft.contractDirection === 'expense'
                              ? t('directionExpenseOption')
                              : aiDraft.contractDirection === 'internal'
                                ? t('directionInternalOption')
                                : t('directionRevenueOption'),
                        })}
                      </p>
                      {aiDraft.directionRationale ? (
                        <p className="text-muted-foreground">{aiDraft.directionRationale}</p>
                      ) : null}
                      {aiDraft.directionQuoteExcerpt && aiDraft.directionPageNumber ? (
                        <p className="italic text-muted-foreground" data-testid="post-seal-vy-direction-quote">
                          {t('vyDirectionQuote', {
                            page: String(aiDraft.directionPageNumber),
                            quote: aiDraft.directionQuoteExcerpt,
                          })}
                        </p>
                      ) : null}
                      {canEdit && aiDraft.contractDirection !== contractDirection ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          disabled={recordPostSealMutation.isPending}
                          onClick={() => {
                            if (aiDraft.contractDirection) {
                              invalidateVyDraft();
                              recordPostSealMutation.mutate(
                                { contractDirection: aiDraft.contractDirection },
                                { onSuccess: () => toast(t('directionUpdatedToast')) },
                              );
                            }
                          }}
                          data-testid="post-seal-vy-direction-apply-btn"
                        >
                          {t('vyDirectionApplyButton')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </ProposalSurface>
              ) : null}

              {hasPricingTableDirectDraft && signedPricingTable ? (
                <PricingInvoiceDraftDialog
                  key={pricingDialogResetKey}
                  open={pricingDialogOpen}
                  onOpenChange={setPricingDialogOpen}
                  slug={slug}
                  envelope={envelope}
                  pricingTable={signedPricingTable}
                  deposit={deposit}
                  buyerName={buyerName}
                  buyerTaxCode={buyerTaxCode}
                  canEdit={canEdit}
                  aiDraft={aiDraft}
                  vyPending={vyDraftMutation.isPending}
                  onRequestVyDraft={() => vyDraftMutation.mutate(vyDraftEpochRef.current)}
                  onBeforeSave={async () => {
                    const latest = await postSealStateQuery.refetch({ throwOnError: true });
                    if (!latest.data) return 'unavailable';
                    if (latest.data.state.salesInvoiceDraftId) return 'already_recorded';
                    if (isStandalone && latest.data.state.contractDirection !== 'revenue') return 'non_revenue';
                    return 'ok';
                  }}
                  onDraftRecorded={async (draftId) => {
                    await recordPostSealMutation.mutateAsync({ salesInvoiceDraftId: draftId });
                  }}
                  onDraftCreated={() => {
                    setInvoiceNotice({ kind: 'pricing_created', skippedLines: [] });
                  }}
                />
              ) : null}
            </div>
          )
        ) : null}

        {canShowProjectKickoff ? (
          <div
            className={`space-y-2${hasFinance ? ' border-t border-border pt-2.5' : ''}`}
            data-testid="post-seal-projects-section"
          >
            <p className="font-medium text-foreground">{t('projectSectionTitle')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={hasFinance ? 'outline' : 'default'}
                className="min-h-11"
                disabled={postSealStateUnavailable || (projectAlreadyCreated && !hasPartialProjectKickoff)}
                onClick={() => setProjectDialogOpen(true)}
                data-testid="post-seal-create-project-btn"
              >
                {hasPartialProjectKickoff ? t('resumeProjectKickoffButton') : t('createProjectKickoffButton')}
              </Button>
            </div>

            {resolvedProjectId ? (
              <div className="rounded-md border border-border bg-muted/20 p-2.5" data-testid="post-seal-project-link-box">
                <p className="text-foreground">
                  {createdProject
                    ? t('projectCreatedNotice', {
                        name: createdProject.projectName,
                        count: String(createdProject.taskCount),
                      })
                    : t('persistedProjectCreatedNote')}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-3">
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug, id: resolvedProjectId }}
                    className="inline-flex min-h-11 items-center font-medium text-link underline"
                    data-testid="post-seal-open-project-link"
                  >
                    {t('openCreatedProjectLink')}
                  </Link>
                  {persistedProjectId && canEdit ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-xs text-muted-foreground"
                      disabled={recordPostSealMutation.isPending}
                      onClick={() => {
                        setCreatedProject(null);
                        setHasPartialProjectKickoff(false);
                        setProjectDialogResetKey((k) => k + 1);
                        recordPostSealMutation.mutate({ projectId: null });
                      }}
                      data-testid="post-seal-reset-project-btn"
                    >
                      {t('resetHandoffLinkButton')}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}

            <PostSealProjectKickoffDialog
              key={projectDialogResetKey}
              open={projectDialogOpen}
              onOpenChange={setProjectDialogOpen}
              slug={slug}
              envelope={envelope}
              buyerName={buyerName}
              obligation={obligation}
              pricingTable={signedPricingTable}
              depositDueDays={deposit?.dueDays ?? null}
              canEdit={canEdit}
              aiDraft={aiDraft}
              vyPending={vyDraftMutation.isPending}
              idempotencyEpoch={postSealState?.updatedAt ?? 'initial'}
              onRequestVyDraft={() => vyDraftMutation.mutate(vyDraftEpochRef.current)}
              onBeforeCreateProject={async () => {
                const latest = await postSealStateQuery.refetch({ throwOnError: true });
                return Boolean(latest.data && !latest.data.state.projectId);
              }}
              onProjectRecorded={async (projectId) => {
                await recordPostSealMutation.mutateAsync({ projectId });
                setHasPartialProjectKickoff(true);
              }}
              onProjectCreated={(created) => {
                setHasPartialProjectKickoff(false);
                setCreatedProject(created);
                recordPostSealMutation.mutate({ projectId: created.projectId });
              }}
            />
          </div>
        ) : null}

        {canEdit ? (
          <div
            className={`space-y-2${hasFinance || canShowProjectKickoff ? ' border-t border-border pt-2.5' : ''}`}
            data-testid="post-seal-acceptance-protocol-section"
          >
            <p className="font-medium text-foreground">{tProtocol('sectionTitle')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={protocolCurrencyUnsupported}
                aria-describedby={protocolCurrencyUnsupported ? protocolCurrencyNoteId : undefined}
                onClick={() => {
                  if (!protocolCurrencyUnsupported) setProtocolDialogOpen(true);
                }}
                data-testid="post-seal-acceptance-protocol-btn"
              >
                {tProtocol('openButton')}
              </Button>
            </div>
            {protocolCurrencyUnsupported ? (
              <p
                id={protocolCurrencyNoteId}
                className="text-warning"
                data-testid="post-seal-protocol-currency-unsupported-note"
              >
                {t('protocolCurrencyUnavailable', { currency: contractCurrency })}
              </p>
            ) : null}
            <AcceptanceLiquidationDialog
              open={protocolDialogOpen && !protocolCurrencyUnsupported}
              onOpenChange={setProtocolDialogOpen}
              slug={slug}
              envelope={envelope}
              parentContractValueVnd={contractCurrency === 'VND' ? contractAmount : null}
              buyerName={buyerName}
              buyerTaxCode={buyerTaxCode}
              canEdit={canEdit}
            />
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
                      {t('syncDealAmountLabel', { amount: f.money(targetDealAmount, dealSyncPlan.targetCurrency) })}
                    </Label>
                  </div>
                ) : dealSyncPlan.currencyMismatch ? (
                  <p className="text-warning" data-testid="post-seal-deal-currency-mismatch-note">
                    {t('dealAmountCurrencyMismatch', {
                      sourceCurrency: dealSyncPlan.targetCurrency,
                      dealCurrency: dealSyncPlan.dealCurrency,
                    })}
                  </p>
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
                {dealSyncPlan.currencyMismatch && hasCrm && canEdit ? (
                  <p className="text-warning" data-testid="post-seal-deal-currency-mismatch-note">
                    {t('dealAmountCurrencyMismatch', {
                      sourceCurrency: dealSyncPlan.targetCurrency,
                      dealCurrency: dealSyncPlan.dealCurrency,
                    })}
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
                    {t('syncDealAmountButton', { amount: f.money(targetDealAmount, dealSyncPlan.targetCurrency) })}
                  </Button>
                ) : null}
                {syncDealAmountMutation.error ? (
                  <ErrorText>{errorMessage(syncDealAmountMutation.error)}</ErrorText>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {canEdit ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2.5" data-testid="post-seal-ops-status-actions">
            {opsStatus === 'pending' ? (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  disabled={postSealStateUnavailable || recordPostSealMutation.isPending}
                  onClick={() =>
                    recordPostSealMutation.mutate(
                      { opsStatus: 'completed' },
                      { onSuccess: () => toast(t('opsStatusUpdatedToast')) },
                    )
                  }
                  data-testid="post-seal-ops-complete-btn"
                >
                  {t('opsMarkCompletedButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  disabled={postSealStateUnavailable || recordPostSealMutation.isPending}
                  onClick={() =>
                    recordPostSealMutation.mutate(
                      { opsStatus: 'skipped' },
                      { onSuccess: () => toast(t('opsStatusUpdatedToast')) },
                    )
                  }
                  data-testid="post-seal-ops-skip-btn"
                >
                  {t('opsSkipButton')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={postSealStateUnavailable || recordPostSealMutation.isPending}
                onClick={() =>
                  recordPostSealMutation.mutate(
                    { opsStatus: 'pending' },
                    { onSuccess: () => toast(t('opsStatusUpdatedToast')) },
                  )
                }
                data-testid="post-seal-ops-reopen-btn"
              >
                {t('opsReopenButton')}
              </Button>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
