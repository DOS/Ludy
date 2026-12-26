// SPDX-License-Identifier: AGPL-3.0-only
// 1-click unified Post-Seal Approval Drawer for sealed commercial contracts (Wave 54C, Slice 191, #13041).
// Executes checked post-seal actions (Confirm Obligations, Sync CRM Deal, Create Draft Invoice/Bill,
// Create Project Kickoff) or marks "No Ops Needed" (ops_status = "skipped") strictly on explicit human click.
// Optional 1-click Vy draft via sign.post_seal_draft; 100% AI-off deterministic checklist works identically.
// Never renders for confidential hr_contract or meeting_minutes envelopes.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  vietnamDate,
  vietnamToday,
  type Deal,
  type EInvoiceDraftSave,
  type PipelineStage,
  type Quote,
  type SalesOrder,
  type SalesOrderHandoff,
  type SalesOrderSummary,
  type SignPostSealContractDirection,
  type SignPostSealDraftResult,
  type SignPostSealPendingItem,
  type SignPostSealStateRecord,
  type SignPricingTableComputed,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { clientForOrg, errorMessage, getCurrentOrg, orpc, queryClient } from '../../lib/api.ts';
import { toUnits } from '../../lib/decimal.ts';
import { ApiError } from '../../lib/errors.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { invoiceInput, invoicePlan } from '../../lib/order-handoff.ts';
import { stagesForPipeline } from '../../lib/pipelines.ts';
import {
  signApi,
  type SignEnvelopeObligationRecordContract,
  type SignKycAttachmentSlotContract,
} from '../../lib/sign-api.ts';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import {
  buildPricingTableEInvoiceDraftSaveInput,
  extractSignedPricingTable,
} from '../../lib/sign-pricing-invoice.ts';
import {
  applyVyProjectKickoffSuggestion,
  buildDeterministicProjectKickoffDraft,
  buildProjectCreatePayload,
  buildProjectTaskCreatePayloads,
  type SignProjectKickoffDraft,
} from '../../lib/sign-project-kickoff.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { useLegalEntity } from '../entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

const RETRYABLE_SIGN_STATUSES = new Set<string>(['voided', 'declined', 'expired']);

function findWonPipelineStage(stages: readonly PipelineStage[] | undefined): PipelineStage | null {
  if (!stages || stages.length === 0) return null;
  const wonStages = stages.filter((stage) => stage.kind === 'won').sort((a, b) => a.position - b.position);
  return wonStages[0] ?? null;
}

