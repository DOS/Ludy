// SPDX-License-Identifier: AGPL-3.0-only
// Kernel RPC action handlers for Mobile CRM Deals Pipeline: load pipeline, deal detail, create deal, move stage, and quick note (issue #13112, Wave J5).

import type { LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  classifyDealsError,
  DEAL_PAGE_LIMIT,
  validateDealCreateInput,
  validateDealMoveInput,
  validateDealQuickNoteInput,
  type DealOrderSummary,
  type DealPage,
  type DealPartyChoice,
  type DealQuoteSummary,
  type DealRecord,
  type DealsErrorReason,
  type PipelineStageRecord,
} from './model.ts';

export interface DealsActionDeps {
  client: LudyClient;
  isOffline: boolean;
  onKernelError?: (error: unknown) => void;
}

export type DealsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | DealsErrorReason
        | 'viewer'
        | 'validation';
      validationReason?: string;
      code: string | null;
      message: string;
    };

export interface DealsPipelineData {
  stages: PipelineStageRecord[];
  activePipelineIds: string[] | null;
  page: DealPage;
}

export interface DealDetailData {
  deal: DealRecord;
  stages: PipelineStageRecord[];
  quotes: DealQuoteSummary[];
  orders: DealOrderSummary[];
  partialFailureCount: number;
}

function handleActionError<T>(
  deps: DealsActionDeps,
  error: unknown,
): DealsActionOutcome<T> {
  const classified = classifyDealsError(error);
  if (classified.reason === 'auth') {
    deps.onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    message: classified.message,
  };
}

export async function loadDealsPipeline(
  deps: DealsActionDeps,
  params: {
    cursor?: DealPage['next'];
    limit?: number;
    existingStages?: PipelineStageRecord[];
    existingActivePipelineIds?: string[] | null;
  } = {},
): Promise<DealsActionOutcome<DealsPipelineData>> {
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  try {
    const reuseStages = Boolean(params.cursor && params.existingStages && params.existingStages.length > 0);
    if (reuseStages) {
      const page = await deps.client.crm.deals.list({
        limit: params.limit ?? DEAL_PAGE_LIMIT,
        ...(params.cursor ? { cursor: params.cursor } : {}),
      });
      return {
        ok: true,
        value: {
          stages: params.existingStages!,
          activePipelineIds: params.existingActivePipelineIds ?? null,
          page,
        },
      };
    }
    const activePipelinesPromise =
      typeof deps.client.crm.pipeline.list === 'function'
        ? deps.client.crm.pipeline
            .list({ includeArchived: false })
            .then((pipelines) =>
              [...pipelines]
                .filter((p) => !p.archivedAt)
                .sort((a, b) =>
                  a.isDefault === b.isDefault ? a.position - b.position : a.isDefault ? -1 : 1,
                )
                .map((p) => p.id),
            )
            .catch((error: unknown) => {
              if (classifyDealsError(error).reason === 'auth') {
                deps.onKernelError?.(error);
              }
              return null;
            })
        : Promise.resolve<string[] | null>(null);

    const [stages, page, activePipelineIds] = await Promise.all([
      deps.client.crm.pipeline.stages({}),
      deps.client.crm.deals.list({
        limit: params.limit ?? DEAL_PAGE_LIMIT,
        ...(params.cursor ? { cursor: params.cursor } : {}),
      }),
      activePipelinesPromise,
    ]);
    return { ok: true, value: { stages, activePipelineIds, page } };
  } catch (error) {
    return handleActionError(deps, error);
  }
}

export async function loadDealDetail(
  deps: DealsActionDeps,
  params: { dealId: string },
): Promise<DealsActionOutcome<DealDetailData>> {
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  let deal: DealRecord;
  try {
    deal = await deps.client.crm.deals.get({ dealId: params.dealId });
  } catch (error) {
    return handleActionError(deps, error);
  }

  let partialFailureCount = 0;
  const [stagesRes, quotesRes, ordersRes] = await Promise.allSettled([
    deps.client.crm.pipeline.stages(deal.pipelineId ? { pipelineId: deal.pipelineId } : {}),
    deps.client.crm.quotes.byDeal({ dealId: deal.id }),
    deps.client.crm.salesOrders.byDeal({ dealId: deal.id }),
  ]);

  let stages: PipelineStageRecord[] = [];
  if (stagesRes.status === 'fulfilled') {
    stages = stagesRes.value;
  } else {
    const classified = classifyDealsError(stagesRes.reason);
    if (classified.reason === 'auth') deps.onKernelError?.(stagesRes.reason);
    partialFailureCount += 1;
  }

  let quotes: DealQuoteSummary[] = [];
  if (quotesRes.status === 'fulfilled') {
    quotes = quotesRes.value;
  } else {
    const classified = classifyDealsError(quotesRes.reason);
    if (classified.reason === 'auth') deps.onKernelError?.(quotesRes.reason);
    if (classified.reason !== 'module-disabled' && classified.reason !== 'forbidden') {
      partialFailureCount += 1;
    }
  }

  let orders: DealOrderSummary[] = [];
  if (ordersRes.status === 'fulfilled') {
    orders = ordersRes.value;
  } else {
    const classified = classifyDealsError(ordersRes.reason);
    if (classified.reason === 'auth') deps.onKernelError?.(ordersRes.reason);
    if (classified.reason !== 'module-disabled' && classified.reason !== 'forbidden') {
      partialFailureCount += 1;
    }
  }

  return {
    ok: true,
    value: { deal, stages, quotes, orders, partialFailureCount },
  };
}

