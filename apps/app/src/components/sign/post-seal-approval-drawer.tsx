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
  COWORKER_ROSTER,
  vietnamToday,
  type Deal,
  type EInvoiceDraftSave,
  type Quote,
  type SalesOrder,
  type SalesOrderSummary,
  type SignPostSealContractDirection,
  type SignPostSealDraftResult,
  type SignPostSealPendingItem,
  type SignPostSealStateRecord,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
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
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { ApiError } from '../../lib/errors.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { invoiceInput } from '../../lib/order-handoff.ts';
import { stagesForPipeline } from '../../lib/pipelines.ts';
import {
  signApi,
  type SignEnvelopeObligationRecordContract,
  type SignKycAttachmentSlotContract,
} from '../../lib/sign-api.ts';
import {
  applyVyProjectKickoffSuggestion,
  buildDeterministicProjectKickoffDraft,
  buildProjectCreatePayload,
  buildProjectTaskCreatePayloads,
} from '../../lib/sign-project-kickoff.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { useLegalEntity } from '../entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import {
  findWonPipelineStage,
  isPositiveMoneyAmount,
  resolvePostSealContractAmount,
  resolvePostSealCounterparty,
  resolvePostSealInvoiceCurrency,
} from './post-seal-bridge-card.tsx';

export type PostSealBundleActionKey =
  | 'confirmObligations'
  | 'syncCrmDeal'
  | 'createFinanceDraft'
  | 'createProjectKickoff';

export interface PostSealBundleActionState {
  readonly available: boolean;
  readonly completed: boolean;
  readonly defaultChecked: boolean;
  readonly reason:
    | 'ready'
    | 'already_done'
    | 'module_disabled'
    | 'not_applicable'
    | 'no_proposal'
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

export interface PostSealApprovalDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly slug: string;
  readonly item: SignPostSealPendingItem | null;
  readonly canEdit: boolean;
  readonly onCompleted?: ((envelopeId: string, status: 'completed' | 'skipped') => void) | undefined;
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
 * Pure deterministic planner for the 4 unified bundle actions inside PostSealApprovalDrawer.
 * Works identically with AI on or off and prevents duplicate creation when IDs are already persisted.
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
  canWinDeal: boolean;
  hasLinkedConfirmedOrder: boolean;
  contractAmount: string | null;
  invoiceCurrency: string | null;
  hasDefaultInvoiceSeries: boolean;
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
    confirmObligations = {
      available: true,
      completed: false,
      defaultChecked: true,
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
      ? input.hasLinkedConfirmedOrder
      : isPositiveMoneyAmount(input.contractAmount) && input.hasDefaultInvoiceSeries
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
 * when approved inside the 1-click Post-Seal Approval Drawer.
 */
export function buildStandalonePostSealEInvoicePayload(input: {
  title: string;
  certificateCode?: string | null | undefined;
  descriptionOverride?: string | null | undefined;
  amount: string;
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

  return {
    draftId: null,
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
        unitPrice: input.amount.trim(),
        vatRate: '10%',
      },
    ],
  };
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

interface StepRunReport {
  readonly key: PostSealBundleActionKey;
  readonly status: 'succeeded' | 'failed';
  readonly message?: string | undefined;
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
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const gmName = COWORKER_ROSTER.gm;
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
  const [checkedMap, setCheckedMap] = useState<Record<PostSealBundleActionKey, boolean>>({
    confirmObligations: false,
    syncCrmDeal: false,
    createFinanceDraft: false,
    createProjectKickoff: false,
  });
  const [userTouchedKeys, setUserTouchedKeys] = useState<ReadonlySet<PostSealBundleActionKey>>(() => new Set());
  const [stepReports, setStepReports] = useState<readonly StepRunReport[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const attemptEpochRef = useRef<string>('');

  useEffect(() => {
    if (!eligible || !item) return;
    setDirectionOverride(null);
    setAiDraft(null);
    setUserTouchedKeys(new Set());
    setStepReports([]);
    setSubmitError(null);
    attemptEpochRef.current = `drawer:${item.envelopeId}:${Date.now()}`;
  }, [eligible, item?.envelopeId]);

  const postSealStateQuery = useQuery({
    queryKey: ['sign', 'post-seal-state', envelopeId],
    queryFn: () => signApi.getPostSealState(envelopeId),
    enabled: eligible && Boolean(envelopeId),
    placeholderData: item ? { state: item.state } : undefined,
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

  const quoteQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: item?.sourceId ?? '' } }),
    enabled: eligible && hasCrm && item?.sourceKind === 'crm_quote' && Boolean(item?.sourceId),
    retry: false,
  });