function isPositiveMoneyAmount(value: string | null | undefined): boolean {
  if (!value || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return false;
  try {
    return toUnits(value.trim()) > 0n;
  } catch {
    return false;
  }
}

function normalizePostSealCurrency(code: string | null | undefined): string {
  const trimmed = code?.trim().toUpperCase();
  return trimmed && trimmed.length > 0 ? trimmed : 'VND';
}

function resolvePostSealCounterparty(input: {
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

function resolvePostSealContractAmount(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  quote: Quote | null;
  order: Pick<SalesOrderSummary, 'total' | 'currency'> | null;
  pricingTable?: { grandTotal: string; currency: string } | null | undefined;
}): { amount: string; currency: string } | null {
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

function resolvePostSealInvoiceCurrency(input: {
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

function isDraftSignEnvelopeStale(
  quote: Pick<Quote, 'status' | 'updatedAt' | 'sentAt' | 'sentPdfSha256' | 'hasSellerLogo'>,
  envelope: { status: SignEnvelopeStatus; createdAt: string; sourceSha256?: string | null | undefined } | null | undefined,
): boolean {
  if (!envelope || RETRYABLE_SIGN_STATUSES.has(envelope.status)) return false;
  if (
    quote.status === 'sent' &&
    envelope.sourceSha256 &&
    quote.sentPdfSha256 &&
    quote.hasSellerLogo === false &&
    envelope.sourceSha256.toLowerCase() !== quote.sentPdfSha256.toLowerCase()
  ) {
    return true;
  }
  const envelopeCreatedMs = Date.parse(envelope.createdAt);
  if (!Number.isFinite(envelopeCreatedMs)) return false;
  if (quote.status === 'draft') {
    if (!quote.updatedAt) return false;
    const quoteUpdatedMs = Date.parse(quote.updatedAt);
    return Number.isFinite(quoteUpdatedMs) && quoteUpdatedMs > envelopeCreatedMs;
  }
  if (quote.sentAt) {
    const quoteSentMs = Date.parse(quote.sentAt);
    return Number.isFinite(quoteSentMs) && quoteSentMs > envelopeCreatedMs;
  }
  return false;
}

function defaultSignedAcceptDate(
  quote: Pick<Quote, 'sentAt'>,
  envelope: { completedAt: string | null; updatedAt: string },
  today: string = vietnamToday(),
): string {
  const rawInstant = envelope.completedAt ?? envelope.updatedAt;
  let candidate = today;
  if (rawInstant) {
    const parsed = new Date(rawInstant);
    if (!Number.isNaN(parsed.getTime())) {
      candidate = vietnamDate(parsed);
    }
  }
  if (candidate > today) candidate = today;
  if (quote.sentAt) {
    const sentParsed = new Date(quote.sentAt);
    if (!Number.isNaN(sentParsed.getTime())) {
      const sentDay = vietnamDate(sentParsed);
      if (candidate < sentDay) candidate = sentDay;
    }
  }
  return candidate;
}

export type PostSealBundleActionKey =
  | 'confirmObligations'
  | 'syncCrmDeal'
  | 'createFinanceDraft'
  | 'createProjectKickoff';

export type StandaloneVatRateOption = '0%' | '5%' | '8%' | '10%' | 'KCT';

export interface PostSealBundleActionState {
  readonly available: boolean;
  readonly completed: boolean;
  readonly defaultChecked: boolean;
  readonly reason:
    | 'ready'
    | 'already_done'
    | 'partial_resume'
    | 'module_disabled'
    | 'not_applicable'
    | 'no_proposal'
    | 'quote_stale'
    | 'missing_amount_or_series'
    | 'currency_unsupported'
    | 'expense_manual_finance'
    | 'internal_no_finance';
}

export interface PostSealBundlePlan {
  readonly confirmObligations: PostSealBundleActionState;
  readonly syncCrmDeal: PostSealBundleActionState;
  readonly createFinanceDraft: PostSealBundleActionState;
  readonly createProjectKickoff: PostSealBundleActionState;
}

export interface PostSealBundleExecutionState {
  createdInvoiceDraftId: string | null;
  orderInvoiceAttempt: {
    key: string;
    input: { handoff: SalesOrderHandoff; lineNos?: number[] };
    skippedLines: number[];
  } | null;
  partialProjectId: string | null;
  frozenProjectDraft: SignProjectKickoffDraft | null;
  createdTaskKeys: Set<string>;
}

export interface StepRunReport {
  readonly key: PostSealBundleActionKey;
  readonly status: 'succeeded' | 'failed';
  readonly message?: string | undefined;
  readonly skippedLines?: readonly number[] | undefined;
}

export interface PostSealApprovalDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly slug: string;
  readonly item: SignPostSealPendingItem | null;
  readonly canEdit: boolean;
  readonly onCompleted?: ((envelopeId: string, status: 'completed' | 'skipped') => void) | undefined;
}

export function createPostSealExecutionState(): PostSealBundleExecutionState {
  return {
    createdInvoiceDraftId: null,
    orderInvoiceAttempt: null,
    partialProjectId: null,
    frozenProjectDraft: null,
    createdTaskKeys: new Set<string>(),
  };
}

/**
 * Resolves counterparty name & tax code, falling back to a confirmed obligation's counterpartyTaxCode
 * when CRM/KYC did not provide one and the buyer name matches (or comes from) the obligation.
 */
export function resolvePostSealDrawerCounterparty(input: {
  obligation: SignEnvelopeObligationRecordContract | null;
  kycItems: readonly SignKycAttachmentSlotContract[];
  quote: Quote | null;
  order: SalesOrder | null;
}): { buyerName: string | null; buyerTaxCode: string | null } {
  const base = resolvePostSealCounterparty(input);
  if (base.buyerTaxCode) return base;
  const oblTax = input.obligation?.counterpartyTaxCode?.trim() || null;
  if (!oblTax) return base;
  const oblName = input.obligation?.counterpartyName?.trim() || null;
  const namesCompatible = !base.buyerName || !oblName || base.buyerName.toLowerCase() === oblName.toLowerCase();
  return {
    buyerName: base.buyerName,
    buyerTaxCode: namesCompatible ? oblTax : null,
  };
}
/**
 * Returns whether the linked CRM quote or sales order is in a valid state to allow moving a deal to Won.
 * Blocks expired/rejected quotes and cancelled/unconfirmed orders (including an accepted quote whose order was cancelled).
 */
export function isCrmSourceEligibleForDealWin(input: {
  sourceKind: string;
  quote: Pick<Quote, 'status' | 'expired'> | null;
  order: Pick<SalesOrder, 'status'> | null;
  canAcceptQuote: boolean;
  hasLinkedConfirmedOrder: boolean;
}): boolean {
  if (input.sourceKind === 'crm_quote') {
    return input.canAcceptQuote || (input.quote?.status === 'accepted' && input.hasLinkedConfirmedOrder);
  }
  if (input.sourceKind === 'crm_order') {
    return input.order?.status === 'confirmed';
  }
  return false;
}

/**
 * Computes stale-quote status from the nested `envelope` object of a SignEnvelopeDetail response.
 */
export function isPostSealQuoteStale(
  quote: Quote | null,
  detail: { envelope?: { status: string; createdAt: string; sourceSha256?: string | null | undefined } | null } | null | undefined,
): boolean {
  const env = detail?.envelope ?? null;
  if (!quote || !env) return false;
  return isDraftSignEnvelopeStale(quote, {
    status: env.status as SignEnvelopeStatus,
    createdAt: env.createdAt,
    ...(env.sourceSha256 !== undefined ? { sourceSha256: env.sourceSha256 } : {}),
  });
}

function normalizeQueueSearch(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

/**
 * Confidential guard: hr_contract and meeting_minutes envelopes are never eligible
 * for the commercial Post-Seal Approval Drawer or Vy post_seal_draft.
 */
export function isEligiblePostSealApprovalItem(
  item: Pick<SignPostSealPendingItem, 'sourceKind'> | null | undefined,
): boolean {
  if (!item) return false;
  return item.sourceKind !== 'hr_contract' && item.sourceKind !== 'meeting_minutes';
}

/**
 * Diacritic-insensitive filter for pending post-seal items in the Smart View queue.
 */
export function filterPendingPostSealItems(
  items: readonly SignPostSealPendingItem[],
  searchQuery: string | null | undefined,
): SignPostSealPendingItem[] {
  const q = normalizeQueueSearch(searchQuery);
  const eligible = items.filter((item) => isEligiblePostSealApprovalItem(item));
  if (!q) return eligible;
  return eligible.filter(
    (item) =>
      normalizeQueueSearch(item.title).includes(q) ||
      normalizeQueueSearch(item.certificateCode).includes(q),
  );
}

/**
 * Exact BigInt whole-VND VAT breakdown matching Finance line-totals.ts (scale 0: round pre-VAT line
 * amount to whole VND first, then round VAT on the rounded pre-VAT amount so preview === saved draft).
 */
export function computeStandaloneVatBreakdown(input: {
  amount: string;
  vatRate: StandaloneVatRateOption;
  amountIncludesVat: boolean;
}): { unitPrice: string; vatAmount: string; grandTotal: string } {
  const pct =
    input.vatRate === '10%'
      ? 10n
      : input.vatRate === '8%'
        ? 8n
        : input.vatRate === '5%'
          ? 5n
          : 0n;
  const SCALE = 10_000n;
  const divRound = (n: bigint, d: bigint): bigint => (n * 2n + d) / (2n * d);
  const amountUnits = toUnits(input.amount.trim());
  const amountVnd = divRound(amountUnits, SCALE);
  if (pct === 0n) {
    const formatted = amountVnd.toString();
    return { unitPrice: formatted, vatAmount: '0', grandTotal: formatted };
  }
  const preVatVnd = input.amountIncludesVat
    ? divRound(amountVnd * 100n, 100n + pct)
    : amountVnd;
  const vatVnd = divRound(preVatVnd * pct, 100n);
  const grandTotalVnd = preVatVnd + vatVnd;
  return {
    unitPrice: preVatVnd.toString(),
    vatAmount: vatVnd.toString(),
    grandTotal: grandTotalVnd.toString(),
  };
}

/**
 * Projects a proposed obligation into a synthetic confirmed record for deterministic
 * project kickoff task generation when the user confirms obligations in the same click.
 */
export function projectConfirmedObligationFromProposal(
  obligation: SignEnvelopeObligationRecordContract | null,
): SignEnvelopeObligationRecordContract | null {
  if (!obligation || obligation.status !== 'proposed' || !obligation.proposal) {
    return obligation;
  }
  const prop = obligation.proposal;
  return {
    ...obligation,
    status: 'confirmed',
    counterpartyName: prop.counterpartyName ?? obligation.counterpartyName,
    counterpartyTaxCode: prop.counterpartyTaxCode ?? obligation.counterpartyTaxCode,
    effectiveDate: prop.effectiveDate ?? obligation.effectiveDate,
    expiryDate: prop.expiryDate ?? obligation.expiryDate,
    renewalNoticeDays: prop.renewalNoticeDays ?? obligation.renewalNoticeDays,
    autoRenew: Boolean(prop.autoRenew),
    contractValue: prop.contractValue ?? obligation.contractValue,
    currency: prop.currency || obligation.currency || 'VND',
    obligations: prop.obligations.map((o, idx) => ({
      id: `confirmed-${idx + 1}`,
      title: o.title,
      dueDate: o.dueDate ?? null,
      status: 'pending' as const,
      completedAt: null,
      pageNumber: o.pageNumber ?? null,
      quoteExcerpt: o.quoteExcerpt ?? null,
      proposedByAi: true,
    })),
  };
}

/**
 * Gate preventing Approve from running before all enabled queries succeed or while state is placeholder data.
 */
export function canSubmitPostSealBundle(input: {
  canEdit: boolean;
  isBusy: boolean;
  isAnyDataLoading: boolean;
  isAnyDataError: boolean;
}): boolean {
  return input.canEdit && !input.isBusy && !input.isAnyDataLoading && !input.isAnyDataError;
}

/**
 * Pure deterministic planner for the 4 unified bundle actions inside PostSealApprovalDrawer.
 * Works identically with AI on or off, respects stale-quote guards, prevents duplicate creation
 * when IDs are persisted, and supports resuming partial project kickoff tasks.
 */
export function buildPostSealBundlePlan(input: {
  sourceKind: string;
  contractDirection: SignPostSealContractDirection;
  state: Pick<
    SignPostSealStateRecord,
    'salesInvoiceDraftId' | 'expenseBillRefId' | 'projectId' | 'crmSyncedAt'
  >;
  modules: {
    hasFinance: boolean;
    hasCrm: boolean;
    hasProjects: boolean;
  };
  obligation: SignEnvelopeObligationRecordContract | null;
  canAcceptQuote: boolean;
  quoteIsStale?: boolean | undefined;
  canWinDeal: boolean;
  hasLinkedConfirmedOrder: boolean;
  willCreateOrderViaCrmSync?: boolean | undefined;
  hasSignedPricingTable?: boolean | undefined;
  contractAmount: string | null;
  pendingProposalAmount?: string | null | undefined;
  pendingProposalCurrency?: string | null | undefined;
  willConfirmObligations?: boolean | undefined;
  invoiceCurrency: string | null;
  hasDefaultInvoiceSeries: boolean;
  hasPendingProjectTasks?: boolean | undefined;
}): PostSealBundlePlan {
  const isCrmLinked = input.sourceKind === 'crm_quote' || input.sourceKind === 'crm_order';

  let confirmObligations: PostSealBundleActionState;
  if (input.obligation?.status === 'confirmed') {
    confirmObligations = {
      available: false,
      completed: true,
      defaultChecked: false,
      reason: 'already_done',
    };
  } else if (input.obligation?.status === 'proposed' && input.obligation.proposal) {
    // Unchecked by default so a human reviews the visible AI-extracted fields and source quotes first.
    confirmObligations = {
      available: true,
      completed: false,
      defaultChecked: false,
      reason: 'ready',
    };
  } else {
    confirmObligations = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'no_proposal',
    };
  }

  let syncCrmDeal: PostSealBundleActionState;
  if (!input.modules.hasCrm) {
    syncCrmDeal = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'module_disabled',
    };
  } else if (!isCrmLinked) {
    syncCrmDeal = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'not_applicable',
    };
  } else if (input.state.crmSyncedAt) {
    syncCrmDeal = {
      available: false,
      completed: true,
      defaultChecked: false,
      reason: 'already_done',
    };
  } else if (input.quoteIsStale) {
    syncCrmDeal = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'quote_stale',
    };
  } else if (input.canAcceptQuote || input.canWinDeal) {
    syncCrmDeal = {
      available: true,
      completed: false,
      defaultChecked: true,
      reason: 'ready',
    };
  } else {
    syncCrmDeal = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'not_applicable',
    };
  }

  const effectiveStandaloneAmount =
    input.contractAmount ??
    (input.willConfirmObligations &&
    (input.pendingProposalCurrency ?? 'VND').toUpperCase() === 'VND' &&
    isPositiveMoneyAmount(input.pendingProposalAmount)
      ? input.pendingProposalAmount ?? null
      : null);

  let createFinanceDraft: PostSealBundleActionState;
  if (!input.modules.hasFinance) {
    createFinanceDraft = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'module_disabled',
    };
  } else if (input.contractDirection === 'internal') {
    createFinanceDraft = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'internal_no_finance',
    };
  } else if (input.contractDirection === 'expense') {
    if (input.state.expenseBillRefId) {
      createFinanceDraft = {
        available: false,
        completed: true,
        defaultChecked: false,
        reason: 'already_done',
      };
    } else {
      createFinanceDraft = {
        available: false,
        completed: false,
        defaultChecked: false,
        reason: 'expense_manual_finance',
      };
    }
  } else if (input.state.salesInvoiceDraftId) {
    createFinanceDraft = {
      available: false,
      completed: true,
      defaultChecked: false,
      reason: 'already_done',
    };
  } else if (input.invoiceCurrency && input.invoiceCurrency !== 'VND') {
    createFinanceDraft = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'currency_unsupported',
    };
  } else if (
    isCrmLinked
      ? input.hasLinkedConfirmedOrder || Boolean(input.willCreateOrderViaCrmSync && input.canAcceptQuote && !input.quoteIsStale)
      : Boolean(input.hasSignedPricingTable && input.hasDefaultInvoiceSeries) ||
        (isPositiveMoneyAmount(effectiveStandaloneAmount) && input.hasDefaultInvoiceSeries)
  ) {
    createFinanceDraft = {
      available: true,
      completed: false,
      defaultChecked: true,
      reason: 'ready',
    };
  } else {
    createFinanceDraft = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'missing_amount_or_series',
    };
  }

  let createProjectKickoff: PostSealBundleActionState;
  if (!input.modules.hasProjects) {
    createProjectKickoff = {
      available: false,
      completed: false,
      defaultChecked: false,
      reason: 'module_disabled',
    };
  } else if (input.hasPendingProjectTasks) {
    createProjectKickoff = {
      available: true,
      completed: false,
      defaultChecked: true,
      reason: 'partial_resume',
    };
  } else if (input.state.projectId) {
    createProjectKickoff = {
      available: false,
      completed: true,
      defaultChecked: false,
      reason: 'already_done',
    };
  } else {
    createProjectKickoff = {
      available: true,
      completed: false,
      defaultChecked: true,
      reason: 'ready',
    };
  }

  return {
    confirmObligations,
    syncCrmDeal,
    createFinanceDraft,
    createProjectKickoff,
  };
}

/**
 * Builds a strict EInvoiceDraftSave payload for standalone VND revenue contracts
 * using exact BigInt VAT breakdown.
 */