export async function searchDealParties(
  deps: DealsActionDeps,
  query: string,
): Promise<DealsActionOutcome<DealPartyChoice[]>> {
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  try {
    const items = await deps.client.crm.parties.search({
      q: query.trim().slice(0, 100),
      limit: 20,
    });
    return { ok: true, value: items };
  } catch (error) {
    return handleActionError(deps, error);
  }
}

export async function createDealAction(
  deps: DealsActionDeps,
  input: {
    role: OrgRole;
    partyId: string | null | undefined;
    title: string;
    amount: string;
    expectedClose: string;
    stageId?: string | null;
  },
): Promise<DealsActionOutcome<DealRecord>> {
  if (input.role === 'viewer') {
    return { ok: false, reason: 'viewer', code: 'FORBIDDEN', message: '' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  const validated = validateDealCreateInput(input);
  if (!validated.ok) {
    return {
      ok: false,
      reason: 'validation',
      validationReason: validated.reason,
      code: null,
      message: '',
    };
  }
  try {
    const created = await deps.client.crm.deals.create({
      partyId: validated.partyId,
      title: validated.title,
      amount: validated.amount,
      expectedClose: validated.expectedClose,
      ...(validated.stageId ? { stageId: validated.stageId } : {}),
    });
    return { ok: true, value: created };
  } catch (error) {
    return handleActionError(deps, error);
  }
}

export async function moveDealStageAction(
  deps: DealsActionDeps,
  input: {
    role: OrgRole;
    deal: Pick<DealRecord, 'id' | 'version' | 'stageId'>;
    targetStage: PipelineStageRecord | null | undefined;
    lostReason: string;
  },
): Promise<DealsActionOutcome<DealRecord>> {
  if (input.role === 'viewer') {
    return { ok: false, reason: 'viewer', code: 'FORBIDDEN', message: '' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  const validated = validateDealMoveInput({
    currentStageId: input.deal.stageId,
    targetStage: input.targetStage,
    lostReason: input.lostReason,
  });
  if (!validated.ok) {
    return {
      ok: false,
      reason: 'validation',
      validationReason: validated.reason,
      code: null,
      message: '',
    };
  }
  try {
    const moved = await deps.client.crm.deals.move({
      dealId: input.deal.id,
      version: input.deal.version,
      stageId: validated.stageId,
      ...(validated.lostReason !== null ? { lostReason: validated.lostReason } : {}),
    });
    return { ok: true, value: moved };
  } catch (error) {
    return handleActionError(deps, error);
  }
}

export async function submitDealQuickNote(
  deps: DealsActionDeps,
  input: {
    role: OrgRole;
    partyId: string;
    dealId: string;
    dealTitle: string;
    title: string;
    body: string;
    locale: Locale;
  },
): Promise<DealsActionOutcome<{ activityId: string }>> {
  if (input.role === 'viewer') {
    return { ok: false, reason: 'viewer', code: 'FORBIDDEN', message: '' };
  }
  if (deps.isOffline) {
    return { ok: false, reason: 'offline', code: null, message: '' };
  }
  const validated = validateDealQuickNoteInput({
    dealTitle: input.dealTitle,
    title: input.title,
    body: input.body,
    locale: input.locale,
  });
  if (!validated.ok) {
    return {
      ok: false,
      reason: 'validation',
      validationReason: validated.reason,
      code: null,
      message: '',
    };
  }
  try {
    const activity = await deps.client.crm.activities.create({
      partyId: input.partyId,
      dealId: input.dealId,
      kind: 'note',
      title: validated.title,
      summary: validated.summary,
    });
    return { ok: true, value: { activityId: activity.id } };
  } catch (error) {
    return handleActionError(deps, error);
  }
}