  const directOrderQuery = useQuery({
    ...orpc.crm.salesOrders.get.queryOptions({ input: { orderId: item?.sourceId ?? '' } }),
    enabled: eligible && hasCrm && item?.sourceKind === 'crm_order' && Boolean(item?.sourceId),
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
      item?.sourceKind === 'crm_quote' &&
      Boolean(dealId) &&
      quoteQuery.data?.status === 'accepted',
    retry: false,
  });

  const seriesQuery = useQuery({
    ...orpc.einvoice.series.list.queryOptions(),
    enabled: eligible && hasFinance,
    retry: false,
  });

  const liveState: SignPostSealStateRecord | null = postSealStateQuery.data?.state ?? item?.state ?? null;
  const contractDirection: SignPostSealContractDirection = isCrmLinked
    ? 'revenue'
    : (directionOverride ?? liveState?.contractDirection ?? 'revenue');

  const obligation: SignEnvelopeObligationRecordContract | null = obligationQuery.data?.obligation ?? null;
  const kycItems: readonly SignKycAttachmentSlotContract[] = kycQuery.data?.items ?? [];
  const quote: Quote | null = quoteQuery.data ?? null;
  const order: SalesOrder | null = directOrderQuery.data ?? null;
  const deal: Deal | null = dealQuery.data ?? null;
  const wonStage = findWonPipelineStage(
    stagesQuery.data ? stagesForPipeline(stagesQuery.data, deal?.pipelineId) : undefined,
  );

  const linkedOrderSummary: SalesOrderSummary | null = useMemo(() => {
    if (directOrderQuery.data) return directOrderQuery.data;
    if (!quote || !dealOrdersQuery.data) return null;
    return dealOrdersQuery.data.find((o) => o.quoteId === quote.id && o.status === 'confirmed') ?? null;
  }, [directOrderQuery.data, quote, dealOrdersQuery.data]);