export function buildStandalonePostSealEInvoicePayload(input: {
  draftId?: string | null | undefined;
  title: string;
  certificateCode?: string | null | undefined;
  descriptionOverride?: string | null | undefined;
  amount: string;
  vatRate: StandaloneVatRateOption;
  amountIncludesVat: boolean;
  seriesId: string | null;
  legalEntityId: string | null;
  buyerName: string | null;
  buyerTaxCode: string | null;
  date?: string | undefined;
}): EInvoiceDraftSave {
  const cleanName = input.buyerName?.trim().slice(0, 400) || null;
  const cleanTaxCode = input.buyerTaxCode?.trim().slice(0, 20) || null;
  const baseDescription =
    input.descriptionOverride?.trim() ||
    (input.certificateCode ? `${input.title} (${input.certificateCode})` : input.title);
  const breakdown = computeStandaloneVatBreakdown({
    amount: input.amount,
    vatRate: input.vatRate,
    amountIncludesVat: input.amountIncludesVat,
  });

  return {
    draftId: input.draftId ?? null,
    legalEntityId: input.legalEntityId,
    date: input.date ?? vietnamToday(),
    saleDate: null,
    lateReason: null,
    seriesId: input.seriesId,
    buyer: {
      kind: cleanTaxCode ? 'business' : 'individual',
      partyId: null,
      taxCode: cleanTaxCode,
      name: cleanName,
      address: null,
      email: null,
      identity: null,
    },
    lines: [
      {
        description: baseDescription.slice(0, 500),
        unit: null,
        quantity: '1',
        unitPrice: breakdown.unitPrice,
        vatRate: input.vatRate,
      },
    ],
  };
}

export interface ExecutePostSealBundleDeps {
  item: SignPostSealPendingItem;
  contractDirection: SignPostSealContractDirection;
  checked: Record<PostSealBundleActionKey, boolean>;
  bundlePlan: PostSealBundlePlan;
  execState: PostSealBundleExecutionState;
  attemptEpoch: string;
  obligation: SignEnvelopeObligationRecordContract | null;
  quote: Quote | null;
  quoteIsStale: boolean;
  canAcceptQuote: boolean;
  canWinDeal: boolean;
  deal: Deal | null;
  wonStageId: string | null;
  linkedConfirmedOrderId: string | null;
  signedPricingTable: SignPricingTableComputed | null;
  pricingLabels: { packageUnit: string; addonUnit: string; preSlice25AddonFallback: string };
  contractAmount: string | null;
  vatRate: StandaloneVatRateOption;
  amountIncludesVat: boolean;
  seriesId: string | null;
  legalEntityId: string | null;
  buyerName: string | null;
  buyerTaxCode: string | null;
  aiInvoiceDescription: string | null;
  projectDraft: SignProjectKickoffDraft | null;
  rebuildProjectDraftForConfirmedObligation?:
    | ((confirmedObligation: SignEnvelopeObligationRecordContract, buyerName: string | null) => SignProjectKickoffDraft)
    | undefined;
  errors: {
    quoteStale: string;
    missingAmountOrSeries: string;
    alreadyClosed: string;
  };
  api: {
    getPostSealState: (envelopeId: string) => Promise<{ state: SignPostSealStateRecord }>;
    recordPostSealAction: (input: {
      envelopeId: string;
      contractDirection?: SignPostSealContractDirection;
      salesInvoiceDraftId?: string | null;
      expenseBillRefId?: string | null;
      projectId?: string | null;
      crmSyncedAt?: string | null;
      opsStatus?: 'pending' | 'completed' | 'skipped';
    }) => Promise<{ state: SignPostSealStateRecord }>;
    batchConfirmObligations: (input: {
      items: Array<{
        envelopeId: string;
        counterpartyName?: string | null;
        counterpartyTaxCode?: string | null;
        effectiveDate?: string | null;
        expiryDate?: string | null;
        renewalNoticeDays?: number | null;
        autoRenew?: boolean;
        contractValue?: string | null;
        currency?: string;
        obligations?: Array<{
          title: string;
          dueDate?: string | null;
          status?: 'pending' | 'completed';
          pageNumber?: number | null;
          quoteExcerpt?: string | null;
          proposedByAi?: boolean;
        }>;
      }>;
    }) => Promise<unknown>;
    acceptQuote: (input: {
      quoteId: string;
      version: number;
      acceptedOn: string;
      acceptedVia: 'esign';
      acceptedEnvelopeId: string;
    }) => Promise<{ orderId: string | null }>;
    moveDeal: (input: { dealId: string; version: number; stageId: string }) => Promise<unknown>;
    orderHandoff: (input: { orderId: string }) => Promise<SalesOrderHandoff>;
    orderLines: (input: { orderIds: string[] }) => Promise<{
      orders: Array<{ orderId: string; lines: Array<{ lineNo: number }> }>;
    } | null>;
    createInvoiceFromOrder: (input: {
      handoff: SalesOrderHandoff;
      lineNos?: number[];
      idempotencyKey: string;
    }) => Promise<{ id: string }>;
    saveInvoiceDraft: (input: EInvoiceDraftSave) => Promise<{ id: string }>;
    createProject: (input: ReturnType<typeof buildProjectCreatePayload>) => Promise<{ projectId: string }>;
    createProjectTask: (input: ReturnType<typeof buildProjectTaskCreatePayloads>[number]) => Promise<unknown>;
  };
}

/**
 * Executes the checked post-seal bundle with fresh server-state pre-check, idempotent retry
 * for invoice drafts & order handoff, resumable project kickoff tasks, and strict CRM order routing.
 */
export async function executePostSealBundle(
  deps: ExecutePostSealBundleDeps,
): Promise<{ reports: StepRunReport[]; completedAll: boolean }> {
  const { item, contractDirection, checked, bundlePlan, execState, api } = deps;
  if (!isEligiblePostSealApprovalItem(item)) {
    throw new Error('Envelope is not eligible for post-seal handoff');
  }

  const freshStateRes = await api.getPostSealState(item.envelopeId);
  const freshState = freshStateRes.state;
  if (freshState.opsStatus !== 'pending') {
    throw new ApiError('CONFLICT', 409, deps.errors.alreadyClosed);
  }
  if (freshState.salesInvoiceDraftId) {
    execState.createdInvoiceDraftId = null;
    execState.orderInvoiceAttempt = null;
  }
  if (freshState.projectId && execState.partialProjectId !== freshState.projectId) {
    execState.partialProjectId = null;
    execState.frozenProjectDraft = null;
    execState.createdTaskKeys.clear();
  }

  const isCrmLinked = item.sourceKind === 'crm_quote' || item.sourceKind === 'crm_order';
  const reports: StepRunReport[] = [];
  let currentConfirmedOrderId = deps.linkedConfirmedOrderId;
  let effectiveStandaloneAmount = deps.contractAmount;
  let effectiveBuyerName = deps.buyerName;
  let effectiveBuyerTaxCode = deps.buyerTaxCode;
  let confirmedObligationThisRun: SignEnvelopeObligationRecordContract | null = null;
  let confirmObligationsFailedMessage: string | null = null;

  if (checked.confirmObligations && bundlePlan.confirmObligations.available && deps.obligation?.proposal) {
    try {
      const prop = deps.obligation.proposal;
      // Uses batch_confirm (which rejects already-confirmed, dismissed, or superseded rows with 409)
      // so a stale drawer can never overwrite terms another member already edited and confirmed.
      await api.batchConfirmObligations({
        items: [
          {
            envelopeId: item.envelopeId,
            counterpartyName: prop.counterpartyName ?? null,
            counterpartyTaxCode: prop.counterpartyTaxCode ?? null,
            effectiveDate: prop.effectiveDate ?? null,
            expiryDate: prop.expiryDate ?? null,
            renewalNoticeDays: prop.renewalNoticeDays ?? null,
            autoRenew: Boolean(prop.autoRenew),
            contractValue: prop.contractValue ?? null,
            currency: prop.currency || 'VND',
            obligations: prop.obligations.map((o) => ({
              title: o.title,
              dueDate: o.dueDate ?? null,
              status: 'pending' as const,
              pageNumber: o.pageNumber ?? null,
              quoteExcerpt: o.quoteExcerpt ?? null,
              proposedByAi: true,
            })),
          },
        ],
      });
      confirmedObligationThisRun = projectConfirmedObligationFromProposal(deps.obligation);
      if (
        !effectiveStandaloneAmount &&
        (prop.currency || 'VND').toUpperCase() === 'VND' &&
        isPositiveMoneyAmount(prop.contractValue)
      ) {
        effectiveStandaloneAmount = prop.contractValue ?? null;
      }
      const propName = prop.counterpartyName?.trim() || null;
      if (!effectiveBuyerName && propName) {
        effectiveBuyerName = propName;
      }
      if (!effectiveBuyerTaxCode && prop.counterpartyTaxCode?.trim()) {
        const namesCompatible =
          !effectiveBuyerName || !propName || effectiveBuyerName.toLowerCase() === propName.toLowerCase();
        if (namesCompatible) {
          effectiveBuyerTaxCode = prop.counterpartyTaxCode.trim();
        }
      }
      reports.push({ key: 'confirmObligations', status: 'succeeded' });
    } catch (err) {
      confirmObligationsFailedMessage = errorMessage(err);
      reports.push({ key: 'confirmObligations', status: 'failed', message: confirmObligationsFailedMessage });
    }
  }

  if (checked.syncCrmDeal && bundlePlan.syncCrmDeal.available && !freshState.crmSyncedAt) {
    try {
      if (deps.quoteIsStale && deps.quote && deps.quote.status === 'sent') {
        throw new ApiError('SIGN_ENVELOPE_STALE', 409, deps.errors.quoteStale);
      }
      if (deps.canAcceptQuote && deps.quote) {
        const acceptedOn = defaultSignedAcceptDate(deps.quote, {
          completedAt: item.completedAt,
          updatedAt: item.state.updatedAt ?? item.completedAt ?? new Date().toISOString(),
        });
        const accepted = await api.acceptQuote({
          quoteId: deps.quote.id,
          version: deps.quote.version,
          acceptedOn,
          acceptedVia: 'esign',
          acceptedEnvelopeId: item.envelopeId,
        });
        if (accepted.orderId) {
          currentConfirmedOrderId = accepted.orderId;
        }
      }
      if (deps.canWinDeal && deps.deal && deps.wonStageId) {
        await api.moveDeal({
          dealId: deps.deal.id,
          version: deps.deal.version,
          stageId: deps.wonStageId,
        });
      }
      await api.recordPostSealAction({
        envelopeId: item.envelopeId,
        contractDirection,
        crmSyncedAt: new Date().toISOString(),
      });
      reports.push({ key: 'syncCrmDeal', status: 'succeeded' });
    } catch (err) {
      reports.push({ key: 'syncCrmDeal', status: 'failed', message: errorMessage(err) });
    }
  }

  if (checked.createFinanceDraft && bundlePlan.createFinanceDraft.available) {
    if (freshState.salesInvoiceDraftId) {
      execState.createdInvoiceDraftId = null;
      execState.orderInvoiceAttempt = null;
      reports.push({ key: 'createFinanceDraft', status: 'succeeded' });
    } else {
      try {
        let draftId = execState.createdInvoiceDraftId;
        let skippedOrderLines: number[] = execState.orderInvoiceAttempt?.skippedLines ?? [];
        if (isCrmLinked) {
          if (!draftId) {
            if (!currentConfirmedOrderId) {
              throw new ApiError('ORDER_NOTHING_TO_INVOICE', 409, deps.errors.missingAmountOrSeries);
            }
            if (!execState.orderInvoiceAttempt) {
              const handoff = await api.orderHandoff({ orderId: currentConfirmedOrderId });
              const freshLines = await api.orderLines({ orderIds: [currentConfirmedOrderId] }).catch(() => null);
              const heldNow = new Set(
                (freshLines?.orders.find((o) => o.orderId === currentConfirmedOrderId)?.lines ?? []).map(
                  (l) => l.lineNo,
                ),
              );
              const built = invoiceInput(handoff, heldNow);
              if (built === null) {
                throw new ApiError(
                  heldNow.size > 0 ? 'ORDER_LINE_ALREADY_INVOICED' : 'ORDER_NOTHING_TO_INVOICE',
                  409,
                  null,
                );
              }
              execState.orderInvoiceAttempt = {
                key: crypto.randomUUID(),
                input: built,
                skippedLines: invoicePlan(handoff.lines, heldNow).skipped,
              };
            }
            skippedOrderLines = execState.orderInvoiceAttempt.skippedLines;
            try {
              const draft = await api.createInvoiceFromOrder({
                ...execState.orderInvoiceAttempt.input,
                idempotencyKey: execState.orderInvoiceAttempt.key,
              });
              draftId = draft.id;
              execState.createdInvoiceDraftId = draftId;
            } catch (orderErr) {
              const status =
                orderErr instanceof ApiError
                  ? orderErr.status
                  : typeof (orderErr as { status?: unknown } | null)?.status === 'number'
                    ? ((orderErr as { status: number }).status)
                    : null;
              if (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429) {
                execState.orderInvoiceAttempt = null;
              }
              throw orderErr;
            }
          }
        } else if (contractDirection === 'revenue' && deps.signedPricingTable) {
          // Pass existing draftId on retry so edits update the same draft in place with zero duplicates.
          const payload = buildPricingTableEInvoiceDraftSaveInput({
            computed: deps.signedPricingTable,
            seriesId: deps.seriesId,
            legalEntityId: deps.legalEntityId,
            buyerName: effectiveBuyerName,
            buyerTaxCode: effectiveBuyerTaxCode,
            draftId,
            labels: deps.pricingLabels,
          });
          const draft = await api.saveInvoiceDraft(payload);
          draftId = draft.id;
          execState.createdInvoiceDraftId = draftId;
        } else if (
          contractDirection === 'revenue' &&
          effectiveStandaloneAmount &&
          isPositiveMoneyAmount(effectiveStandaloneAmount)
        ) {
          // Pass existing draftId on retry so changed VAT rate/inclusive toggles update in place.
          const payload = buildStandalonePostSealEInvoicePayload({
            draftId,
            title: item.title,
            certificateCode: item.certificateCode,
            descriptionOverride: deps.aiInvoiceDescription,
            amount: effectiveStandaloneAmount,
            vatRate: deps.vatRate,
            amountIncludesVat: deps.amountIncludesVat,
            seriesId: deps.seriesId,
            legalEntityId: deps.legalEntityId,
            buyerName: effectiveBuyerName,
            buyerTaxCode: effectiveBuyerTaxCode,
          });
          const draft = await api.saveInvoiceDraft(payload);
          draftId = draft.id;
          execState.createdInvoiceDraftId = draftId;
        }
        if (!draftId) {
          throw new Error(deps.errors.missingAmountOrSeries);
        }
        await api.recordPostSealAction({
          envelopeId: item.envelopeId,
          contractDirection,
          salesInvoiceDraftId: draftId,
        });
        execState.createdInvoiceDraftId = null;
        execState.orderInvoiceAttempt = null;
        reports.push({
          key: 'createFinanceDraft',
          status: 'succeeded',
          ...(skippedOrderLines.length > 0 ? { skippedLines: skippedOrderLines } : {}),
        });
      } catch (err) {
        reports.push({ key: 'createFinanceDraft', status: 'failed', message: errorMessage(err) });
      }
    }
  }

  if (checked.createProjectKickoff && bundlePlan.createProjectKickoff.available && (execState.frozenProjectDraft ?? deps.projectDraft)) {
    if (confirmObligationsFailedMessage !== null) {
      // Never create a project from unconfirmed AI obligation proposals when confirmation failed.
      reports.push({
        key: 'createProjectKickoff',
        status: 'failed',
        message: confirmObligationsFailedMessage,
      });
    } else if (freshState.projectId && execState.partialProjectId !== freshState.projectId) {
      // Another tab or user already created and recorded a project for this envelope; never add duplicate tasks.
      execState.partialProjectId = null;
      execState.frozenProjectDraft = null;
      execState.createdTaskKeys.clear();
      reports.push({ key: 'createProjectKickoff', status: 'succeeded' });
    } else {
      try {
        const nonce = deps.attemptEpoch || `drawer:${item.envelopeId}`;
        const rebuiltFromConfirmed =
          confirmedObligationThisRun && deps.rebuildProjectDraftForConfirmedObligation
            ? deps.rebuildProjectDraftForConfirmedObligation(confirmedObligationThisRun, effectiveBuyerName)
            : null;
        const activeProjectDraft = execState.frozenProjectDraft ?? rebuiltFromConfirmed ?? deps.projectDraft!;
        if (!execState.frozenProjectDraft) {
          execState.frozenProjectDraft = activeProjectDraft;
        }
        let projectId = execState.partialProjectId;
        if (!projectId) {
          const projectPayload = buildProjectCreatePayload({
            envelopeId: item.envelopeId,
            attemptNonce: nonce,
            projectName: activeProjectDraft.projectName,
            projectDescription: activeProjectDraft.projectDescription,
          });
          const created = await api.createProject(projectPayload);
          projectId = created.projectId;
          execState.partialProjectId = projectId;
        }
        if (freshState.projectId !== projectId) {
          await api.recordPostSealAction({
            envelopeId: item.envelopeId,
            contractDirection,
            projectId,
          });
        }
        const taskPayloads = buildProjectTaskCreatePayloads({
          envelopeId: item.envelopeId,
          attemptNonce: nonce,
          projectId,
          tasks: activeProjectDraft.tasks,
        });
        for (const taskPayload of taskPayloads) {
          if (execState.createdTaskKeys.has(taskPayload.idempotencyKey)) {
            continue;
          }
          await api.createProjectTask(taskPayload);
          execState.createdTaskKeys.add(taskPayload.idempotencyKey);
        }
        execState.partialProjectId = null;
        execState.frozenProjectDraft = null;
        execState.createdTaskKeys.clear();
        reports.push({ key: 'createProjectKickoff', status: 'succeeded' });
      } catch (err) {
        if (!execState.partialProjectId) {
          execState.frozenProjectDraft = null;
        }
        reports.push({ key: 'createProjectKickoff', status: 'failed', message: errorMessage(err) });
      }
    }
  }

  const failed = reports.filter((r) => r.status === 'failed');
  const hasSkippedOrderLines = reports.some((r) => (r.skippedLines?.length ?? 0) > 0);
  const hasUnfinishedPartialWork =
    execState.partialProjectId !== null ||
    (execState.createdInvoiceDraftId !== null && checked.createFinanceDraft && bundlePlan.createFinanceDraft.available);
  if (failed.length === 0 && !hasUnfinishedPartialWork && !hasSkippedOrderLines) {
    await api.recordPostSealAction({
      envelopeId: item.envelopeId,
      contractDirection,
      opsStatus: 'completed',
    });
  }
  return {
    reports,
    completedAll: failed.length === 0 && !hasUnfinishedPartialWork && !hasSkippedOrderLines,
  };
}

/**
 * Dismisses a pending post-seal contract (ops_status = "skipped") only after confirming
 * the server state is still pending, preventing a stale drawer from overwriting a completed handoff.
 */
export async function executePostSealDismiss(deps: {
  item: SignPostSealPendingItem;
  contractDirection: SignPostSealContractDirection;
  alreadyClosedError: string;
  api: {
    getPostSealState: (envelopeId: string) => Promise<{ state: SignPostSealStateRecord }>;
    recordPostSealAction: (input: {
      envelopeId: string;
      contractDirection?: SignPostSealContractDirection;
      opsStatus?: 'pending' | 'completed' | 'skipped';
    }) => Promise<{ state: SignPostSealStateRecord }>;
  };
}): Promise<{ state: SignPostSealStateRecord }> {
  if (!isEligiblePostSealApprovalItem(deps.item)) {
    throw new Error('Envelope is not eligible for post-seal handoff');
  }
  const fresh = await deps.api.getPostSealState(deps.item.envelopeId);
  if (fresh.state.opsStatus !== 'pending') {
    throw new ApiError('CONFLICT', 409, deps.alreadyClosedError);
  }
  return deps.api.recordPostSealAction({
    envelopeId: deps.item.envelopeId,
    contractDirection: deps.contractDirection,
    opsStatus: 'skipped',
  });
}

function safeInstalledModules(): string[] {
  try {
    const mods = installedModules();
    return Array.isArray(mods) ? mods : [];
  } catch {
    return [];
  }
}