  const linkedConfirmedOrderId =
    linkedOrderSummary && linkedOrderSummary.status === 'confirmed' ? linkedOrderSummary.id : null;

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
    pricingTable: null,
  });
  const contractAmount = contractDisplay?.amount ?? null;
  const contractCurrency = contractDisplay?.currency ?? 'VND';
  const invoiceCurrency = resolvePostSealInvoiceCurrency({
    sourceKind: item?.sourceKind ?? 'standalone',
    order: effectiveOrder,
    quote,
    obligation,
    pricingTable: null,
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

  const canAcceptQuote = Boolean(hasCrm && canEdit && quote && quote.status === 'sent' && !quote.expired);
  const canWinDeal = Boolean(hasCrm && canEdit && deal && deal.stageKind === 'open' && wonStage);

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
        canWinDeal,
        hasLinkedConfirmedOrder: Boolean(linkedConfirmedOrderId),
        contractAmount,
        invoiceCurrency,
        hasDefaultInvoiceSeries: Boolean(defaultSeries),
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
      canWinDeal,
      linkedConfirmedOrderId,
      contractAmount,
      invoiceCurrency,
      defaultSeries,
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

  const projectDraftPreview = useMemo(() => {
    if (!item) return null;
    const base = buildDeterministicProjectKickoffDraft({
      envelope: {
        id: item.envelopeId,
        title: item.title,
        certificateCode: item.certificateCode,
        completedAt: item.completedAt,
        createdAt: item.completedAt ?? new Date().toISOString(),
      },
      buyerName,
      obligation,
      pricingTable: null,
      depositDueDays: null,
      locale,
    });
    return aiDraft?.projectKickoff ? applyVyProjectKickoffSuggestion(base, aiDraft.projectKickoff) : base;
  }, [item, buyerName, obligation, locale, aiDraft]);

  const vyDraftMutation = useMutation({
    mutationFn: () => signApi.draftPostSealSummary(envelopeId, locale),
    onSuccess: (res) => {
      setAiDraft(res);
      if (isStandalone && res.contractDirection) {
        setDirectionOverride(res.contractDirection);
      }
      toast(t('vyDraftReadyToast', { gm: gmName }));
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const approveBundleMutation = useMutation({
    mutationFn: async () => {
      if (!item || !isEligiblePostSealApprovalItem(item)) {
        throw new Error('Envelope is not eligible for post-seal handoff');
      }
      setSubmitError(null);
      const reports: StepRunReport[] = [];
      let currentConfirmedOrderId = linkedConfirmedOrderId;

      if (checkedMap.confirmObligations && bundlePlan.confirmObligations.available && obligation?.proposal) {
        try {
          const prop = obligation.proposal;
          await signApi.upsertObligation({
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
          });
          reports.push({ key: 'confirmObligations', status: 'succeeded' });
        } catch (err) {
          reports.push({ key: 'confirmObligations', status: 'failed', message: errorMessage(err) });
        }
      }

      if (checkedMap.syncCrmDeal && bundlePlan.syncCrmDeal.available) {
        try {
          if (canAcceptQuote && quote) {
            const accepted = await client.crm.quotes.accept({
              quoteId: quote.id,
              version: quote.version,
              acceptedOn: vietnamToday(),
            });
            if (accepted.orderId) {
              currentConfirmedOrderId = accepted.orderId;
            }
            void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
          }
          if (canWinDeal && deal && wonStage) {
            await client.crm.deals.move({
              dealId: deal.id,
              version: deal.version,
              stageId: wonStage.id,
            });
            void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
          }
          await signApi.recordPostSealAction({
            envelopeId: item.envelopeId,
            contractDirection,
            crmSyncedAt: new Date().toISOString(),
          });
          reports.push({ key: 'syncCrmDeal', status: 'succeeded' });
        } catch (err) {
          reports.push({ key: 'syncCrmDeal', status: 'failed', message: errorMessage(err) });
        }
      }

      if (checkedMap.createFinanceDraft && bundlePlan.createFinanceDraft.available) {
        try {
          let createdDraftId: string | null = null;
          if (isCrmLinked) {
            if (!currentConfirmedOrderId) {
              throw new ApiError('ORDER_NOTHING_TO_INVOICE', 409, t('reasons.missingAmountOrSeries'));
            }
            const handoff = await client.crm.salesOrders.handoff({ orderId: currentConfirmedOrderId });
            const fresh = await client.einvoice.drafts
              .orderLines({ orderIds: [currentConfirmedOrderId] })
              .catch(() => null);
            const heldNow = new Set(
              (fresh?.orders.find((o) => o.orderId === currentConfirmedOrderId)?.lines ?? []).map((l) => l.lineNo),
            );
            const input = invoiceInput(handoff, heldNow);
            if (input === null) {
              throw new ApiError(
                heldNow.size > 0 ? 'ORDER_LINE_ALREADY_INVOICED' : 'ORDER_NOTHING_TO_INVOICE',
                409,
                null,
              );
            }
            const draft = await client.einvoice.drafts.fromOrder({
              ...input,
              idempotencyKey: crypto.randomUUID(),
            });
            createdDraftId = draft.id;
          } else if (contractDirection === 'revenue' && contractAmount && isPositiveMoneyAmount(contractAmount)) {
            const payload = buildStandalonePostSealEInvoicePayload({
              title: item.title,
              certificateCode: item.certificateCode,
              descriptionOverride: aiDraft?.invoiceDescription ?? null,
              amount: contractAmount,
              seriesId: defaultSeries?.id ?? null,
              legalEntityId: entityId ?? null,
              buyerName,
              buyerTaxCode,
            });
            const draft = await client.einvoice.drafts.save(payload);
            createdDraftId = draft.id;
          }
          if (!createdDraftId) {
            throw new Error(t('reasons.missingAmountOrSeries'));
          }
          await signApi.recordPostSealAction({
            envelopeId: item.envelopeId,
            contractDirection,
            salesInvoiceDraftId: createdDraftId,
          });
          void queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() });
          reports.push({ key: 'createFinanceDraft', status: 'succeeded' });
        } catch (err) {
          reports.push({ key: 'createFinanceDraft', status: 'failed', message: errorMessage(err) });
        }
      }

      if (checkedMap.createProjectKickoff && bundlePlan.createProjectKickoff.available && projectDraftPreview) {
        try {
          const nonce = attemptEpochRef.current || `drawer:${item.envelopeId}`;
          const projectPayload = buildProjectCreatePayload({
            envelopeId: item.envelopeId,
            attemptNonce: nonce,
            projectName: projectDraftPreview.projectName,
            projectDescription: projectDraftPreview.projectDescription,
          });
          const created = await client.projects.create(projectPayload);
          await signApi.recordPostSealAction({
            envelopeId: item.envelopeId,
            contractDirection,
            projectId: created.projectId,
          });
          const taskPayloads = buildProjectTaskCreatePayloads({
            envelopeId: item.envelopeId,
            attemptNonce: nonce,
            projectId: created.projectId,
            tasks: projectDraftPreview.tasks,
          });
          for (const taskPayload of taskPayloads) {
            await client.projects.createTask(taskPayload);
          }
          void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
          reports.push({ key: 'createProjectKickoff', status: 'succeeded' });
        } catch (err) {
          reports.push({ key: 'createProjectKickoff', status: 'failed', message: errorMessage(err) });
        }
      }

      const failed = reports.filter((r) => r.status === 'failed');
      if (failed.length === 0) {
        await signApi.recordPostSealAction({
          envelopeId: item.envelopeId,
          contractDirection,
          opsStatus: 'completed',
        });
      }
      return { reports, completedAll: failed.length === 0 };
    },
    onSuccess: async (res) => {
      if (!item) return;
      setStepReports(res.reports);
      await invalidatePostSealQueries(item.envelopeId);
      if (res.completedAll) {
        toast(t('approveSuccessToast'), 'success');
        onCompleted?.(item.envelopeId, 'completed');
        onOpenChange(false);
      } else {
        setSubmitError(t('partialFailureSummary'));
        toast(t('partialFailureSummary'), 'error');
      }
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setSubmitError(msg);
      toast(msg, 'error');
    },
  });

  const dismissMutation = useMutation({
    mutationFn: async () => {
      if (!item || !isEligiblePostSealApprovalItem(item)) {
        throw new Error('Envelope is not eligible for post-seal handoff');
      }
      return signApi.recordPostSealAction({
        envelopeId: item.envelopeId,
        contractDirection,
        opsStatus: 'skipped',
      });
    },
    onSuccess: async () => {
      if (!item) return;
      await invalidatePostSealQueries(item.envelopeId);
      toast(t('dismissSuccessToast'));
      onCompleted?.(item.envelopeId, 'skipped');
      onOpenChange(false);
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setSubmitError(msg);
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

  if (!item || !isEligiblePostSealApprovalItem(item)) {
    return null;
  }

  const renderReasonText = (
    key: PostSealBundleActionKey,
    action: PostSealBundleActionState,
  ): string => {
    if (action.completed) return t(`steps.${key}.alreadyDone`);
    if (action.available) {
      if (key === 'createProjectKickoff' && projectDraftPreview) {
        const taskCount = projectDraftPreview.tasks.filter((task) => task.selected).length;
        return t('steps.createProjectKickoff.readyPreview', {
          name: projectDraftPreview.projectName,
          count: String(taskCount),
        });
      }
      if (key === 'createFinanceDraft' && contractAmount) {
        return t('steps.createFinanceDraft.readyPreview', {
          amount: f.money(contractAmount, contractCurrency),
        });
      }
      return t(`steps.${key}.ready`);
    }
    if (action.reason === 'module_disabled') return t('reasons.moduleDisabled');
    if (action.reason === 'no_proposal') return t('reasons.noObligationProposal');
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

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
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
                {t('vyAssistHeading', { gm: gmName })}
              </p>
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                aiModule="sign"
                className="min-h-11"
                loading={vyDraftMutation.isPending}
                disabled={!canEdit || isBusy}
                onClick={() => vyDraftMutation.mutate()}
                data-testid="post-seal-drawer-vy-draft-btn"
              >
                {t('vyDraftAllButton', { gm: gmName })}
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
                  badgeLabel={aiDraft.proposedByAi ? t('proposedBadge', { gm: gmName }) : t('deterministicBadge')}
                  badgeVariant={aiDraft.proposedByAi ? 'proposal' : 'secondary'}
                  tag={aiDraft.proposedByAi ? 'ai' : null}
                />
                <p className="min-w-0 text-foreground [overflow-wrap:anywhere]">{aiDraft.summaryNote}</p>
                {aiDraft.invoiceDescription ? (
                  <p className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
                    {t('vyInvoicePreview', { text: aiDraft.invoiceDescription })}
                  </p>
                ) : null}
              </ProposalSurface>
            ) : (
              <p className="text-xs text-muted-foreground">
                {aiAvailability.status === 'off' ? t('aiOffDeterministicHint') : t('vyAssistHint', { gm: gmName })}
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
                      disabled={!canEdit || !action.available || isBusy}
                      onCheckedChange={(val) => toggleAction(key, val === true)}
                      data-testid={`post-seal-drawer-check-${key}`}
                    />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1 pt-2">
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
                to="/$slug/ke-toan"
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
            onClick={() => dismissMutation.mutate()}
            data-testid="post-seal-drawer-dismiss-btn"
          >
            {t('dismissButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11 w-full sm:w-auto"
            disabled={!canEdit || isBusy}
            loading={approveBundleMutation.isPending}
            onClick={() => approveBundleMutation.mutate()}
            data-testid="post-seal-drawer-approve-btn"
          >
            {selectedCount > 0
              ? t('approveBundleButton', { count: String(selectedCount) })
              : t('markCompletedButton')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