async function invalidatePostSealQueries(envelopeId: string): Promise<void> {
  const tasks: Array<Promise<unknown>> = [
    queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-pending-list'] }),
    queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelopeId] }),
    queryClient.invalidateQueries({ queryKey: ['sign', 'obligation', envelopeId] }),
    queryClient.invalidateQueries({ queryKey: ['sign', 'renewals'] }),
    queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
    queryClient.invalidateQueries({ queryKey: ['today'] }),
  ];
  try {
    tasks.push(queryClient.invalidateQueries({ queryKey: orpc.today.list.key() }));
  } catch {
    // Test mocks may omit orpc.today.list.key
  }
  await Promise.all(tasks);
}

export function PostSealApprovalDrawer({
  open,
  onOpenChange,
  slug,
  item,
  canEdit,
  onCompleted,
}: PostSealApprovalDrawerProps) {
  const t = useTranslations('sign.postSealApprovalDrawer');
  const tBridge = useTranslations('sign.postSealBridge');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  useModulesVersion();

  const eligible = open && isEligiblePostSealApprovalItem(item);
  const envelopeId = eligible && item ? item.envelopeId : '';
  const modules = eligible ? safeInstalledModules() : [];
  const hasFinance = modules.includes('finance');
  const hasCrm = modules.includes('crm');
  const hasProjects = modules.includes('projects');
  const isCrmLinked = Boolean(item && (item.sourceKind === 'crm_quote' || item.sourceKind === 'crm_order'));
  const isStandalone = Boolean(item && item.sourceKind === 'standalone');

  const { entityId } = useLegalEntity(slug);
  const aiAvailability = useAiAvailability('sign', { enabled: eligible });

  const [directionOverride, setDirectionOverride] = useState<SignPostSealContractDirection | null>(null);
  const [aiDraft, setAiDraft] = useState<SignPostSealDraftResult | null>(null);
  const [standaloneVatRate, setStandaloneVatRate] = useState<StandaloneVatRateOption>('10%');
  const [amountIncludesVat, setAmountIncludesVat] = useState(false);
  const [checkedMap, setCheckedMap] = useState<Record<PostSealBundleActionKey, boolean>>({
    confirmObligations: false,
    syncCrmDeal: false,
    createFinanceDraft: false,
    createProjectKickoff: false,
  });
  const [userTouchedKeys, setUserTouchedKeys] = useState<ReadonlySet<PostSealBundleActionKey>>(() => new Set());
  const [stepReports, setStepReports] = useState<readonly StepRunReport[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [hasPendingProjectTasks, setHasPendingProjectTasks] = useState(false);
  const activeEnvelopeIdRef = useRef<string>('');
  activeEnvelopeIdRef.current = envelopeId;
  const execByEnvelopeRef = useRef<
    Map<string, { state: PostSealBundleExecutionState; epoch: string }>
  >(new Map());
  const attemptEpochRef = useRef<string>('');
  const execStateRef = useRef<PostSealBundleExecutionState>(createPostSealExecutionState());

  useEffect(() => {
    execByEnvelopeRef.current.clear();
  }, [slug]);

  useEffect(() => {
    if (!eligible || !item) return;
    setDirectionOverride(null);
    setAiDraft(null);
    setStandaloneVatRate('10%');
    setAmountIncludesVat(false);
    setUserTouchedKeys(new Set());
    setStepReports([]);
    setSubmitError(null);
    let entry = execByEnvelopeRef.current.get(item.envelopeId);
    if (!entry) {
      entry = {
        state: createPostSealExecutionState(),
        epoch: `drawer:${item.envelopeId}:${Date.now()}`,
      };
      execByEnvelopeRef.current.set(item.envelopeId, entry);
    }
    execStateRef.current = entry.state;
    attemptEpochRef.current = entry.epoch;
    setHasPendingProjectTasks(entry.state.partialProjectId !== null);
  }, [eligible, item?.envelopeId]);

  const postSealStateQuery = useQuery({
    queryKey: ['sign', 'post-seal-state', envelopeId],
    queryFn: () => signApi.getPostSealState(envelopeId),
    enabled: eligible && Boolean(envelopeId),
    ...(item ? { placeholderData: { state: item.state } } : {}),
    retry: false,
  });

  const envelopeDetailQuery = useQuery({
    queryKey: ['sign', 'envelope-detail-post-seal', envelopeId],
    queryFn: () => signApi.getEnvelope(envelopeId),
    enabled: eligible && Boolean(envelopeId),
    retry: false,
  });

  const obligationQuery = useQuery({
    queryKey: ['sign', 'obligation', envelopeId],
    queryFn: () => signApi.getObligation(envelopeId),
    enabled: eligible && Boolean(envelopeId),
    retry: false,
  });

  const kycQuery = useQuery({
    queryKey: ['sign', 'post-seal-kyc', envelopeId],
    queryFn: () => signApi.listKycChecks(envelopeId),
    enabled: eligible && Boolean(envelopeId),
    retry: false,
  });

  const quoteQueryEnabled = Boolean(eligible && hasCrm && item?.sourceKind === 'crm_quote' && item?.sourceId);
  const quoteQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: item?.sourceId ?? '' } }),
    enabled: quoteQueryEnabled,
    retry: false,
  });

  const directOrderQueryEnabled = Boolean(eligible && hasCrm && item?.sourceKind === 'crm_order' && item?.sourceId);
  const directOrderQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId: item?.sourceId ?? '' } }),
    enabled: directOrderQueryEnabled,
    retry: false,
  });

  const dealId = quoteQuery.data?.dealId ?? directOrderQuery.data?.dealId ?? null;
  const dealQueryEnabled = Boolean(eligible && hasCrm && dealId);

  const dealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: dealId ?? '' } }),
    enabled: dealQueryEnabled,
    retry: false,
  });

  const stagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: dealQueryEnabled,
    retry: false,
  });

  const dealOrdersQueryEnabled = Boolean(
    eligible && hasCrm && item?.sourceKind === 'crm_quote' && dealId && quoteQuery.data?.status === 'accepted',
  );
  const dealOrdersQuery = useQuery({
    ...orpc.crm.salesOrders.byDeal.queryOptions({ input: { dealId: dealId ?? '' } }),
    enabled: dealOrdersQueryEnabled,
    retry: false,
  });

  const seriesQueryEnabled = Boolean(eligible && hasFinance);
  const seriesQuery = useQuery({
    ...orpc.einvoice.series.list.queryOptions(),
    enabled: seriesQueryEnabled,
    retry: false,
  });

  const isAnyDataLoading = Boolean(
    postSealStateQuery.isPending ||
      postSealStateQuery.isPlaceholderData ||
      envelopeDetailQuery.isPending ||
      obligationQuery.isPending ||
      kycQuery.isPending ||
      (quoteQueryEnabled && quoteQuery.isPending) ||
      (directOrderQueryEnabled && directOrderQuery.isPending) ||
      (dealQueryEnabled && (dealQuery.isPending || stagesQuery.isPending)) ||
      (dealOrdersQueryEnabled && dealOrdersQuery.isPending) ||
      (seriesQueryEnabled && seriesQuery.isPending),
  );

  const isAnyDataError = Boolean(
    postSealStateQuery.isError ||
      envelopeDetailQuery.isError ||
      obligationQuery.isError ||
      kycQuery.isError ||
      (quoteQueryEnabled && quoteQuery.isError) ||
      (directOrderQueryEnabled && directOrderQuery.isError) ||
      (dealQueryEnabled && (dealQuery.isError || stagesQuery.isError)) ||
      (dealOrdersQueryEnabled && dealOrdersQuery.isError) ||
      (seriesQueryEnabled && seriesQuery.isError),
  );

  const refetchAllQueries = () => {
    void postSealStateQuery.refetch();
    void envelopeDetailQuery.refetch();
    void obligationQuery.refetch();
    void kycQuery.refetch();
    if (quoteQueryEnabled) void quoteQuery.refetch();
    if (directOrderQueryEnabled) void directOrderQuery.refetch();
    if (dealQueryEnabled) {
      void dealQuery.refetch();
      void stagesQuery.refetch();
    }
    if (dealOrdersQueryEnabled) void dealOrdersQuery.refetch();
    if (seriesQueryEnabled) void seriesQuery.refetch();
  };

  const liveState: SignPostSealStateRecord | null = postSealStateQuery.data?.state ?? item?.state ?? null;
  const contractDirection: SignPostSealContractDirection = isCrmLinked
    ? 'revenue'
    : (directionOverride ?? liveState?.contractDirection ?? 'revenue');

  const envelopeDetail = envelopeDetailQuery.data?.envelope ?? null;
  const signedPricingTable = useMemo(
    () => extractSignedPricingTable(envelopeDetailQuery.data?.fields),
    [envelopeDetailQuery.data?.fields],
  );
  const obligation: SignEnvelopeObligationRecordContract | null = obligationQuery.data?.obligation ?? null;
  const kycItems: readonly SignKycAttachmentSlotContract[] = kycQuery.data?.items ?? [];
  const quote: Quote | null = quoteQuery.data ?? null;
  const order: SalesOrder | null = directOrderQuery.data ?? null;
  const deal: Deal | null = dealQuery.data ?? null;
  const wonStage = findWonPipelineStage(
    stagesQuery.data ? stagesForPipeline(stagesQuery.data, deal?.pipelineId) : undefined,
  );

  const quoteIsStale = isPostSealQuoteStale(quote, envelopeDetailQuery.data);

  const linkedOrderSummary: SalesOrderSummary | null = useMemo(() => {
    if (directOrderQuery.data) return directOrderQuery.data;
    if (!quote || !dealOrdersQuery.data) return null;
    return dealOrdersQuery.data.find((o) => o.quoteId === quote.id && o.status === 'confirmed') ?? null;
  }, [directOrderQuery.data, quote, dealOrdersQuery.data]);

  const linkedConfirmedOrderId =
    linkedOrderSummary && linkedOrderSummary.status === 'confirmed' ? linkedOrderSummary.id : null;

  const { buyerName, buyerTaxCode } = resolvePostSealDrawerCounterparty({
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
  const invoiceCurrency = resolvePostSealInvoiceCurrency({
    sourceKind: item?.sourceKind ?? 'standalone',
    order: effectiveOrder,
    quote,
    obligation,
    pricingTable: signedPricingTable,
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

  const canAcceptQuote = Boolean(hasCrm && canEdit && quote && quote.status === 'sent' && !quote.expired && !quoteIsStale);
  const canWinDeal = Boolean(
    hasCrm &&
      canEdit &&
      deal &&
      deal.stageKind === 'open' &&
      wonStage &&
      isCrmSourceEligibleForDealWin({
        sourceKind: item?.sourceKind ?? 'standalone',
        quote,
        order,
        canAcceptQuote,
        hasLinkedConfirmedOrder: Boolean(linkedConfirmedOrderId),
      }),
  );

  const willCreateOrderViaCrmSync = Boolean(
    canAcceptQuote && (!userTouchedKeys.has('syncCrmDeal') || checkedMap.syncCrmDeal),
  );
  const willConfirmObligations = Boolean(
    obligation?.status === 'proposed' && obligation.proposal && checkedMap.confirmObligations,
  );

  const bundlePlan = useMemo(
    () =>
      buildPostSealBundlePlan({
        sourceKind: item?.sourceKind ?? 'standalone',
        contractDirection,
        state: liveState ?? {
          salesInvoiceDraftId: null,
          expenseBillRefId: null,
          projectId: null,
          crmSyncedAt: null,
        },
        modules: { hasFinance, hasCrm, hasProjects },
        obligation,
        canAcceptQuote,
        quoteIsStale,
        canWinDeal,
        hasLinkedConfirmedOrder: Boolean(linkedConfirmedOrderId),
        willCreateOrderViaCrmSync,
        hasSignedPricingTable: Boolean(signedPricingTable),
        contractAmount,
        pendingProposalAmount: obligation?.proposal?.contractValue ?? null,
        pendingProposalCurrency: obligation?.proposal?.currency ?? null,
        willConfirmObligations,
        invoiceCurrency,
        hasDefaultInvoiceSeries: Boolean(defaultSeries),
        hasPendingProjectTasks,
      }),
    [
      item?.sourceKind,
      contractDirection,
      liveState,
      hasFinance,
      hasCrm,
      hasProjects,
      obligation,
      canAcceptQuote,
      quoteIsStale,
      canWinDeal,
      linkedConfirmedOrderId,
      willCreateOrderViaCrmSync,
      signedPricingTable,
      contractAmount,
      willConfirmObligations,
      invoiceCurrency,
      defaultSeries,
      hasPendingProjectTasks,
    ],
  );

  useEffect(() => {
    if (!eligible) return;
    setCheckedMap((prev) => ({
      confirmObligations: userTouchedKeys.has('confirmObligations')
        ? prev.confirmObligations && bundlePlan.confirmObligations.available
        : bundlePlan.confirmObligations.defaultChecked,
      syncCrmDeal: userTouchedKeys.has('syncCrmDeal')
        ? prev.syncCrmDeal && bundlePlan.syncCrmDeal.available
        : bundlePlan.syncCrmDeal.defaultChecked,
      createFinanceDraft: userTouchedKeys.has('createFinanceDraft')
        ? prev.createFinanceDraft && bundlePlan.createFinanceDraft.available
        : bundlePlan.createFinanceDraft.defaultChecked,
      createProjectKickoff: userTouchedKeys.has('createProjectKickoff')
        ? prev.createProjectKickoff && bundlePlan.createProjectKickoff.available
        : bundlePlan.createProjectKickoff.defaultChecked,
    }));
  }, [eligible, bundlePlan, userTouchedKeys]);

  const obligationForKickoffPreview = useMemo(
    () => (willConfirmObligations ? projectConfirmedObligationFromProposal(obligation) : obligation),
    [willConfirmObligations, obligation],
  );

  const projectDraftPreview = useMemo(() => {
    if (!item) return null;
    const base = buildDeterministicProjectKickoffDraft({
      envelope: {
        id: item.envelopeId,
        title: item.title,
        certificateCode: item.certificateCode,
        completedAt: item.completedAt,
        createdAt: envelopeDetail?.createdAt ?? item.completedAt ?? new Date().toISOString(),
      },
      buyerName: buyerName ?? (willConfirmObligations ? obligation?.proposal?.counterpartyName ?? null : null),
      obligation: obligationForKickoffPreview,
      pricingTable: signedPricingTable,
      depositDueDays: null,
      locale,
    });
    return aiDraft?.projectKickoff ? applyVyProjectKickoffSuggestion(base, aiDraft.projectKickoff) : base;
  }, [
    item,
    envelopeDetail?.createdAt,
    buyerName,
    willConfirmObligations,
    obligation?.proposal?.counterpartyName,
    obligationForKickoffPreview,
    signedPricingTable,
    locale,
    aiDraft,
  ]);

  const standaloneAmountForPreview =
    contractAmount ??
    (willConfirmObligations &&
    (obligation?.proposal?.currency ?? 'VND').toUpperCase() === 'VND' &&
    isPositiveMoneyAmount(obligation?.proposal?.contractValue)
      ? obligation?.proposal?.contractValue ?? null
      : null);

  const standaloneVatPreview = useMemo(() => {
    if (isCrmLinked || signedPricingTable || contractDirection !== 'revenue' || !standaloneAmountForPreview) {
      return null;
    }
    if (!isPositiveMoneyAmount(standaloneAmountForPreview)) return null;
    return computeStandaloneVatBreakdown({
      amount: standaloneAmountForPreview,
      vatRate: standaloneVatRate,
      amountIncludesVat,
    });
  }, [isCrmLinked, signedPricingTable, contractDirection, standaloneAmountForPreview, standaloneVatRate, amountIncludesVat]);

  const vyDraftMutation = useMutation({
    mutationFn: (vars: { targetEnvelopeId: string; isStandaloneTarget: boolean }) =>
      signApi.draftPostSealSummary(vars.targetEnvelopeId, locale),
    onSuccess: (res, vars) => {
      if (activeEnvelopeIdRef.current !== vars.targetEnvelopeId) {
        return;
      }
      setAiDraft(res);
      toast(t('vyDraftReadyToast'));
    },
    onError: (err, vars) => {
      if (activeEnvelopeIdRef.current !== vars.targetEnvelopeId) {
        return;
      }
      toast(errorMessage(err), 'error');
    },
  });

  const approveBundleMutation = useMutation({
    mutationFn: async (vars: { submittedItem: SignPostSealPendingItem }) => {
      const submittedItem = vars.submittedItem;
      if (!isEligiblePostSealApprovalItem(submittedItem)) {
        throw new Error('Envelope is not eligible for post-seal handoff');
      }
      setSubmitError(null);
      const scopedSlug = slug;
      const scopedClient = clientForOrg(scopedSlug);
      const assertSameOrg = () => {
        const liveOrg = getCurrentOrg();
        if (liveOrg !== null && liveOrg !== scopedSlug) {
          throw new ApiError('CONFLICT', 409, t('alreadyClosedConflict'));
        }
      };
      return executePostSealBundle({
        item: submittedItem,
        contractDirection,
        checked: checkedMap,
        bundlePlan,
        execState: execStateRef.current,
        attemptEpoch: attemptEpochRef.current,
        obligation,
        quote,
        quoteIsStale,
        canAcceptQuote,
        canWinDeal,
        deal,
        wonStageId: wonStage?.id ?? null,
        linkedConfirmedOrderId,
        signedPricingTable,
        pricingLabels: {
          packageUnit: tBridge('pricingPackageUnit'),
          addonUnit: tBridge('pricingAddonUnit'),
          preSlice25AddonFallback: tBridge('pricingLegacyAddonFallback'),
        },
        contractAmount,
        vatRate: standaloneVatRate,
        amountIncludesVat,
        seriesId: defaultSeries?.id ?? null,
        legalEntityId: entityId ?? null,
        buyerName,
        buyerTaxCode,
        aiInvoiceDescription: aiDraft?.invoiceDescription ?? null,
        projectDraft: projectDraftPreview,
        rebuildProjectDraftForConfirmedObligation: aiDraft?.projectKickoff
          ? undefined
          : (confirmedObl, resolvedBuyer) =>
              buildDeterministicProjectKickoffDraft({
                envelope: {
                  id: submittedItem.envelopeId,
                  title: submittedItem.title,
                  certificateCode: submittedItem.certificateCode,
                  completedAt: submittedItem.completedAt,
                  createdAt: envelopeDetail?.createdAt ?? submittedItem.completedAt ?? new Date().toISOString(),
                },
                buyerName: resolvedBuyer,
                obligation: confirmedObl,
                pricingTable: signedPricingTable,
                depositDueDays: null,
                locale,
              }),
        errors: {
          quoteStale: t('reasons.quoteStale'),
          missingAmountOrSeries: t('reasons.missingAmountOrSeries'),
          alreadyClosed: t('alreadyClosedConflict'),
        },
        api: {
          getPostSealState: (id) => {
            assertSameOrg();
            return scopedClient.sign.post_seal.get({ envelopeId: id });
          },
          recordPostSealAction: (input) => {
            assertSameOrg();
            return scopedClient.sign.post_seal.record_action({
              ...input,
              idempotencyKey: crypto.randomUUID(),
            });
          },
          batchConfirmObligations: (input) => {
            assertSameOrg();
            return scopedClient.sign.obligation.batch_confirm({
              ...input,
              idempotencyKey: crypto.randomUUID(),
            });
          },
          acceptQuote: (input) => {
            assertSameOrg();
            return scopedClient.crm.quotes.accept(input);
          },
          moveDeal: (input) => {
            assertSameOrg();
            return scopedClient.crm.deals.move(input);
          },
          orderHandoff: (input) => {
            assertSameOrg();
            return scopedClient.crm.salesOrders.handoff(input);
          },
          orderLines: (input) => {
            assertSameOrg();
            return scopedClient.einvoice.drafts.orderLines(input);
          },
          createInvoiceFromOrder: (input) => {
            assertSameOrg();
            return scopedClient.einvoice.drafts.fromOrder(input);
          },
          saveInvoiceDraft: (input) => {
            assertSameOrg();
            return scopedClient.einvoice.drafts.save(input);
          },
          createProject: (input) => {
            assertSameOrg();
            return scopedClient.projects.create(input);
          },
          createProjectTask: (input) => {
            assertSameOrg();
            return scopedClient.projects.createTask(input);
          },
        },
      });
    },
    onSuccess: async (res, vars) => {
      const targetId = vars.submittedItem.envelopeId;
      if (res.completedAll) {
        execByEnvelopeRef.current.delete(targetId);
      }
      await invalidatePostSealQueries(targetId);
      try {
        void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      } catch {
        // Test mocks may omit keys
      }
      const isSameEnvelope = activeEnvelopeIdRef.current === targetId;
      if (isSameEnvelope) {
        setStepReports(res.reports);
        setHasPendingProjectTasks(execStateRef.current.partialProjectId !== null);
      }
      if (res.completedAll) {
        toast(t('approveSuccessToast'), 'success');
        onCompleted?.(targetId, 'completed');
        if (isSameEnvelope) {
          onOpenChange(false);
        }
      } else {
        if (isSameEnvelope) {
          setSubmitError(t('partialFailureSummary'));
        }
        toast(t('partialFailureSummary'), 'error');
      }
    },
    onError: (err, vars) => {
      const msg = errorMessage(err);
      void invalidatePostSealQueries(vars.submittedItem.envelopeId);
      if (activeEnvelopeIdRef.current === vars.submittedItem.envelopeId) {
        setSubmitError(msg);
      }
      toast(msg, 'error');
    },
  });

  const dismissMutation = useMutation({
    mutationFn: async (vars: { submittedItem: SignPostSealPendingItem }) => {
      const scopedSlug = slug;
      const scopedClient = clientForOrg(scopedSlug);
      const assertSameOrg = () => {
        const liveOrg = getCurrentOrg();
        if (liveOrg !== null && liveOrg !== scopedSlug) {
          throw new ApiError('CONFLICT', 409, t('alreadyClosedConflict'));
        }
      };
      return executePostSealDismiss({
        item: vars.submittedItem,
        contractDirection,
        alreadyClosedError: t('alreadyClosedConflict'),
        api: {
          getPostSealState: (id) => {
            assertSameOrg();
            return scopedClient.sign.post_seal.get({ envelopeId: id });
          },
          recordPostSealAction: (input) => {
            assertSameOrg();
            return scopedClient.sign.post_seal.record_action({
              ...input,
              idempotencyKey: crypto.randomUUID(),
            });
          },
        },
      });
    },
    onSuccess: async (_res, vars) => {
      const targetId = vars.submittedItem.envelopeId;
      execByEnvelopeRef.current.delete(targetId);
      await invalidatePostSealQueries(targetId);
      toast(t('dismissSuccessToast'));
      onCompleted?.(targetId, 'skipped');
      if (activeEnvelopeIdRef.current === targetId) {
        onOpenChange(false);
      }
    },
    onError: (err, vars) => {
      const msg = errorMessage(err);
      void invalidatePostSealQueries(vars.submittedItem.envelopeId);
      if (activeEnvelopeIdRef.current === vars.submittedItem.envelopeId) {
        setSubmitError(msg);
      }
      toast(msg, 'error');
    },
  });

  const toggleAction = (key: PostSealBundleActionKey, next: boolean) => {
    setUserTouchedKeys((prev) => {
      const copy = new Set(prev);
      copy.add(key);
      return copy;
    });
    setCheckedMap((prev) => ({ ...prev, [key]: next }));
  };

  const selectedCount = (
    ['confirmObligations', 'syncCrmDeal', 'createFinanceDraft', 'createProjectKickoff'] as const
  ).filter((key) => checkedMap[key] && bundlePlan[key].available).length;

  const isBusy = approveBundleMutation.isPending || dismissMutation.isPending;
  const approveEnabled = canSubmitPostSealBundle({
    canEdit,
    isBusy,
    isAnyDataLoading,
    isAnyDataError,
  });

  if (!item || !isEligiblePostSealApprovalItem(item)) {
    return null;
  }

  const renderReasonText = (
    key: PostSealBundleActionKey,
    action: PostSealBundleActionState,
  ): string => {
    if (action.completed) return t(`steps.${key}.alreadyDone`);
    if (action.reason === 'partial_resume') return t('steps.createProjectKickoff.resumePartial');
    if (action.available) {
      if (key === 'createProjectKickoff' && projectDraftPreview) {
        const taskCount = projectDraftPreview.tasks.filter((task) => task.selected).length;
        return t('steps.createProjectKickoff.readyPreview', {
          name: projectDraftPreview.projectName,
          count: String(taskCount),
        });
      }
      if (key === 'createFinanceDraft') {
        if (signedPricingTable) {
          return t('steps.createFinanceDraft.readyPreview', {
            amount: f.money(signedPricingTable.grandTotal, signedPricingTable.currency),
          });
        }
        if (standaloneVatPreview) {
          return t('steps.createFinanceDraft.readyPreview', {
            amount: f.money(standaloneVatPreview.grandTotal, contractCurrency),
          });
        }
        if (contractAmount) {
          return t('steps.createFinanceDraft.readyPreview', {
            amount: f.money(contractAmount, contractCurrency),
          });
        }
      }
      return t(`steps.${key}.ready`);
    }
    if (action.reason === 'module_disabled') return t('reasons.moduleDisabled');
    if (action.reason === 'no_proposal') return t('reasons.noObligationProposal');
    if (action.reason === 'quote_stale') return t('reasons.quoteStale');
    if (action.reason === 'currency_unsupported') return t('reasons.currencyUnsupported');
    if (action.reason === 'missing_amount_or_series') return t('reasons.missingAmountOrSeries');
    if (action.reason === 'expense_manual_finance') return t('reasons.expenseManualFinance');
    if (action.reason === 'internal_no_finance') return t('reasons.internalNoFinance');
    return t('reasons.notApplicable');
  };

  const stepKeys: readonly PostSealBundleActionKey[] = [
    'confirmObligations',
    'syncCrmDeal',
    'createFinanceDraft',
    'createProjectKickoff',
  ];

  const proposal = obligation?.status === 'proposed' ? obligation.proposal : null;

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && isBusy) return;
        onOpenChange(nextOpen);
      }}
    >
      <SheetContent
        side="right"
        closeLabel={tCommon('close')}
        className="w-full max-w-full sm:max-w-lg"
        data-testid="post-seal-approval-drawer"
      >
        <SheetHeader className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="warning" data-testid="post-seal-drawer-pending-badge">
              {t('pendingBadge')}
            </Badge>
            {item.certificateCode ? (
              <Badge variant="outline" className="font-mono text-xs">
                {item.certificateCode}
              </Badge>
            ) : null}
          </div>
          <SheetTitle className="min-w-0 text-base [overflow-wrap:anywhere]">
            {t('title')}
          </SheetTitle>
          <SheetDescription className="min-w-0 text-xs [overflow-wrap:anywhere]">
            {item.title}
          </SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {isAnyDataError ? (
            <Alert variant="destructive" data-testid="post-seal-drawer-load-error">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{t('dataLoadError')}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={refetchAllQueries}
                  data-testid="post-seal-drawer-retry-load-btn"
                >
                  {t('queueRetryButton')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-muted-foreground">{t('summaryCounterparty')}</span>
              <span className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]">
                {buyerName ? `${buyerName}${buyerTaxCode ? ` (MST ${buyerTaxCode})` : ''}` : t('summaryUnknown')}
              </span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-muted-foreground">{t('summaryAmount')}</span>
              <span className="font-sans font-semibold tabular-nums whitespace-nowrap text-foreground">
                {contractAmount ? f.money(contractAmount, contractCurrency) : t('summaryAmountMissing')}
              </span>
            </div>
            {item.completedAt ? (
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-muted-foreground">{t('summarySealedAt')}</span>
                <span className="tabular-nums text-foreground">{f.dateTime(item.completedAt)}</span>
              </div>
            ) : null}
          </div>

          {isStandalone ? (
            <div
              className="space-y-1.5 rounded-md border border-border bg-background p-3"
              data-testid="post-seal-drawer-direction-group"
            >
              <p className="text-xs font-medium text-muted-foreground">{t('directionLabel')}</p>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('directionLabel')}>
                {(['revenue', 'expense', 'internal'] as const).map((dir) => {
                  const active = contractDirection === dir;
                  return (
                    <Button
                      key={dir}
                      type="button"
                      size="sm"
                      variant={active ? 'default' : 'outline'}
                      className="min-h-11 px-3 text-xs"
                      aria-pressed={active}
                      disabled={!canEdit || isBusy}
                      onClick={() => setDirectionOverride(dir)}
                      data-testid={`post-seal-drawer-dir-${dir}`}
                    >
                      {t(`direction.${dir}`)}
                    </Button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="space-y-2 rounded-md border border-border bg-muted/10 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                {t('vyAssistHeading')}
              </p>
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                aiModule="sign"
                className="min-h-11"
                loading={vyDraftMutation.isPending}
                disabled={!canEdit || isBusy}
                onClick={() =>
                  vyDraftMutation.mutate({
                    targetEnvelopeId: item.envelopeId,
                    isStandaloneTarget: isStandalone,
                  })
                }
                data-testid="post-seal-drawer-vy-draft-btn"
              >
                {t('vyDraftAllButton')}
              </AiActionButton>
            </div>
            {aiDraft ? (
              <ProposalSurface
                proposed={aiDraft.proposedByAi}
                className="space-y-1.5 p-2.5 text-xs"
                data-testid="post-seal-drawer-vy-proposal"
              >
                <CoworkerAttribution
                  coworker="gm"
                  badgeLabel={aiDraft.proposedByAi ? t('proposedBadge') : t('deterministicBadge')}
                  badgeVariant={aiDraft.proposedByAi ? 'proposal' : 'secondary'}
                  tag={aiDraft.proposedByAi ? 'ai' : null}
                />
                <p className="min-w-0 text-foreground [overflow-wrap:anywhere]">{aiDraft.summaryNote}</p>
                {aiDraft.invoiceDescription ? (
                  <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                    {t('vyInvoicePreview', { text: aiDraft.invoiceDescription })}
                  </p>
                ) : null}
                {isStandalone && aiDraft.contractDirection && aiDraft.contractDirection !== contractDirection ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                      {t('vySuggestedDirection', {
                        direction: t(`direction.${aiDraft.contractDirection}`),
                      })}
                      {aiDraft.directionRationale ? ` - ${aiDraft.directionRationale}` : ''}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 text-xs"
                      disabled={!canEdit || isBusy}
                      onClick={() => {
                        if (aiDraft.contractDirection) {
                          setDirectionOverride(aiDraft.contractDirection);
                        }
                      }}
                      data-testid="post-seal-drawer-apply-vy-direction-btn"
                    >
                      {t('vyApplyDirectionButton')}
                    </Button>
                  </div>
                ) : null}
              </ProposalSurface>
            ) : (
              <p className="text-xs text-muted-foreground">
                {aiAvailability.status === 'off' ? t('aiOffDeterministicHint') : t('vyAssistHint')}
              </p>
            )}
          </div>

          <div className="space-y-2" data-testid="post-seal-drawer-checklist">
            <p className="text-xs font-medium text-foreground">{t('checklistHeading')}</p>
            {stepKeys.map((key) => {
              const action = bundlePlan[key];
              const checkboxId = `${idPrefix}-${key}`;
              const report = stepReports.find((r) => r.key === key);
              const isChecked = action.completed || (action.available && checkedMap[key]);
              return (
                <div
                  key={key}
                  className="flex items-start gap-3 rounded-md border border-border bg-background p-3"
                  data-testid={`post-seal-drawer-step-${key}`}
                >
                  <span className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center">
                    <Checkbox
                      id={checkboxId}
                      checked={isChecked}
                      disabled={!canEdit || !action.available || isBusy || isAnyDataLoading}
                      onCheckedChange={(val) => toggleAction(key, val === true)}
                      data-testid={`post-seal-drawer-check-${key}`}
                    />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1.5 pt-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Label
                        htmlFor={checkboxId}
                        className="min-w-0 cursor-pointer text-sm font-medium text-foreground [overflow-wrap:anywhere]"
                      >
                        {t(`steps.${key}.label`)}
                      </Label>
                      {action.completed || report?.status === 'succeeded' ? (
                        <Badge variant="success" className="text-xs">
                          {t('statusDone')}
                        </Badge>
                      ) : report?.status === 'failed' ? (
                        <Badge variant="destructive" className="text-xs">
                          {t('statusFailed')}
                        </Badge>
                      ) : !action.available ? (
                        <Badge variant="secondary" className="text-xs">
                          {t('statusSkipped')}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {renderReasonText(key, action)}
                    </p>

                    {key === 'confirmObligations' && proposal ? (
                      <ProposalSurface
                        proposed={proposal.proposedByAi}
                        className="space-y-1 p-2 text-xs"
                        data-testid="post-seal-drawer-obligation-proposal-preview"
                      >
                        <p className="font-medium text-foreground">{t('proposalReviewTitle')}</p>
                        {proposal.counterpartyName ? (
                          <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                            {t('proposalCounterparty', { value: proposal.counterpartyName })}
                          </p>
                        ) : null}
                        {proposal.counterpartyTaxCode ? (
                          <p className="tabular-nums text-muted-foreground">
                            {t('proposalTaxCode', { value: proposal.counterpartyTaxCode })}
                          </p>
                        ) : null}
                        {proposal.contractValue ? (
                          <p className="tabular-nums text-muted-foreground">
                            {t('proposalValue', {
                              value: f.money(proposal.contractValue, proposal.currency || 'VND'),
                            })}
                          </p>
                        ) : null}
                        {proposal.effectiveDate || proposal.expiryDate ? (
                          <p className="tabular-nums text-muted-foreground">
                            {t('proposalDates', {
                              effective: proposal.effectiveDate ?? '-',
                              expiry: proposal.expiryDate ?? '-',
                            })}
                          </p>
                        ) : null}
                        {proposal.renewalNoticeDays !== null || proposal.autoRenew ? (
                          <p className="tabular-nums text-muted-foreground">
                            {t('proposalRenewal', {
                              days: proposal.renewalNoticeDays !== null ? String(proposal.renewalNoticeDays) : '-',
                              autoRenew: proposal.autoRenew ? t('proposalYes') : t('proposalNo'),
                            })}
                          </p>
                        ) : null}
                        {proposal.obligations.length > 0 ? (
                          <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-4 text-muted-foreground">
                            {proposal.obligations.map((ob, idx) => (
                              <li key={`${ob.title}-${idx}`} className="min-w-0 [overflow-wrap:anywhere]">
                                <span className="text-foreground">{ob.title}</span>
                                {ob.dueDate ? ` (${ob.dueDate})` : ''}
                                {ob.quoteExcerpt ? ` - "${ob.quoteExcerpt}"` : ''}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </ProposalSurface>
                    ) : null}

                    {key === 'createFinanceDraft' &&
                    action.available &&
                    checkedMap.createFinanceDraft &&
                    standaloneVatPreview ? (
                      <div
                        className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
                        data-testid="post-seal-drawer-vat-controls"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor={`${idPrefix}-vat-rate`} className="text-xs text-muted-foreground">
                            {t('vatRateLabel')}
                          </Label>
                          <NativeSelect
                            id={`${idPrefix}-vat-rate`}
                            size="sm"
                            value={standaloneVatRate}
                            disabled={!canEdit || isBusy}
                            onChange={(e) => setStandaloneVatRate(e.target.value as StandaloneVatRateOption)}
                            data-testid="post-seal-drawer-vat-select"
                          >
                            <NativeSelectOption value="10%">10%</NativeSelectOption>
                            <NativeSelectOption value="8%">8%</NativeSelectOption>
                            <NativeSelectOption value="5%">5%</NativeSelectOption>
                            <NativeSelectOption value="0%">0%</NativeSelectOption>
                            <NativeSelectOption value="KCT">{t('vatExemptOption')}</NativeSelectOption>
                          </NativeSelect>
                        </div>
                        <div className="flex items-center gap-2">
                          <Checkbox
                            id={`${idPrefix}-vat-inclusive`}
                            checked={amountIncludesVat}
                            disabled={!canEdit || isBusy}
                            onCheckedChange={(val) => setAmountIncludesVat(val === true)}
                            data-testid="post-seal-drawer-vat-inclusive"
                          />
                          <Label htmlFor={`${idPrefix}-vat-inclusive`} className="cursor-pointer text-xs text-foreground">
                            {t('vatInclusiveLabel')}
                          </Label>
                        </div>
                        <p className="tabular-nums text-muted-foreground" data-testid="post-seal-drawer-vat-summary">
                          {t('vatBreakdownSummary', {
                            subtotal: f.money(standaloneVatPreview.unitPrice, contractCurrency),
                            vat: f.money(standaloneVatPreview.vatAmount, contractCurrency),
                            total: f.money(standaloneVatPreview.grandTotal, contractCurrency),
                          })}
                        </p>
                      </div>
                    ) : null}

                    {key === 'createProjectKickoff' && action.available && projectDraftPreview ? (
                      <ProposalSurface
                        proposed={Boolean(aiDraft?.proposedByAi && aiDraft.projectKickoff)}
                        className="space-y-1.5 p-2 text-xs"
                        data-testid="post-seal-drawer-project-preview"
                      >
                        <p className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
                          {projectDraftPreview.projectName}
                        </p>
                        {projectDraftPreview.projectDescription ? (
                          <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                            {projectDraftPreview.projectDescription}
                          </p>
                        ) : null}
                        {projectDraftPreview.tasks.filter((task) => task.selected).length > 0 ? (
                          <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-4 text-muted-foreground">
                            {projectDraftPreview.tasks
                              .filter((task) => task.selected)
                              .map((task) => (
                                <li key={task.id} className="min-w-0 [overflow-wrap:anywhere]">
                                  <span className="text-foreground">{task.title}</span>
                                  {task.dueDate ? ` (${task.dueDate})` : ''}
                                  {task.description ? ` - ${task.description}` : ''}
                                </li>
                              ))}
                          </ul>
                        ) : null}
                      </ProposalSurface>
                    ) : null}

                    {report?.skippedLines && report.skippedLines.length > 0 ? (
                      <p className="text-xs text-warning" data-testid="post-seal-drawer-skipped-lines">
                        {tBridge('skippedLinesNote', { lines: report.skippedLines.join(', ') })}
                      </p>
                    ) : null}

                    {report?.status === 'failed' && report.message ? (
                      <ErrorText>{report.message}</ErrorText>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>

          {submitError ? (
            <Alert variant="destructive" data-testid="post-seal-drawer-error">
              <AlertDescription className="text-xs">{submitError}</AlertDescription>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <Link
              to="/$slug/sign/envelopes/$id"
              params={{ slug, id: item.envelopeId }}
              className="inline-flex min-h-11 items-center font-medium text-link underline"
              data-testid="post-seal-drawer-open-envelope-link"
              onClick={() => onOpenChange(false)}
            >
              {t('openEnvelopeDetailLink')}
            </Link>
            {contractDirection === 'expense' && hasFinance ? (
              <Link
                to="/$slug/accounting"
                params={{ slug }}
                className="inline-flex min-h-11 items-center font-medium text-link underline"
                data-testid="post-seal-drawer-open-finance-link"
                onClick={() => onOpenChange(false)}
              >
                {t('openFinanceLink')}
              </Link>
            ) : null}
          </div>
        </SheetBody>

        <SheetFooter className="flex-col gap-2 sm:flex-row sm:justify-between">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full sm:w-auto"
            disabled={!canEdit || isBusy}
            loading={dismissMutation.isPending}
            onClick={() => dismissMutation.mutate({ submittedItem: item })}
            data-testid="post-seal-drawer-dismiss-btn"
          >
            {t('dismissButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11 w-full sm:w-auto"
            disabled={!approveEnabled}
            loading={approveBundleMutation.isPending}
            onClick={() => approveBundleMutation.mutate({ submittedItem: item })}
            data-testid="post-seal-drawer-approve-btn"
          >
            {isAnyDataLoading
              ? t('loadingDataButton')
              : selectedCount > 0
                ? t('approveBundleButton', { count: String(selectedCount) })
                : t('markCompletedButton')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
