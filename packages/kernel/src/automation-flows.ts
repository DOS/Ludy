// SPDX-License-Identifier: AGPL-3.0-only
// Core Ludy Flows engine: action registry, flow CRUD/queries, proposal bridge,
// and deterministic R0/R1 dispatch with live actor/entity/confidentiality guards,
// loop detection, crash-safe lease resumption, rate caps, and circuit breaker
// (#13408, Refs #13365, docs/plan/ludy-flows.md §§2, 3, 4, 5.3, 6).
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  ADS_CAMPAIGN_LAUNCH_KIND,
  EINVOICE_ISSUE_KIND,
  FLOW_LIMITS,
  FLOW_PROPOSAL_ACTIONS,
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  VOUCHER_KIND,
  hasNamePlaceholder,
  zAdsCampaignLaunchPayload,
  zCashVoucherRequest,
  zEInvoiceIssuePayload,
  zFlowConditions,
  zFlowCreateInput,
  zFlowDispatchInput,
  zFlowDryRunInput,
  zFlowIdInput,
  zFlowListInput,
  zFlowPauseInput,
  zFlowRunsListInput,
  zFlowSteps,
  zFlowUpdateInput,
  zId,
  type FlowAllowedAction,
  type FlowConditions,
  type FlowDryRunResult,
  type FlowProposalAction,
  type FlowRisk,
  type FlowRunStatus,
  type FlowRunView,
  type FlowStatus,
  type FlowStep,
  type FlowStepExecutionMode,
  type FlowStepKind,
  type FlowStepRunView,
  type FlowStepStatus,
  type FlowTriggerEvent,
  type FlowTriggerType,
  type FlowView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { actorRef, addAuthor, eligibleApprovers, hasApprovalPolicy } from './approval.ts';
import {
  actorHasEntityAccess,
  assertAutomationActor,
  loadAutomationActorContext,
  type AutomationActorContext,
} from './automation-flow-actor.ts';
import {
  evaluateFlowConditions,
  interpolateFlowTemplate,
  validateConditionFields as validateDslConditionFields,
  type FlowSnapshotContext,
} from './automation-flow-dsl.ts';
import {
  FLOW_TRIGGER_SPECS,
  normalizeTriggerEvent,
  type NormalizedTriggerRef,
} from './automation-flow-triggers.ts';
import { notifyMembers, ownersAndAdmins } from './notifications.ts';
import { offAppsOf } from './org-apps.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];

const RISK_ORDER: Readonly<Record<FlowRisk, number>> = {
  R0: 0,
  R1: 1,
  R2: 2,
  R3: 3,
};

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'partial',
  'waiting_approval',
  'skipped',
  'failed',
  'blocked',
]);

const TERMINAL_STEP_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'waiting_approval',
  'skipped',
  'failed',
  'refused',
]);

export interface FlowActionMeta {
  readonly module: string;
  readonly risk: FlowRisk;
  readonly mode: 'auto' | 'proposal' | 'ai';
  readonly proposalKind?: string;
}

export const FLOW_ACTION_REGISTRY: Readonly<Record<FlowAllowedAction, FlowActionMeta>> = {
  // Auto-run R0/R1 internal actions (access: 'system', live actingUserId authorization)
  'projects.flow.create_project_from_template': { module: 'projects', risk: 'R1', mode: 'auto' },
  'projects.flow.create_task': { module: 'projects', risk: 'R1', mode: 'auto' },
  'kernel.flow.create_task': { module: 'kernel', risk: 'R1', mode: 'auto' },
  'crm.flow.move_deal': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.flow.assign_conversation': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.flow.add_conversation_note': { module: 'crm', risk: 'R1', mode: 'auto' },
  'kernel.calendar.leave_block_add': { module: 'kernel', risk: 'R1', mode: 'auto' },
  'messenger.message.system_post': { module: 'messenger', risk: 'R1', mode: 'auto' },
  'kernel.notification.dispatch': { module: 'kernel', risk: 'R1', mode: 'auto' },

  // Proposal-only actions (ALL R2/R3 and external/financial/legal actions; NEVER auto-executed)
  'finance.voucher.record': { module: 'finance', risk: 'R3', mode: 'proposal', proposalKind: VOUCHER_KIND },
  'finance.einvoice.issue': { module: 'finance', risk: 'R3', mode: 'proposal', proposalKind: EINVOICE_ISSUE_KIND },
  'finance.einvoice_draft.create_approved': {
    module: 'finance',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'finance.einvoice_draft_create',
  },
  'finance.payment_reminder.send_approved': {
    module: 'finance',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'finance.payment_reminder_send',
  },
  'kernel.conversation.reply_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'kernel.conversation_reply',
  },
  'crm.quote.send_approved': { module: 'crm', risk: 'R2', mode: 'proposal', proposalKind: 'crm.quote_send' },
  'crm.booking.zns_remind_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'crm.booking_zns_remind',
  },
  'crm.order.zns_notify_approved': {
    module: 'crm',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'crm.order_zns_notify',
  },
  'ads.campaign.launch': { module: 'ads', risk: 'R3', mode: 'proposal', proposalKind: ADS_CAMPAIGN_LAUNCH_KIND },
  'email.campaign.schedule_approved': {
    module: 'email',
    risk: 'R2',
    mode: 'proposal',
    proposalKind: 'email.campaign_schedule',
  },

  // Metered zero-tool AI steps (Slice 2 worker; deterministic fallback in Slice 1b)
  'ai.classify': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.extract': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.summarize': { module: 'kernel', risk: 'R0', mode: 'ai' },
  'ai.draft': { module: 'kernel', risk: 'R0', mode: 'ai' },
};

const PROPOSAL_ACTION_SET: ReadonlySet<string> = new Set(FLOW_PROPOSAL_ACTIONS);

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoNullable(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

export function computeFlowDerivedMeta(
  triggerEvent: FlowTriggerEvent,
  steps: readonly FlowStep[],
): { requiredModules: string[]; maxRisk: FlowRisk } {
  const modules = new Set<string>();
  const triggerSpec = FLOW_TRIGGER_SPECS[triggerEvent];
  if (triggerSpec.module !== 'kernel') {
    modules.add(triggerSpec.module);
  }
  let maxRisk: FlowRisk = 'R0';
  for (const step of steps) {
    const meta = FLOW_ACTION_REGISTRY[step.actionType];
    if (!meta) {
      throw new DomainError('ACTION_NOT_ALLOWED', 422, `Unsupported flow action: ${step.actionType}`);
    }
    if (meta.module !== 'kernel') {
      modules.add(meta.module);
    }
    if (RISK_ORDER[meta.risk] > RISK_ORDER[maxRisk]) {
      maxRisk = meta.risk;
    }
  }
  return {
    requiredModules: [...modules].sort(),
    maxRisk,
  };
}

function validateConditionFields(triggerEvent: FlowTriggerEvent, conditions: FlowConditions): void {
  const err = validateDslConditionFields(conditions, FLOW_TRIGGER_SPECS[triggerEvent].fields);
  if (err !== null) {
    throw new DomainError('UNKNOWN_CONDITION_FIELD', 422, err);
  }
}

async function resolveDefaultLegalEntityId(trx: Transaction<Database>, orgId: string): Promise<string> {
  const row = await trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', orgId)
    .orderBy('is_default', 'desc')
    .orderBy('created_at', 'asc')
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Organization default legal entity not found');
  }
  return row.id;
}

async function assertLegalEntityExistsAndAccessible(
  trx: Transaction<Database>,
  orgId: string,
  legalEntityId: string,
): Promise<void> {
  const entity = await trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Legal entity not found in organization');
  }
  const { rows } = await sql<{ scope: string[] | null }>`
    SELECT ludy_kernel.ctx_le_scope() AS scope
  `.execute(trx);
  const scope = rows[0]?.scope ?? [];
  const lowerId = legalEntityId.toLowerCase();
  const allowed = scope.includes('*') || scope.some((s) => s.toLowerCase() === lowerId);
  if (!allowed) {
    throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Actor does not have access to this legal entity');
  }
}

function mapFlowRow(
  row: {
    id: string;
    name: string;
    description: string | null;
    template_key: string | null;
    status: string;
    trigger_type: string;
    trigger_event: string;
    trigger_config: unknown;
    conditions: unknown;
    steps: unknown;
    required_modules: string[];
    max_risk: string;
    legal_entity_id: string | null;
    paused_reason: string | null;
    consecutive_fails: number;
    version: number;
    created_by: string;
    updated_by: string;
    enabled_by: string | null;
    enabled_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  redactForNonAdmin = false,
): FlowView {
  const parsedSteps = zFlowSteps.safeParse(row.steps);
  const steps = parsedSteps.success
    ? redactForNonAdmin
      ? parsedSteps.data.map((s) => ({ ...s, config: {} }))
      : parsedSteps.data
    : [];
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    templateKey: row.template_key,
    status: row.status as FlowStatus,
    triggerType: row.trigger_type as FlowTriggerType,
    triggerEvent: row.trigger_event,
    triggerConfig: redactForNonAdmin ? {} : asRecord(row.trigger_config),
    conditions: redactForNonAdmin ? {} : asRecord(row.conditions),
    steps,
    requiredModules: [...row.required_modules],
    maxRisk: row.max_risk as FlowRisk,
    legalEntityId: row.legal_entity_id,
    pausedReason: row.paused_reason,
    consecutiveFails: row.consecutive_fails,
    version: row.version,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    enabledBy: row.enabled_by,
    enabledAt: toIsoNullable(row.enabled_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapStepRunRow(
  row: {
    id: string;
    run_id: string;
    step_index: number;
    step_id: string;
    step_kind: string;
    action_type: string;
    risk_tier: string;
    execution_mode: string;
    status: string;
    tainted_output: boolean;
    target_command: string | null;
    proposal_id: string | null;
    ai_step_id: string | null;
    input_summary: unknown;
    output_summary: unknown;
    error_code: string | null;
    started_at: Date | string;
    finished_at: Date | string | null;
  },
  redactSummaries = false,
): FlowStepRunView {
  return {
    id: row.id,
    runId: row.run_id,
    stepIndex: row.step_index,
    stepId: row.step_id,
    stepKind: row.step_kind as FlowStepKind,
    actionType: row.action_type,
    riskTier: row.risk_tier as FlowRisk,
    executionMode: row.execution_mode as FlowStepExecutionMode,
    status: row.status as FlowStepStatus,
    taintedOutput: row.tainted_output,
    targetCommand: row.target_command,
    proposalId: row.proposal_id,
    aiStepId: row.ai_step_id,
    inputSummary: redactSummaries ? {} : asRecord(row.input_summary),
    outputSummary: redactSummaries ? {} : asRecord(row.output_summary),
    errorCode: row.error_code,
    startedAt: toIso(row.started_at),
    finishedAt: toIsoNullable(row.finished_at),
  };
}

async function actorCanAccessConversation(
  trx: Transaction<Database>,
  orgId: string,
  actorCtx: AutomationActorContext,
  conversation: { kind: string; channel_connection_id: string },
  requireWrite: boolean,
): Promise<boolean> {
  if (!actorCtx.activeMember || !actorCtx.accountActive) return false;
  // Owners and admins bypass channel_access restrictions, matching ludy_kernel.conversation_access and mayAssign.
  if (actorCtx.role === 'owner' || actorCtx.role === 'admin') return true;
  if (requireWrite && actorCtx.role === 'viewer') return false;
  if (
    conversation.kind === 'direct' ||
    conversation.kind === 'email' ||
    conversation.kind === 'lead'
  ) {
    const needed = requireWrite
      ? ['kernel.conversation.direct.read', 'kernel.conversation.direct.write']
      : ['kernel.conversation.direct.read'];
    const held = await trx
      .selectFrom('ludy_kernel.role_assignment as a')
      .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
      .select('p.permission')
      .where('a.org_id', '=', orgId)
      .where('a.user_id', '=', actorCtx.userId)
      .where('a.legal_entity_id', 'is', null)
      .where('p.permission', 'in', needed)
      .execute();
    const perms = new Set(held.map((r) => r.permission));
    for (const req of needed) {
      if (!perms.has(req)) return false;
    }
  } else if (conversation.kind !== 'comment_thread') {
    return false;
  }
  const channelRows = await trx
    .selectFrom('ludy_kernel.channel_access')
    .select('channel_connection_id')
    .where('org_id', '=', orgId)
    .where('user_id', '=', actorCtx.userId)
    .execute();
  if (
    channelRows.length > 0 &&
    !channelRows.some((r) => r.channel_connection_id === conversation.channel_connection_id)
  ) {
    return false;
  }
  return true;
}

function assertRecordEntityMatchesFlowScope(
  recordEntityId: string | null | undefined,
  flowLegalEntityId: string | null | undefined,
): void {
  if (
    recordEntityId &&
    flowLegalEntityId &&
    recordEntityId.toLowerCase() !== flowLegalEntityId.toLowerCase()
  ) {
    throw new DomainError(
      'RECORD_UNREADABLE',
      403,
      'Target record belongs to a different legal entity than the flow scope',
    );
  }
}

// --- Proposal bridge (FLOW_PROPOSAL_PREPARERS + kernel.proposal.request_from_flow) ---

interface FlowPreparedProposal {
  readonly kind: string;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly legalEntityId: string;
}

type FlowProposalPreparer = (
  ctx: CommandContext,
  input: {
    flowId: string;
    flowRunId: string;
    actingUserId: string;
    command: FlowProposalAction;
    title?: string | undefined;
    payload: Record<string, unknown>;
    legalEntityId?: string | null | undefined;
    tainted: boolean;
  },
  actorCtx: AutomationActorContext,
) => Promise<FlowPreparedProposal>;

async function resolveProposalLegalEntity(
  ctx: CommandContext,
  preferredEntityId: string | null | undefined,
  actorCtx: AutomationActorContext,
): Promise<string> {
  const entityId = preferredEntityId ?? (await resolveDefaultLegalEntityId(ctx.trx, ctx.orgId));
  if (!actorHasEntityAccess(actorCtx, entityId)) {
    throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Acting user cannot propose into this legal entity');
  }
  return entityId;
}

const zFlowConversationReplyPayload = z.strictObject({
  conversationId: zId,
  body: z.string().trim().min(1).max(4000),
  savedReplyId: zId.optional(),
  citedItemIds: z.array(zId).min(1).max(20).optional(),
});

const zFlowQuoteSendPayload = z
  .strictObject({
    quoteId: zId.optional(),
    id: zId.optional(),
    via: z.enum(['email', 'link']).optional(),
    to: z.string().trim().max(254).optional(),
  })
  .refine((v) => v.quoteId !== undefined || v.id !== undefined, {
    message: 'quoteId is required',
  });

const zFlowBookingZnsPayload = z.strictObject({
  bookingId: zId,
});

const zFlowOrderZnsPayload = z.strictObject({
  orderId: zId,
  noticeType: z.enum(['order_confirmed', 'order_shipped', 'order_delivered']),
  shipmentId: zId.nullable().optional(),
});

const zFlowEmailSchedulePayload = z
  .strictObject({
    id: zId.optional(),
    campaignId: zId.optional(),
    sendAt: z.iso.datetime({ offset: true }).optional(),
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((v) => v.id !== undefined || v.campaignId !== undefined, {
    message: 'campaign id is required',
  });

export const FLOW_PROPOSAL_PREPARERS: Readonly<Partial<Record<FlowProposalAction, FlowProposalPreparer>>> = {
  'kernel.conversation.reply_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowConversationReplyPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid conversation reply proposal payload');
    }
    if (hasNamePlaceholder(parsed.data.body)) {
      throw new DomainError('REPLY_PLACEHOLDER', 422, 'Reply body contains an unexpanded name placeholder');
    }
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'kind', 'channel_connection_id', 'last_seq'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.conversationId)
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('NOT_FOUND', 404, 'Target conversation not found');
    }
    const canAccess = await actorCanAccessConversation(ctx.trx, ctx.orgId, actorCtx, conv, true);
    if (!canAccess) {
      throw new DomainError(
        'RECORD_UNREADABLE',
        403,
        'Acting user does not have access to the target conversation',
      );
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'kernel.conversation_reply',
      title: input.title ?? 'Flow: Reply to customer conversation',
      payload: {
        conversationId: conv.id.toLowerCase(),
        body: parsed.data.body,
        lastSeenSeq: conv.last_seq,
        ...(parsed.data.savedReplyId ? { savedReplyId: parsed.data.savedReplyId.toLowerCase() } : {}),
        ...(parsed.data.citedItemIds
          ? { citedItemIds: parsed.data.citedItemIds.map((id) => id.toLowerCase()) }
          : {}),
      },
      legalEntityId,
    };
  },

  'crm.quote.send_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowQuoteSendPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid quote send proposal payload');
    }
    const quoteId = parsed.data.quoteId ?? parsed.data.id!;
    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['id', 'version', 'issuer_entity_id', 'number'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quoteId)
      .executeTakeFirst();
    if (!quote) {
      throw new DomainError('NOT_FOUND', 404, 'Target quote not found');
    }
    assertRecordEntityMatchesFlowScope(quote.issuer_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(
      ctx,
      quote.issuer_entity_id ?? input.legalEntityId,
      actorCtx,
    );
    return {
      kind: 'crm.quote_send',
      title: input.title ?? `Flow: Send quote ${quote.number ?? quote.id}`,
      payload: {
        quoteId: quote.id.toLowerCase(),
        version: quote.version,
        via: parsed.data.via ?? 'link',
        ...(parsed.data.to ? { to: parsed.data.to } : {}),
      },
      legalEntityId,
    };
  },

  'crm.booking.zns_remind_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowBookingZnsPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid booking ZNS proposal payload');
    }
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.bookingId)
      .executeTakeFirst();
    if (!booking) {
      throw new DomainError('NOT_FOUND', 404, 'Target booking not found');
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'crm.booking_zns_remind',
      title: input.title ?? 'Flow: Send booking ZNS reminder',
      payload: {
        bookingId: booking.id.toLowerCase(),
      },
      legalEntityId,
    };
  },

  'crm.order.zns_notify_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowOrderZnsPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid order ZNS proposal payload');
    }
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'issuer_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.orderId)
      .executeTakeFirst();
    if (!order) {
      throw new DomainError('NOT_FOUND', 404, 'Target sales order not found');
    }
    assertRecordEntityMatchesFlowScope(order.issuer_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(
      ctx,
      order.issuer_entity_id ?? input.legalEntityId,
      actorCtx,
    );
    return {
      kind: 'crm.order_zns_notify',
      title: input.title ?? 'Flow: Send order ZNS notification',
      payload: {
        orderId: order.id.toLowerCase(),
        noticeType: parsed.data.noticeType,
        ...(parsed.data.shipmentId ? { shipmentId: parsed.data.shipmentId.toLowerCase() } : {}),
      },
      legalEntityId,
    };
  },

  'email.campaign.schedule_approved': async (ctx, input, actorCtx) => {
    const parsed = zFlowEmailSchedulePayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid email campaign schedule proposal payload');
    }
    const campaignId = parsed.data.id ?? parsed.data.campaignId!;
    const sendAt = parsed.data.sendAt ?? parsed.data.scheduledAt;
    const campaign = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', campaignId)
      .executeTakeFirst();
    if (!campaign) {
      throw new DomainError('NOT_FOUND', 404, 'Target email campaign not found');
    }
    const legalEntityId = await resolveProposalLegalEntity(ctx, input.legalEntityId, actorCtx);
    return {
      kind: 'email.campaign_schedule',
      title: input.title ?? `Flow: Schedule email campaign ${campaign.name}`,
      payload: {
        id: campaign.id.toLowerCase(),
        ...(sendAt ? { sendAt } : {}),
      },
      legalEntityId,
    };
  },

  'finance.einvoice.issue': async (ctx, input, actorCtx) => {
    const parsed = zEInvoiceIssuePayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid e-invoice issue proposal payload');
    }
    const draft = await ctx.trx
      .selectFrom('ludy_finance.einvoice_draft')
      .select(['id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.draftId)
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('NOT_FOUND', 404, 'Target e-invoice draft not found');
    }
    assertRecordEntityMatchesFlowScope(draft.legal_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(ctx, draft.legal_entity_id, actorCtx);
    return {
      kind: EINVOICE_ISSUE_KIND,
      title: input.title ?? 'Flow: Issue sales e-invoice',
      payload: parsed.data as Record<string, unknown>,
      legalEntityId,
    };
  },

  'ads.campaign.launch': async (ctx, input, actorCtx) => {
    const parsed = zAdsCampaignLaunchPayload.safeParse(input.payload);
    if (!parsed.success) {
      throw new DomainError('VALIDATION', 422, 'Invalid ads campaign launch proposal payload');
    }
    const draft = await ctx.trx
      .selectFrom('ludy_ads.ad_campaign_draft')
      .select(['id', 'legal_entity_id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.data.draftId)
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('NOT_FOUND', 404, 'Target ad campaign draft not found');
    }
    assertRecordEntityMatchesFlowScope(draft.legal_entity_id, input.legalEntityId);
    const legalEntityId = await resolveProposalLegalEntity(ctx, draft.legal_entity_id, actorCtx);
    return {
      kind: ADS_CAMPAIGN_LAUNCH_KIND,
      title: input.title ?? `Flow: Launch ad campaign ${draft.name}`,
      payload: parsed.data as Record<string, unknown>,
      legalEntityId,
    };
  },
};

const zFlowProposalRequestInput = z.strictObject({
  flowId: zId,
  flowRunId: zId,
  actingUserId: zId,
  triggerActorUserId: zId.nullable().optional(),
  command: z.enum(FLOW_PROPOSAL_ACTIONS),
  title: z.string().trim().min(1).max(200).optional(),
  payload: z.record(z.string(), z.unknown()),
  legalEntityId: zId.nullable().optional(),
  tainted: z.boolean().default(false),
});

async function resolveRunLineageUserActors(
  trx: Transaction<Database>,
  orgId: string,
  runId: string,
  fallbackTriggerActorId?: string | null,
): Promise<{ triggerActorIds: string[]; lineageFlowIds: string[]; lineageActingUserIds: string[] }> {
  const { rows: runLineage } = await sql<{
    flow_id: string;
    acting_user_id: string;
    trigger_event_id: string;
    causation_root_event_id: string;
  }>`
    WITH RECURSIVE rchain (id, flow_id, acting_user_id, trigger_event_id, causation_root_event_id, causation_parent_run_id, depth) AS (
      SELECT r.id, r.flow_id, r.acting_user_id, r.trigger_event_id, r.causation_root_event_id, r.causation_parent_run_id, 0
      FROM ludy_kernel.automation_flow_run r
      WHERE r.org_id = ${orgId}::uuid AND r.id = ${runId}::uuid
      UNION ALL
      SELECT p.id, p.flow_id, p.acting_user_id, p.trigger_event_id, p.causation_root_event_id, p.causation_parent_run_id, rc.depth + 1
      FROM rchain rc
      JOIN ludy_kernel.automation_flow_run p ON p.org_id = ${orgId}::uuid AND p.id = rc.causation_parent_run_id
      WHERE rc.depth < 5
    )
    SELECT flow_id, acting_user_id, trigger_event_id, causation_root_event_id FROM rchain`.execute(trx);

  const eventIds = new Set<string>();
  const lineageFlowIds = new Set<string>();
  const lineageActingUserIds = new Set<string>();
  for (const rl of runLineage) {
    lineageFlowIds.add(rl.flow_id);
    lineageActingUserIds.add(rl.acting_user_id);
    eventIds.add(rl.trigger_event_id);
    eventIds.add(rl.causation_root_event_id);
  }

  const triggerActorIds = new Set<string>();
  if (isUuid(fallbackTriggerActorId)) {
    triggerActorIds.add(fallbackTriggerActorId);
  }
  if (eventIds.size > 0) {
    const outboxActors = await trx
      .selectFrom('ludy_kernel.outbox_event')
      .select('actor_id')
      .where('org_id', '=', orgId)
      .where('id', 'in', [...eventIds])
      .where('actor_type', '=', 'user')
      .where('actor_id', 'is not', null)
      .execute();
    for (const row of outboxActors) {
      if (row.actor_id) triggerActorIds.add(row.actor_id);
    }
  }

  return {
    triggerActorIds: [...triggerActorIds],
    lineageFlowIds: [...lineageFlowIds],
    lineageActingUserIds: [...lineageActingUserIds],
  };
}

async function prepareFinanceVoucherProposal(
  ctx: CommandContext,
  input: z.infer<typeof zFlowProposalRequestInput>,
  actorCtx: AutomationActorContext,
): Promise<FlowPreparedProposal> {
  const payloadEntity = isUuid(input.payload.legalEntityId) ? input.payload.legalEntityId : null;
  assertRecordEntityMatchesFlowScope(payloadEntity, input.legalEntityId);
  const legalEntityId = await resolveProposalLegalEntity(
    ctx,
    payloadEntity ?? input.legalEntityId,
    actorCtx,
  );
  const candidate = { ...input.payload, legalEntityId };
  const parsed = zCashVoucherRequest.safeParse(candidate);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Invalid finance voucher proposal payload');
  }
  if (!ctx.command('finance.flow.prepare_voucher')) {
    throw new DomainError('MODULE_OFF', 403, 'Finance module is not installed');
  }
  const prepared = await ctx.run<{
    kind: string;
    command: string;
    title: string;
    payload: Record<string, unknown>;
  }>('finance.flow.prepare_voucher', {
    actingUserId: input.actingUserId,
    request: parsed.data,
  });
  return {
    kind: prepared.kind,
    title: input.title ?? prepared.title,
    payload: prepared.payload,
    legalEntityId,
  };
}

export const flowProposalRequest = defineCommand({
  name: 'kernel.proposal.request_from_flow',
  input: zFlowProposalRequestInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may request flow proposals');
    }
    const actorCtx = await assertAutomationActor(
      ctx,
      input.actingUserId,
      ADMIN_ROLES,
      input.legalEntityId ?? null,
    );
    const flowAuthorRow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select(['created_by', 'updated_by', 'logic_author_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();
    if (!flowAuthorRow) {
      throw new DomainError('NOT_FOUND', 404, 'Source flow not found');
    }
    if (!PROPOSAL_ACTION_SET.has(input.command) || !hasApprovalPolicy(input.command)) {
      throw new DomainError(
        'ACTION_NOT_ALLOWED',
        422,
        `Proposal command '${input.command}' has no active approval policy`,
      );
    }
    let prepared: FlowPreparedProposal;
    if (input.command === 'finance.voucher.record') {
      prepared = await prepareFinanceVoucherProposal(ctx, input, actorCtx);
    } else {
      const preparer = FLOW_PROPOSAL_PREPARERS[input.command];
      if (!preparer) {
        throw new DomainError(
          'ACTION_NOT_ALLOWED',
          422,
          `Proposal preparer for '${input.command}' is not available`,
        );
      }
      prepared = await preparer(ctx, input, actorCtx);
    }
    const eligible = await eligibleApprovers(ctx.trx, ctx.orgId, input.command);
    let proposalAuthors = addAuthor([actorRef(ctx.actor)], { type: 'user', id: input.actingUserId });
    if (flowAuthorRow.created_by) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: flowAuthorRow.created_by });
    }
    if (flowAuthorRow.updated_by) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: flowAuthorRow.updated_by });
    }
    for (const authorId of flowAuthorRow.logic_author_ids ?? []) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: authorId });
    }
    const runLineage = await resolveRunLineageUserActors(
      ctx.trx,
      ctx.orgId,
      input.flowRunId,
      input.triggerActorUserId,
    );
    for (const actorId of runLineage.triggerActorIds) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: actorId });
    }
    for (const actingId of runLineage.lineageActingUserIds) {
      proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: actingId });
    }
    const parentFlowIds = runLineage.lineageFlowIds.filter((fid) => fid !== input.flowId);
    if (parentFlowIds.length > 0) {
      const parentFlows = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(['created_by', 'updated_by', 'enabled_by', 'logic_author_ids'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', parentFlowIds)
        .execute();
      for (const pf of parentFlows) {
        if (pf.created_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.created_by });
        if (pf.updated_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.updated_by });
        if (pf.enabled_by) proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: pf.enabled_by });
        for (const aid of pf.logic_author_ids ?? []) {
          proposalAuthors = addAuthor(proposalAuthors, { type: 'user', id: aid });
        }
      }
    }
    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: prepared.kind,
        command: input.command,
        title: prepared.title,
        payload: JSON.stringify(prepared.payload),
        eligible_approvers: eligible,
        authors: JSON.stringify(proposalAuthors),
        legal_entity_id: prepared.legalEntityId,
        tainted: input.tainted,
        source_flow_id: input.flowId,
        source_flow_run_id: input.flowRunId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      proposal_id: proposal.id,
      proposal_command: input.command,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
      tainted: input.tainted,
    });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'Ludy Flow queued a proposal');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: prepared.kind });
    return { proposalId: proposal.id, kind: prepared.kind };
  },
});

// --- Trigger Hydration & Confidentiality / Legal-Entity Guards ---

interface HydratedTriggerOk {
  readonly ok: true;
  readonly values: Readonly<Record<string, unknown>>;
  readonly recordEntityId: string | null;
  readonly confidential: boolean;
}

interface HydratedTriggerBlocked {
  readonly ok: false;
  readonly reasonCode: string;
}

type HydratedTriggerResult = HydratedTriggerOk | HydratedTriggerBlocked;

function entityAllowed(
  recordEntityId: string | null,
  flowLegalEntityId: string | null,
  actorCtx: AutomationActorContext,
): boolean {
  if (!recordEntityId) return true;
  if (flowLegalEntityId && recordEntityId.toLowerCase() !== flowLegalEntityId.toLowerCase()) {
    return false;
  }
  return actorHasEntityAccess(actorCtx, recordEntityId);
}

async function hydrateTriggerSnapshot(
  trx: Transaction<Database>,
  orgId: string,
  triggerEvent: FlowTriggerEvent,
  ref: NormalizedTriggerRef,
  actorCtx: AutomationActorContext,
  flowLegalEntityId: string | null,
): Promise<HydratedTriggerResult> {
  const values: Record<string, unknown> = {};

  switch (triggerEvent) {
    case 'crm.deal.won':
    case 'crm.deal.stage_changed':
    case 'crm.deal.stale': {
      const dealId = ref.ids.dealId ?? ref.recordId;
      if (!dealId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const deal = await trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'amount', 'currency', 'stage_id', 'owner_user_id', 'party_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', dealId)
        .executeTakeFirst();
      if (!deal) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // For crm.deal.stage_changed, pin the immutable target stage from the queued outbox event
      // (falling back to live deal.stage_id only for legacy payloads lacking it) so rapid A -> B -> C
      // moves evaluate (A -> B) and (B -> C) accurately without skipping B or firing C twice.
      const eventToStageId =
        triggerEvent === 'crm.deal.stage_changed'
          ? (ref.ids.toStageId ?? ref.ids.stageId ?? null)
          : null;
      const effectiveStageId = eventToStageId ?? deal.stage_id;
      const stage = await trx
        .selectFrom('ludy_crm.pipeline_stage')
        .select(['id', 'kind'])
        .where('org_id', '=', orgId)
        .where('id', '=', effectiveStageId)
        .executeTakeFirst();
      const party = deal.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'tax_code'])
            .where('org_id', '=', orgId)
            .where('id', '=', deal.party_id)
            .executeTakeFirst()
        : undefined;
      values['deal.id'] = deal.id;
      values['deal.amount'] = deal.amount ?? '0';
      values['deal.currency'] = deal.currency ?? 'VND';
      values['deal.stageId'] = effectiveStageId;
      values['deal.stageKind'] = stage?.kind ?? ref.scalars.stageKind ?? null;
      values['deal.ownerUserId'] = deal.owner_user_id;
      if (ref.ids.fromStageId) values['deal.fromStageId'] = ref.ids.fromStageId;
      if (ref.scalars.staleDays !== null && ref.scalars.staleDays !== undefined) {
        values['deal.staleDays'] = ref.scalars.staleDays;
      }
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
        values['party.hasTaxCode'] = Boolean(party.tax_code && party.tax_code.trim().length > 0);
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'crm.quote.accepted': {
      const quoteId = ref.ids.quoteId ?? ref.recordId;
      if (!quoteId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const quote = await trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'total', 'currency', 'deal_id', 'party_id', 'issuer_entity_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', quoteId)
        .executeTakeFirst();
      if (!quote) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(quote.issuer_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const party = quote.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', quote.party_id)
            .executeTakeFirst()
        : undefined;
      values['quote.id'] = quote.id;
      values['quote.total'] = quote.total;
      values['quote.currency'] = quote.currency;
      values['deal.id'] = quote.deal_id;
      if (ref.ids.salesOrderId) values['salesOrder.id'] = ref.ids.salesOrderId;
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: quote.issuer_entity_id, confidential: false };
    }

    case 'crm.booking.scheduled':
    case 'crm.booking.cancelled': {
      const bookingId = ref.ids.bookingId ?? ref.recordId;
      if (!bookingId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const booking = await trx
        .selectFrom('ludy_crm.booking')
        .select(['id', 'event_type_id', 'deal_id', 'party_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', bookingId)
        .executeTakeFirst();
      if (!booking) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const eventType = await trx
        .selectFrom('ludy_crm.event_type')
        .select(['host_user_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', booking.event_type_id)
        .executeTakeFirst();
      const party = booking.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', booking.party_id)
            .executeTakeFirst()
        : undefined;
      values['booking.id'] = booking.id;
      values['booking.eventTypeId'] = booking.event_type_id;
      if (eventType) values['booking.hostUserId'] = eventType.host_user_id;
      values['booking.hasDeal'] = booking.deal_id !== null;
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'sign.envelope.completed':
    case 'sign.envelope.expiring_soon': {
      const envelopeId = ref.ids.envelopeId ?? ref.recordId;
      if (!envelopeId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const env = await trx
        .selectFrom('ludy_sign.envelope')
        .select([
          'id',
          'source_kind',
          'source_id',
          'created_by',
          'retained_org_visible',
          'retained_reader_ids',
        ])
        .where('org_id', '=', orgId)
        .where('id', '=', envelopeId)
        .executeTakeFirst();
      if (!env) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const isHrContract = env.source_kind === 'hr_contract';
      const isPrivateRetained =
        env.source_kind === 'meeting_minutes' || env.retained_org_visible === false;
      const isConfidential = isHrContract || isPrivateRetained;
      if (isHrContract) {
        const canReadHr =
          actorCtx.role === 'owner' ||
          actorCtx.role === 'admin' ||
          env.created_by === actorCtx.userId;
        if (!canReadHr) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
      }
      if (isPrivateRetained) {
        const readerIds = env.retained_reader_ids ?? [];
        const canReadRetained =
          env.created_by === actorCtx.userId || readerIds.includes(actorCtx.userId);
        if (!canReadRetained) {
          return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
        }
      }
      const depositRow = await trx
        .selectFrom('ludy_sign.envelope_deposit')
        .select('id')
        .where('org_id', '=', orgId)
        .where('envelope_id', '=', env.id)
        .executeTakeFirst();
      values['envelope.id'] = env.id;
      values['envelope.sourceKind'] = env.source_kind;
      values['envelope.confidential'] = isConfidential;
      values['envelope.hasDeal'] = env.source_kind === 'crm_quote' || env.source_kind === 'crm_order';
      values['envelope.hasDeposit'] = Boolean(depositRow);
      if (ref.scalars.daysUntilExpiry !== null && ref.scalars.daysUntilExpiry !== undefined) {
        values['envelope.daysUntilExpiry'] = ref.scalars.daysUntilExpiry;
      }
      return { ok: true, values, recordEntityId: null, confidential: isConfidential };
    }

    case 'finance.payment_collection.received': {
      const eventId = ref.ids.eventId;
      const webhookEvent = eventId
        ? await trx
            .selectFrom('ludy_finance.payment_collection_webhook_event')
            .select(['id', 'amount', 'currency', 'provider', 'intent_id', 'legal_entity_id', 'proposal_id'])
            .where('org_id', '=', orgId)
            .where('id', '=', eventId)
            .executeTakeFirst()
        : undefined;
      const intentId = ref.ids.intentId ?? webhookEvent?.intent_id ?? (!eventId ? ref.recordId : null);
      const intent = intentId
        ? await trx
            .selectFrom('ludy_finance.payment_collection_intent')
            .select(['id', 'amount', 'currency', 'provider', 'legal_entity_id'])
            .where('org_id', '=', orgId)
            .where('id', '=', intentId)
            .executeTakeFirst()
        : undefined;
      if (!webhookEvent && !intent) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const entityId = webhookEvent?.legal_entity_id ?? intent?.legal_entity_id ?? null;
      if (!entityAllowed(entityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (intent?.id ?? webhookEvent?.intent_id) {
        values['collection.intentId'] = intent?.id ?? webhookEvent!.intent_id!;
      }
      values['collection.amount'] = webhookEvent?.amount ?? intent!.amount;
      values['collection.currency'] = webhookEvent?.currency ?? intent!.currency;
      values['collection.provider'] = webhookEvent?.provider ?? intent!.provider;
      values['collection.legalEntityId'] = entityId;
      values['collection.hasExistingProposal'] =
        (webhookEvent?.proposal_id !== null && webhookEvent?.proposal_id !== undefined) ||
        (ref.ids.proposalId !== null && ref.ids.proposalId !== undefined);
      return { ok: true, values, recordEntityId: entityId, confidential: false };
    }

    case 'finance.voucher.recorded': {
      const voucherId = ref.ids.voucherId ?? ref.recordId;
      if (!voucherId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const voucher = await trx
        .selectFrom('ludy_finance.cash_voucher')
        .select(['id', 'voucher_type', 'amount', 'legal_entity_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', voucherId)
        .executeTakeFirst();
      if (!voucher) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(voucher.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['voucher.id'] = voucher.id;
      values['voucher.type'] = voucher.voucher_type;
      values['voucher.amount'] = voucher.amount;
      values['voucher.legalEntityId'] = voucher.legal_entity_id;
      return { ok: true, values, recordEntityId: voucher.legal_entity_id, confidential: false };
    }

    case 'finance.invoice.overdue': {
      const invoiceId = ref.ids.invoiceId ?? ref.recordId;
      if (invoiceId) values['invoice.id'] = invoiceId;
      if (ref.scalars.overdueDays !== null && ref.scalars.overdueDays !== undefined) {
        values['invoice.overdueDays'] = ref.scalars.overdueDays;
      }
      const entityId = isUuid(ref.ids.legalEntityId) ? ref.ids.legalEntityId : null;
      if (!entityAllowed(entityId, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      if (entityId) values['invoice.legalEntityId'] = entityId;
      return { ok: true, values, recordEntityId: entityId, confidential: false };
    }

    case 'projects.task.created': {
      const taskId = ref.ids.taskId ?? ref.recordId;
      if (!taskId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const task = await trx
        .selectFrom('ludy_kernel.task')
        .select(['id', 'status', 'legal_entity_id', 'assignee_position_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(task.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      const projTask = await trx
        .selectFrom('ludy_projects.project_task')
        .select(['project_id', 'priority', 'issue_type'])
        .where('org_id', '=', orgId)
        .where('task_id', '=', task.id)
        .executeTakeFirst();
      let assigneeUserId: string | null = null;
      if (task.assignee_position_id) {
        const pos = await trx
          .selectFrom('ludy_kernel.position')
          .select(['holder_user_id'])
          .where('org_id', '=', orgId)
          .where('id', '=', task.assignee_position_id)
          .executeTakeFirst();
        assigneeUserId = pos?.holder_user_id ?? null;
      }
      values['task.id'] = task.id;
      values['task.status'] = task.status;
      if (assigneeUserId) values['task.assigneeUserId'] = assigneeUserId;
      if (projTask) {
        values['task.projectId'] = projTask.project_id;
        values['task.priority'] = projTask.priority;
        values['task.issueType'] = projTask.issue_type;
      }
      return { ok: true, values, recordEntityId: task.legal_entity_id, confidential: false };
    }

    case 'projects.cycle.completed': {
      const cycleId = ref.ids.cycleId ?? ref.recordId;
      if (!cycleId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const cycle = await trx
        .selectFrom('ludy_projects.project_cycle')
        .select(['id', 'project_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', cycleId)
        .executeTakeFirst();
      if (!cycle) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read completed-cycle metrics from project_cycle_snapshot so carried-over or later-reopened tasks stay accurate.
      const counts = await trx
        .selectFrom('ludy_projects.project_cycle_snapshot as s')
        .select([
          sql<number>`count(*)::int`.as('total'),
          sql<number>`count(*) FILTER (WHERE s.task_status = 'done')::int`.as('completed'),
        ])
        .where('s.org_id', '=', orgId)
        .where('s.project_id', '=', cycle.project_id)
        .where('s.cycle_id', '=', cycle.id)
        .executeTakeFirst();
      values['cycle.id'] = cycle.id;
      values['cycle.projectId'] = cycle.project_id;
      values['cycle.totalCount'] = counts?.total ?? 0;
      values['cycle.completedCount'] = counts?.completed ?? 0;
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'projects.budget.threshold_crossed': {
      const projectId = ref.ids.projectId ?? ref.recordId;
      if (!projectId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const project = await trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'cost_alert_tier', 'budget_currency', 'budget_amount', 'default_hourly_cost_rate'])
        .where('org_id', '=', orgId)
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      values['budget.projectId'] = project.id;
      values['budget.costAlertTier'] = project.cost_alert_tier ?? ref.scalars.costAlertTier ?? null;
      values['budget.currency'] = project.budget_currency;
      if (ref.scalars.usedPercent !== null && ref.scalars.usedPercent !== undefined) {
        values['budget.usedPercent'] = ref.scalars.usedPercent;
      } else if (project.budget_amount !== null) {
        const budgetDec = money(project.budget_amount);
        if (budgetDec.greaterThan(0)) {
          const [{ rows: timeRows }, { rows: expenseRows }, { rows: materialRows }] = await Promise.all([
            sql<{ labor_cost_amount: string }>`
              SELECT COALESCE(
                pg_catalog.sum(
                  pg_catalog.round(
                    (te.duration_minutes::numeric * COALESCE(te.cost_rate, p.default_hourly_cost_rate, 0)) / 60,
                    4
                  )
                ),
                0
              )::text AS labor_cost_amount
              FROM ludy_projects.time_entry te
              JOIN ludy_projects.project p
                ON p.org_id = te.org_id
               AND p.id = te.project_id
              WHERE te.org_id = ${orgId}::uuid
                AND te.project_id = ${project.id}::uuid
                AND te.ended_at IS NOT NULL
                AND te.duration_minutes IS NOT NULL
                AND te.duration_minutes > 0`.execute(trx),
            sql<{ expense_total_amount: string }>`
              SELECT COALESCE(pg_catalog.sum(pe.amount), 0)::text AS expense_total_amount
              FROM ludy_projects.project_expense pe
              WHERE pe.org_id = ${orgId}::uuid
                AND pe.project_id = ${project.id}::uuid
                AND pe.currency = ${project.budget_currency}`.execute(trx),
            sql<{ material_cost_amount: string }>`
              SELECT COALESCE(
                pg_catalog.sum(
                  pg_catalog.round(GREATEST(0::numeric, pmi.quantity - pmi.returned_quantity) * pmi.unit_cost, 4)
                ),
                0
              )::text AS material_cost_amount
              FROM ludy_projects.project_material_issue pmi
              WHERE pmi.org_id = ${orgId}::uuid
                AND pmi.project_id = ${project.id}::uuid
                AND pmi.currency = ${project.budget_currency}
                AND pmi.status <> 'voided'`.execute(trx),
          ]);
          const totalCostDec = money(timeRows[0]?.labor_cost_amount ?? '0')
            .plus(money(expenseRows[0]?.expense_total_amount ?? '0'))
            .plus(money(materialRows[0]?.material_cost_amount ?? '0'))
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
          values['budget.usedPercent'] = totalCostDec
            .mul(100)
            .div(budgetDec)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toNumber();
        }
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'meetings.minutes.published': {
      const meetingId = ref.ids.meetingId ?? ref.recordId;
      if (!meetingId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (meeting_read RLS only allows 'user'/'agent' actors).
      const { rows } = await sql<{
        id: string;
        visibility: string;
        action_item_count: number;
        has_deal: boolean;
        has_project: boolean;
      }>`
        SELECT id, visibility, action_item_count, has_deal, has_project
        FROM ludy_kernel.automation_meeting_snapshot(${meetingId}::uuid, ${actorCtx.userId}::uuid)
      `.execute(trx);
      const meeting = rows[0];
      if (!meeting) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const isPrivate = meeting.visibility !== 'org';
      values['meeting.id'] = meeting.id;
      values['meeting.visibility'] = meeting.visibility;
      values['meeting.actionItemCount'] = meeting.action_item_count;
      values['meeting.hasDeal'] = meeting.has_deal;
      values['meeting.hasProject'] = meeting.has_project;
      return { ok: true, values, recordEntityId: null, confidential: isPrivate };
    }

    case 'hr.leave.approved': {
      const leaveId = ref.ids.leaveRequestId ?? ref.recordId;
      if (!leaveId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (hr_leave_request_select RLS requires ctx_actor_type() = 'user').
      const { rows } = await sql<{
        id: string;
        employee_id: string;
        employee_user_id: string | null;
        days: string;
        kind: string;
        department_id: string | null;
        legal_entity_id: string;
        start_on: string | Date;
        end_on: string | Date;
      }>`
        SELECT id, employee_id, employee_user_id, days, kind, department_id, legal_entity_id, start_on, end_on
        FROM ludy_kernel.automation_hr_leave_snapshot(${leaveId}::uuid)
      `.execute(trx);
      const leave = rows[0];
      if (!leave) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(leave.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['leave.id'] = leave.id;
      values['leave.employeeId'] = leave.employee_id;
      if (leave.employee_user_id) values['leave.employeeUserId'] = leave.employee_user_id;
      values['leave.daysCount'] = Number(leave.days);
      values['leave.kind'] = leave.kind;
      values['leave.departmentId'] = leave.department_id;
      values['leave.legalEntityId'] = leave.legal_entity_id;
      values['leave.startOn'] =
        typeof leave.start_on === 'string'
          ? leave.start_on.slice(0, 10)
          : new Date(leave.start_on).toISOString().slice(0, 10);
      values['leave.endOn'] =
        typeof leave.end_on === 'string'
          ? leave.end_on.slice(0, 10)
          : new Date(leave.end_on).toISOString().slice(0, 10);
      return { ok: true, values, recordEntityId: leave.legal_entity_id, confidential: false };
    }

    case 'hr.payslip.published': {
      const runId = ref.ids.runId ?? ref.recordId;
      if (!runId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      // Read via SystemActor SECURITY DEFINER snapshot helper (hr_payroll_run_select RLS requires ctx_actor_type() = 'user').
      const { rows } = await sql<{
        id: string;
        month: string;
        legal_entity_id: string;
      }>`
        SELECT id, month, legal_entity_id
        FROM ludy_kernel.automation_hr_payroll_run_snapshot(${runId}::uuid)
      `.execute(trx);
      const run = rows[0];
      if (!run) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      if (!entityAllowed(run.legal_entity_id, flowLegalEntityId, actorCtx)) {
        return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      }
      values['payroll.runId'] = run.id;
      values['payroll.period'] = run.month;
      values['payroll.legalEntityId'] = run.legal_entity_id;
      return { ok: true, values, recordEntityId: run.legal_entity_id, confidential: false };
    }

    case 'kernel.conversation.inbound_recorded': {
      const convId = ref.ids.conversationId ?? ref.recordId;
      if (!convId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const conv = await trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'kind', 'channel_connection_id', 'assignee_user_id', 'party_id', 'last_seq'])
        .where('org_id', '=', orgId)
        .where('id', '=', convId)
        .executeTakeFirst();
      if (!conv) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const canRead = await actorCanAccessConversation(trx, orgId, actorCtx, conv, false);
      if (!canRead) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const channel = await trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['provider'])
        .where('org_id', '=', orgId)
        .where('id', '=', conv.channel_connection_id)
        .executeTakeFirst();
      const party = conv.party_id
        ? await trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind'])
            .where('org_id', '=', orgId)
            .where('id', '=', conv.party_id)
            .executeTakeFirst()
        : undefined;
      let isFirstMessage = conv.last_seq <= 1;
      if (ref.ids.messageId) {
        const msg = await trx
          .selectFrom('ludy_kernel.conversation_message')
          .select(['seq'])
          .where('org_id', '=', orgId)
          .where('conversation_id', '=', conv.id)
          .where('id', '=', ref.ids.messageId)
          .executeTakeFirst();
        if (msg) {
          isFirstMessage = msg.seq <= 1;
        }
      }
      values['conversation.id'] = conv.id;
      values['conversation.kind'] = conv.kind;
      values['conversation.provider'] = channel?.provider ?? ref.scalars.provider ?? null;
      values['conversation.isUnassigned'] = conv.assignee_user_id === null;
      values['conversation.isFirstMessage'] = isFirstMessage;
      if (party) {
        values['party.id'] = party.id;
        values['party.kind'] = party.kind;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'social.variant.outperforming': {
      const variantId = ref.ids.variantId ?? ref.recordId;
      if (!variantId) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      const variant = await trx
        .selectFrom('ludy_social.post_variant')
        .select(['id', 'provider', 'post_id'])
        .where('org_id', '=', orgId)
        .where('id', '=', variantId)
        .executeTakeFirst();
      if (!variant) return { ok: false, reasonCode: 'RECORD_UNREADABLE' };
      values['variant.id'] = variant.id;
      values['variant.provider'] = variant.provider;
      values['variant.postId'] = variant.post_id;
      if (ref.scalars.ratio !== null && ref.scalars.ratio !== undefined) {
        values['variant.ratio'] = ref.scalars.ratio;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }

    case 'schedule.cron': {
      if (ref.scalars.weekday !== null && ref.scalars.weekday !== undefined) {
        values['schedule.weekday'] = ref.scalars.weekday;
      }
      if (ref.scalars.dayOfMonth !== null && ref.scalars.dayOfMonth !== undefined) {
        values['schedule.dayOfMonth'] = ref.scalars.dayOfMonth;
      }
      if (ref.scalars.hour !== null && ref.scalars.hour !== undefined) {
        values['schedule.hour'] = ref.scalars.hour;
      }
      return { ok: true, values, recordEntityId: null, confidential: false };
    }
  }
}

// --- Template resolution helper ---

function resolveStepString(
  raw: unknown,
  snapshot: FlowSnapshotContext,
  taintedSteps: ReadonlySet<string>,
  maxLength: number,
): { value: string; tainted: boolean } {
  const input = typeof raw === 'string' ? raw : '';
  const result = interpolateFlowTemplate(input, snapshot, taintedSteps, maxLength);
  return { value: result.text, tainted: result.usedTainted };
}

function resolveStepPayloadTemplates(
  raw: Record<string, unknown>,
  snapshot: FlowSnapshotContext,
  taintedSteps: ReadonlySet<string>,
): { payload: Record<string, unknown>; tainted: boolean } {
  let tainted = false;
  const resolveVal = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const res = interpolateFlowTemplate(v, snapshot, taintedSteps, 2000);
      if (res.usedTainted) tainted = true;
      return res.text;
    }
    if (Array.isArray(v)) {
      return v.map(resolveVal);
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'prototype' || Object.hasOwn(Object.prototype, k)) continue;
        out[k] = resolveVal(child);
      }
      return out;
    }
    return v;
  };
  const payload = resolveVal(raw) as Record<string, unknown>;
  return { payload, tainted };
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let bytes = 0;
  let end = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return value.slice(0, end);
}

function redactSummary(
  summary: Record<string, unknown>,
  confidential: boolean,
): Record<string, unknown> {
  if (!confidential) return summary;
  return { redacted: true };
}

function serializeStepSummary(
  summary: Record<string, unknown>,
  confidential: boolean,
  maxBytes = 4096,
): string {
  const redacted = redactSummary(summary, confidential);
  const direct = JSON.stringify(redacted);
  if (Buffer.byteLength(direct, 'utf8') <= maxBytes) return direct;

  // Trim string fields to fit inside the 4096-byte JSONB column CHECK budget.
  for (const perStringCap of [1024, 512, 256, 128]) {
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(redacted)) {
      trimmed[k] = typeof v === 'string' ? truncateUtf8Bytes(v, perStringCap) : v;
    }
    trimmed.truncated = true;
    const candidate = JSON.stringify(trimmed);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
  }

  return JSON.stringify({
    truncated: true,
    keys: Object.keys(redacted).slice(0, 16),
  });
}

// --- CRUD Commands ---

export const flowCreate = defineCommand({
  name: 'kernel.flow.create',
  input: zFlowCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may create a flow');
    }
    const conditions: FlowConditions = input.conditions ?? { combinator: 'and', rules: [] };
    validateConditionFields(input.triggerEvent, conditions);
    const derived = computeFlowDerivedMeta(input.triggerEvent, input.steps);
    const legalEntityId = input.legalEntityId ?? null;
    if (legalEntityId) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.automation_flow')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        description: input.description ?? null,
        template_key: input.templateKey ?? null,
        status: 'draft',
        trigger_type: input.triggerType,
        trigger_event: input.triggerEvent,
        trigger_config: JSON.stringify(input.triggerConfig ?? {}),
        conditions: JSON.stringify(conditions),
        steps: JSON.stringify(input.steps),
        required_modules: derived.requiredModules,
        max_risk: derived.maxRisk,
        legal_entity_id: legalEntityId,
        created_by: ctx.actor.userId,
        updated_by: ctx.actor.userId,
        logic_author_ids: [ctx.actor.userId],
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      flow_id: inserted.id,
      trigger_event: inserted.trigger_event,
      max_risk: inserted.max_risk,
      required_modules: inserted.required_modules,
    });
    await ctx.activity('kernel.automation_flow', inserted.id, 'flow.created', 'Created automation flow');
    return mapFlowRow(inserted);
  },
});

export const flowUpdate = defineCommand({
  name: 'kernel.flow.update',
  input: zFlowUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may update a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be edited');
    }

    const triggerType = (input.triggerType ?? current.trigger_type) as FlowTriggerType;
    const triggerEvent = (input.triggerEvent ?? current.trigger_event) as FlowTriggerEvent;
    const isSchedule = (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(triggerEvent);
    if (triggerType === 'schedule' && !isSchedule) {
      throw new DomainError('VALIDATION', 422, 'Schedule flow requires a schedule trigger event');
    }
    if (triggerType === 'event' && isSchedule) {
      throw new DomainError('VALIDATION', 422, 'Event flow requires an event trigger');
    }

    const conditions =
      input.conditions ??
      (zFlowConditions.safeParse(current.conditions).success
        ? (zFlowConditions.parse(current.conditions) as FlowConditions)
        : { combinator: 'and' as const, rules: [] });
    validateConditionFields(triggerEvent, conditions);

    const steps = input.steps ?? zFlowSteps.parse(current.steps);
    const derived = computeFlowDerivedMeta(triggerEvent, steps);

    const legalEntityId =
      input.legalEntityId !== undefined ? input.legalEntityId : current.legal_entity_id;
    if (legalEntityId) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }

    const logicChanged =
      input.triggerType !== undefined ||
      input.triggerEvent !== undefined ||
      input.triggerConfig !== undefined ||
      input.conditions !== undefined ||
      input.steps !== undefined ||
      input.legalEntityId !== undefined;
    const mustPauseForReenable =
      current.status === 'enabled' &&
      logicChanged &&
      current.enabled_by !== ctx.actor.userId;

    if (
      current.status === 'enabled' &&
      !mustPauseForReenable &&
      triggerType === 'schedule' &&
      current.trigger_type !== 'schedule'
    ) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_enable:' || ${ctx.orgId}::text))`.execute(
        ctx.trx,
      );
      const schedCount = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'enabled')
        .where('trigger_type', '=', 'schedule')
        .where('id', '!=', current.id)
        .executeTakeFirst();
      if ((schedCount?.n ?? 0) >= FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG) {
        throw new DomainError(
          'FLOW_LIMIT_REACHED',
          422,
          `At most ${FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG} scheduled flows may be enabled per organization`,
        );
      }
    }

    const nextVersion = current.version + 1;
    const nextLogicAuthorIds = logicChanged
      ? Array.from(
          new Set([
            ...(current.logic_author_ids ?? []),
            current.created_by,
            current.updated_by,
            ctx.actor.userId,
          ]),
        )
      : current.logic_author_ids;
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        name: input.name ?? current.name,
        description: input.description !== undefined ? input.description : current.description,
        trigger_type: triggerType,
        trigger_event: triggerEvent,
        trigger_config:
          input.triggerConfig !== undefined
            ? JSON.stringify(input.triggerConfig)
            : JSON.stringify(asRecord(current.trigger_config)),
        conditions: JSON.stringify(conditions),
        steps: JSON.stringify(steps),
        required_modules: derived.requiredModules,
        max_risk: derived.maxRisk,
        legal_entity_id: legalEntityId,
        version: nextVersion,
        // Preserve cumulative logic authors across partial logic and metadata-only edits so P10 four-eyes attribution cannot be cleared.
        updated_by: logicChanged ? ctx.actor.userId : current.updated_by,
        logic_author_ids: nextLogicAuthorIds,
        updated_at: ctx.now,
        ...(mustPauseForReenable
          ? {
              status: 'paused',
              paused_reason: 'edited_requires_reenable',
              enabled_by: null,
              enabled_at: null,
            }
          : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id, version: nextVersion, max_risk: updated.max_risk });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.updated', 'Updated automation flow');
    return mapFlowRow(updated);
  },
});

export const flowEnable = defineCommand({
  name: 'kernel.flow.enable',
  input: zFlowIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may enable a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be enabled');
    }
    if (current.legal_entity_id) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, current.legal_entity_id);
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_enable:' || ${ctx.orgId}::text))`.execute(
      ctx.trx,
    );
    const enabledCounts = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .select([
        sql<number>`count(*)::int`.as('total'),
        sql<number>`count(*) FILTER (WHERE trigger_type = 'schedule')::int`.as('scheduled'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'enabled')
      .where('id', '!=', current.id)
      .executeTakeFirst();

    if ((enabledCounts?.total ?? 0) >= FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG) {
      throw new DomainError(
        'FLOW_LIMIT_REACHED',
        422,
        `At most ${FLOW_LIMITS.MAX_ENABLED_FLOWS_PER_ORG} flows may be enabled per organization`,
      );
    }
    if (
      current.trigger_type === 'schedule' &&
      (enabledCounts?.scheduled ?? 0) >= FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG
    ) {
      throw new DomainError(
        'FLOW_LIMIT_REACHED',
        422,
        `At most ${FLOW_LIMITS.MAX_SCHEDULED_FLOWS_PER_ORG} scheduled flows may be enabled per organization`,
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'enabled',
        enabled_by: ctx.actor.userId,
        enabled_at: ctx.now,
        paused_reason: null,
        consecutive_fails: 0,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id, enabled_by: ctx.actor.userId });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.enabled', 'Enabled automation flow');
    return mapFlowRow(updated);
  },
});

export const flowPause = defineCommand({
  name: 'kernel.flow.pause',
  input: zFlowPauseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may pause a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    if (current.status === 'archived') {
      throw new DomainError('FLOW_ARCHIVED', 409, 'Archived flows cannot be paused');
    }
    const reason = input.reason ?? 'manual';
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'paused',
        paused_reason: reason,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.paused', 'Paused automation flow');
    return mapFlowRow(updated);
  },
});

export const flowArchive = defineCommand({
  name: 'kernel.flow.archive',
  input: zFlowIdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMIN_ROLES,
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin may archive a flow');
    }
    const current = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .forUpdate()
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    }
    const updated = await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({
        status: 'archived',
        paused_reason: null,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ flow_id: updated.id });
    await ctx.activity('kernel.automation_flow', updated.id, 'flow.archived', 'Archived automation flow');
    return mapFlowRow(updated);
  },
});

// --- Execution Engine (kernel.flow.dispatch) ---

export interface FlowDispatchResult {
  readonly runId: string | null;
  readonly status: FlowRunStatus;
  readonly reasonCode: string | null;
  readonly deduplicated: boolean;
  readonly stepsExecuted: number;
  readonly proposalsEnqueued: string[];
}

async function autoPauseAndAlert(
  ctx: CommandContext,
  flowId: string,
  runId: string,
  reason: 'actor_permission_lost' | 'consecutive_failures',
): Promise<void> {
  await ctx.trx
    .updateTable('ludy_kernel.automation_flow')
    .set({
      status: 'paused',
      paused_reason: reason,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', flowId)
    .execute();
  const recipients = await ownersAndAdmins(ctx);
  if (recipients.length > 0) {
    await notifyMembers(ctx, {
      kind: 'kernel.flow_paused',
      users: recipients,
      key: `flow_paused:${flowId}:${reason}:${runId}`,
      subject: { type: 'kernel.automation_flow', id: flowId },
      detail: { reason },
      required: true,
    });
  }
}

async function resolveLineage(
  trx: Transaction<Database>,
  orgId: string,
  flowId: string,
  triggerEventId: string,
): Promise<{
  causationRootEventId: string;
  causationParentRunId: string | null;
  recursionDepth: number;
  loopBlock: 'LOOP_SELF_BLOCKED' | 'LOOP_DEPTH_EXCEEDED' | null;
}> {
  const emitted = await trx
    .selectFrom('ludy_kernel.automation_flow_emitted_event')
    .select(['run_id'])
    .where('org_id', '=', orgId)
    .where('event_id', '=', triggerEventId)
    .executeTakeFirst();
  if (!emitted) {
    return {
      causationRootEventId: triggerEventId,
      causationParentRunId: null,
      recursionDepth: 0,
      loopBlock: null,
    };
  }
  const { rows: ancestors } = await sql<{
    id: string;
    flow_id: string;
    causation_root_event_id: string;
    recursion_depth: number;
    hop: number;
  }>`
    WITH RECURSIVE chain AS (
      SELECT r.id, r.flow_id, r.causation_root_event_id, r.causation_parent_run_id, r.recursion_depth, 0 AS hop
      FROM ludy_kernel.automation_flow_run r
      WHERE r.org_id = ${orgId}::uuid AND r.id = ${emitted.run_id}::uuid
      UNION ALL
      SELECT p.id, p.flow_id, p.causation_root_event_id, p.causation_parent_run_id, p.recursion_depth, c.hop + 1
      FROM ludy_kernel.automation_flow_run p
      JOIN chain c ON p.org_id = ${orgId}::uuid AND p.id = c.causation_parent_run_id
      WHERE c.hop < 10
    )
    SELECT id, flow_id, causation_root_event_id, recursion_depth, hop
    FROM chain
    ORDER BY hop ASC`.execute(trx);

  const parent = ancestors[0];
  if (!parent) {
    return {
      causationRootEventId: triggerEventId,
      causationParentRunId: null,
      recursionDepth: 0,
      loopBlock: null,
    };
  }
  const nextDepth = parent.recursion_depth + 1;
  const selfLoop = ancestors.some((a) => a.flow_id === flowId);
  if (selfLoop) {
    return {
      causationRootEventId: parent.causation_root_event_id,
      causationParentRunId: parent.id,
      recursionDepth: nextDepth,
      loopBlock: 'LOOP_SELF_BLOCKED',
    };
  }
  if (nextDepth > FLOW_LIMITS.MAX_RECURSION_DEPTH) {
    return {
      causationRootEventId: parent.causation_root_event_id,
      causationParentRunId: parent.id,
      recursionDepth: nextDepth,
      loopBlock: 'LOOP_DEPTH_EXCEEDED',
    };
  }
  return {
    causationRootEventId: parent.causation_root_event_id,
    causationParentRunId: parent.id,
    recursionDepth: nextDepth,
    loopBlock: null,
  };
}

async function checkRateCaps(
  trx: Transaction<Database>,
  orgId: string,
  flowId: string,
  now: Date,
): Promise<boolean> {
  const oneHourAgo = new Date(now.getTime() - 3_600_000);
  const oneDayAgo = new Date(now.getTime() - 86_400_000);
  const { rows } = await sql<{
    flow_hour: number;
    flow_day: number;
    org_hour: number;
    org_day: number;
    org_active: number;
  }>`
    SELECT
      count(*) FILTER (WHERE flow_id = ${flowId}::uuid AND started_at >= ${oneHourAgo}::timestamptz)::int AS flow_hour,
      count(*) FILTER (WHERE flow_id = ${flowId}::uuid AND started_at >= ${oneDayAgo}::timestamptz)::int AS flow_day,
      count(*) FILTER (WHERE started_at >= ${oneHourAgo}::timestamptz)::int AS org_hour,
      count(*) FILTER (WHERE started_at >= ${oneDayAgo}::timestamptz)::int AS org_day,
      count(*) FILTER (WHERE status IN ('queued', 'running', 'waiting_ai') AND lease_expires_at > ${now}::timestamptz)::int AS org_active
    FROM ludy_kernel.automation_flow_run
    WHERE org_id = ${orgId}::uuid
      AND started_at >= ${oneDayAgo}::timestamptz`.execute(trx);
  const c = rows[0];
  if (!c) return true;
  if (c.flow_hour >= FLOW_LIMITS.MAX_RUNS_PER_FLOW_HOUR) return false;
  if (c.flow_day >= FLOW_LIMITS.MAX_RUNS_PER_FLOW_DAY) return false;
  if (c.org_hour >= FLOW_LIMITS.MAX_RUNS_PER_ORG_HOUR) return false;
  if (c.org_day >= FLOW_LIMITS.MAX_RUNS_PER_ORG_DAY) return false;
  if (c.org_active >= FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG) return false;
  return true;
}

export const flowDispatch = defineCommand({
  name: 'kernel.flow.dispatch',
  input: zFlowDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.automation_flow', id: input.flowId }),
  handler: async (ctx, input): Promise<FlowDispatchResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only the system actor may dispatch flows');
    }

    const initialFlow = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();

    if (
      !initialFlow ||
      initialFlow.status !== 'enabled' ||
      initialFlow.trigger_event !== input.triggerEventType
    ) {
      return {
        runId: null,
        status: 'skipped',
        reasonCode: 'FLOW_NOT_ENABLED',
        deduplicated: false,
        stepsExecuted: 0,
        proposalsEnqueued: [],
      };
    }

    if (!initialFlow.enabled_by) {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow')
        .set({ status: 'paused', paused_reason: 'actor_permission_lost', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', initialFlow.id)
        .execute();
      return {
        runId: null,
        status: 'blocked',
        reasonCode: 'ACTOR_REVOKED',
        deduplicated: false,
        stepsExecuted: 0,
        proposalsEnqueued: [],
      };
    }

    let flow = initialFlow;
    let actingUserId: string = initialFlow.enabled_by;

    const idempotencyKey = input.idempotencyKey ?? `event:${input.triggerEventId}`;
    const leaseExpiresAt = new Date(ctx.now.getTime() + FLOW_LIMITS.LEASE_SECONDS * 1000);

    // Crash-safe deduplication and lease claim/reclaim (FOR UPDATE SKIP LOCKED).
    const existingLocked = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('flow_id', '=', flow.id)
      .where('idempotency_key', '=', idempotencyKey)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();

    const checkLiveActor = async (): Promise<AutomationActorContext | null> => {
      const candidate = await loadAutomationActorContext(ctx, actingUserId);
      const valid =
        candidate !== null &&
        candidate.activeMember &&
        candidate.accountActive &&
        (candidate.role === 'owner' || candidate.role === 'admin') &&
        (flow.legal_entity_id === null || actorHasEntityAccess(candidate, flow.legal_entity_id));
      return valid ? candidate : null;
    };

    const checkModulesEnabled = async (): Promise<boolean> => {
      let offApps: readonly string[] | null = null;
      for (const mod of flow.required_modules) {
        if (mod === 'kernel') continue;
        if (ctx.appEnabled) {
          if (!(await ctx.appEnabled(mod))) return false;
        } else {
          if (offApps === null) offApps = await offAppsOf(ctx.trx, ctx.orgId);
          if (!ctx.installed(mod) || offApps.includes(mod)) return false;
        }
      }
      return true;
    };

    let runId: string;
    let startStepIndex = 0;
    let actorCtx: AutomationActorContext;
    const stepOutputs = new Map<string, Map<string, unknown>>();
    const taintedStepIds = new Set<string>();
    const proposalsEnqueued: string[] = [];

    if (existingLocked) {
      if (TERMINAL_RUN_STATUSES.has(existingLocked.status)) {
        return {
          runId: existingLocked.id,
          status: existingLocked.status as FlowRunStatus,
          reasonCode: existingLocked.reason_code,
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      const existingLease = existingLocked.lease_expires_at
        ? new Date(existingLocked.lease_expires_at)
        : null;
      if (existingLease && existingLease > ctx.now) {
        return {
          runId: existingLocked.id,
          status: existingLocked.status as FlowRunStatus,
          reasonCode: 'LEASE_ACTIVE',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      const failResumed = async (
        status: FlowRunStatus,
        reasonCode: string,
      ): Promise<FlowDispatchResult> => {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({
            status,
            reason_code: reasonCode,
            lease_expires_at: null,
            updated_at: ctx.now,
            finished_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingLocked.id)
          .execute();
        ctx.audit({
          flow_id: flow.id,
          run_id: existingLocked.id,
          status,
          reason_code: reasonCode,
          acting_user_id: actingUserId,
          proposals_enqueued: 0,
        });
        return {
          runId: existingLocked.id,
          status,
          reasonCode,
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      };

      // Fail closed if flow definition or acting user changed while the run lease was expired.
      if (
        existingLocked.flow_version !== flow.version ||
        existingLocked.acting_user_id !== actingUserId
      ) {
        return failResumed('failed', 'FLOW_VERSION_CHANGED');
      }

      // Re-verify loop/recursion lineage BEFORE reclaiming the expired lease.
      const resumedLineage = await resolveLineage(
        ctx.trx,
        ctx.orgId,
        flow.id,
        existingLocked.trigger_event_id,
      );
      if (resumedLineage.loopBlock) {
        return failResumed('blocked', resumedLineage.loopBlock);
      }

      // Re-verify live acting_user_id privilege BEFORE reclaiming the expired lease.
      const liveActor = await checkLiveActor();
      if (!liveActor) {
        await autoPauseAndAlert(ctx, flow.id, existingLocked.id, 'actor_permission_lost');
        return failResumed('blocked', 'ACTOR_REVOKED');
      }
      actorCtx = liveActor;

      if (!(await checkModulesEnabled())) {
        return failResumed('skipped', 'MODULE_DISABLED');
      }

      // Lease expired and all live guards passed: reclaim atomically and resume from next_step_index.
      runId = existingLocked.id;
      startStepIndex = existingLocked.next_step_index;
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status: 'running',
          lease_expires_at: leaseExpiresAt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .execute();

      const priorSteps = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .orderBy('step_index', 'asc')
        .execute();
      for (const ps of priorSteps) {
        stepOutputs.set(ps.step_id, new Map(Object.entries(asRecord(ps.output_summary))));
        if (ps.tainted_output) taintedStepIds.add(ps.step_id);
        if (ps.proposal_id) proposalsEnqueued.push(ps.proposal_id);
      }
    } else {
      // Check if another worker currently holds the lock on an existing row.
      const lockedElsewhere = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_run')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('flow_id', '=', flow.id)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst();
      if (lockedElsewhere) {
        return {
          runId: lockedElsewhere.id,
          status: lockedElsewhere.status as FlowRunStatus,
          reasonCode: 'LEASE_ACTIVE',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }

      // Serialize new run admissions per org BEFORE checking caps or inserting the run row.
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('automation_flow_dispatch:' || ${ctx.orgId}::text))`.execute(
        ctx.trx,
      );

      // Re-read the flow row after acquiring the org dispatch lock so concurrent
      // auto-pauses (circuit breaker, actor_permission_lost) or admin edits are visible.
      const freshFlow = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', flow.id)
        .executeTakeFirst();
      if (
        !freshFlow ||
        freshFlow.status !== 'enabled' ||
        freshFlow.trigger_event !== input.triggerEventType
      ) {
        return {
          runId: null,
          status: 'skipped',
          reasonCode: 'FLOW_NOT_ENABLED',
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      if (!freshFlow.enabled_by) {
        return {
          runId: null,
          status: 'blocked',
          reasonCode: 'ACTOR_REVOKED',
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      flow = freshFlow;
      actingUserId = freshFlow.enabled_by;

      const lineage = await resolveLineage(ctx.trx, ctx.orgId, flow.id, input.triggerEventId);
      const storedDepth = Math.min(lineage.recursionDepth, FLOW_LIMITS.MAX_RECURSION_DEPTH);

      const insertTerminalRun = async (
        status: FlowRunStatus,
        reasonCode: string,
      ): Promise<FlowDispatchResult> => {
        const created = await ctx.trx
          .insertInto('ludy_kernel.automation_flow_run')
          .values({
            org_id: ctx.orgId,
            flow_id: flow.id,
            flow_version: flow.version,
            trigger_event_id: input.triggerEventId,
            trigger_event_type: input.triggerEventType,
            idempotency_key: idempotencyKey,
            causation_root_event_id: lineage.causationRootEventId,
            causation_parent_run_id: lineage.causationParentRunId,
            recursion_depth: storedDepth,
            acting_user_id: actingUserId,
            next_step_index: 0,
            status,
            reason_code: reasonCode,
            lease_expires_at: null,
            started_at: ctx.now,
            updated_at: ctx.now,
            finished_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'flow_id', 'idempotency_key']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (!created) {
          return {
            runId: null,
            status: 'skipped',
            reasonCode: 'DUPLICATE_RUN',
            deduplicated: true,
            stepsExecuted: 0,
            proposalsEnqueued: [],
          };
        }
        if (reasonCode === 'ACTOR_REVOKED') {
          await autoPauseAndAlert(ctx, flow.id, created.id, 'actor_permission_lost');
        }
        ctx.audit({
          flow_id: flow.id,
          run_id: created.id,
          status,
          reason_code: reasonCode,
          acting_user_id: actingUserId,
          proposals_enqueued: 0,
        });
        return {
          runId: created.id,
          status,
          reasonCode,
          deduplicated: false,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      };

      // 1. Loop / recursion guard (checked before inserting active run).
      if (lineage.loopBlock) {
        return insertTerminalRun('blocked', lineage.loopBlock);
      }

      // 2. Live acting_user_id authorization check.
      const liveActor = await checkLiveActor();
      if (!liveActor) {
        return insertTerminalRun('blocked', 'ACTOR_REVOKED');
      }
      actorCtx = liveActor;

      // 3. Required modules enabled and entitled check.
      if (!(await checkModulesEnabled())) {
        return insertTerminalRun('skipped', 'MODULE_DISABLED');
      }

      // 4. Rate caps (checked under the org advisory lock BEFORE inserting a running row).
      const withinCaps = await checkRateCaps(ctx.trx, ctx.orgId, flow.id, ctx.now);
      if (!withinCaps) {
        return insertTerminalRun('blocked', 'RATE_LIMITED');
      }

      const createdRun = await ctx.trx
        .insertInto('ludy_kernel.automation_flow_run')
        .values({
          org_id: ctx.orgId,
          flow_id: flow.id,
          flow_version: flow.version,
          trigger_event_id: input.triggerEventId,
          trigger_event_type: input.triggerEventType,
          idempotency_key: idempotencyKey,
          causation_root_event_id: lineage.causationRootEventId,
          causation_parent_run_id: lineage.causationParentRunId,
          recursion_depth: storedDepth,
          acting_user_id: actingUserId,
          next_step_index: 0,
          status: 'running',
          lease_expires_at: leaseExpiresAt,
          started_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'flow_id', 'idempotency_key']).doNothing())
        .returning('id')
        .executeTakeFirst();

      if (!createdRun) {
        return {
          runId: null,
          status: 'skipped',
          reasonCode: 'DUPLICATE_RUN',
          deduplicated: true,
          stepsExecuted: 0,
          proposalsEnqueued: [],
        };
      }
      runId = createdRun.id;
    }

    const finalizeRun = async (
      status: FlowRunStatus,
      reasonCode: string | null,
      nextStepIndex: number,
      stepsExecuted: number,
    ): Promise<FlowDispatchResult> => {
      await ctx.trx
        .updateTable('ludy_kernel.automation_flow_run')
        .set({
          status,
          reason_code: reasonCode,
          next_step_index: nextStepIndex,
          lease_expires_at: null,
          updated_at: ctx.now,
          finished_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .execute();

      ctx.audit({
        flow_id: flow.id,
        run_id: runId,
        status,
        reason_code: reasonCode,
        acting_user_id: actingUserId,
        proposals_enqueued: proposalsEnqueued.length,
      });

      return {
        runId,
        status,
        reasonCode,
        deduplicated: false,
        stepsExecuted,
        proposalsEnqueued,
      };
    };

    // 5. Hydrate authoritative trigger record & enforce entity / confidentiality guards.
    const normalizedRef = normalizeTriggerEvent(input.triggerEventType, input.rawPayload);
    const hydrated = await hydrateTriggerSnapshot(
      ctx.trx,
      ctx.orgId,
      input.triggerEventType,
      normalizedRef,
      actorCtx,
      flow.legal_entity_id,
    );
    if (!hydrated.ok) {
      return finalizeRun('blocked', hydrated.reasonCode, startStepIndex, 0);
    }

    const triggerMap = new Map<string, unknown>(Object.entries(hydrated.values));

    // 6. Evaluate deterministic conditions on fresh runs.
    if (startStepIndex === 0) {
      const parsedConditions = zFlowConditions.safeParse(flow.conditions);
      const conditions: FlowConditions = parsedConditions.success
        ? parsedConditions.data
        : { combinator: 'and', rules: [] };
      const matched = evaluateFlowConditions(
        conditions,
        triggerMap,
        FLOW_TRIGGER_SPECS[input.triggerEventType].fields,
      );
      if (!matched) {
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow')
          .set({ consecutive_fails: 0, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', flow.id)
          .where('consecutive_fails', '>', 0)
          .execute();
        return finalizeRun('skipped', 'CONDITIONS_NOT_MET', 0, 0);
      }
    }

    // 7. Sequential step execution from startStepIndex.
    const parsedSteps = zFlowSteps.safeParse(flow.steps);
    if (!parsedSteps.success) {
      return finalizeRun('failed', 'INVALID_FLOW_STEPS', startStepIndex, 0);
    }
    const steps = parsedSteps.data;

    // Pre-flight Messenger channel membership check for static channelId steps (auto-pause if acting user lacks access).
    for (let idx = startStepIndex; idx < steps.length; idx += 1) {
      const step = steps[idx]!;
      if (step.actionType === 'messenger.message.system_post' && isUuid(step.config.channelId)) {
        const channelMember = await ctx.trx
          .selectFrom('ludy_messenger.channel_member')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('channel_id', '=', step.config.channelId)
          .where('user_id', '=', actingUserId)
          .executeTakeFirst();
        if (!channelMember) {
          await autoPauseAndAlert(ctx, flow.id, runId, 'actor_permission_lost');
          return finalizeRun('blocked', 'ACTOR_REVOKED', startStepIndex, 0);
        }
      }
    }

    const snapshot: FlowSnapshotContext = {
      trigger: triggerMap,
      steps: stepOutputs,
    };

    const resolvedTriggerActors = await resolveRunLineageUserActors(
      ctx.trx,
      ctx.orgId,
      runId,
      input.triggerActorUserId,
    );
    const resolvedTriggerActorUserId =
      resolvedTriggerActors.triggerActorIds[0] ?? input.triggerActorUserId ?? null;

    let nextStepIndex = startStepIndex;
    let stepsExecutedCount = 0;
    let hasWaitingApproval = proposalsEnqueued.length > 0;
    let hasFailure = false;
    let lastErrorCode: string | null = null;
    let stoppedEarly = false;

    const recordEmittedSince = async (emittedBefore: number, stepRunId: string): Promise<void> => {
      const allEmitted = ctx.emittedEventIds ? ctx.emittedEventIds() : [];
      if (allEmitted.length <= emittedBefore) return;
      const newIds = allEmitted.slice(emittedBefore);
      for (const eventId of newIds) {
        if (!isUuid(eventId)) continue;
        await ctx.trx
          .insertInto('ludy_kernel.automation_flow_emitted_event')
          .values({
            org_id: ctx.orgId,
            event_id: eventId,
            run_id: runId,
            step_run_id: stepRunId,
          })
          .onConflict((oc) => oc.columns(['org_id', 'event_id']).doNothing())
          .execute();
      }
    };

    const insertStepRun = async (row: {
      stepIndex: number;
      step: FlowStep;
      stepIdempotencyKey: string;
      riskTier: FlowRisk;
      executionMode: FlowStepExecutionMode;
      status: FlowStepStatus;
      taintedOutput: boolean;
      targetCommand: string | null;
      proposalId: string | null;
      inputSummary: Record<string, unknown>;
      outputSummary: Record<string, unknown>;
      errorCode: string | null;
    }): Promise<string> => {
      const inserted = await ctx.trx
        .insertInto('ludy_kernel.automation_flow_step_run')
        .values({
          org_id: ctx.orgId,
          run_id: runId,
          step_index: row.stepIndex,
          step_id: row.step.id,
          step_kind: row.step.kind,
          action_type: row.step.actionType,
          risk_tier: row.riskTier,
          execution_mode: row.executionMode,
          status: row.status,
          tainted_output: row.taintedOutput,
          target_command: row.targetCommand,
          step_idempotency_key: row.stepIdempotencyKey,
          proposal_id: row.proposalId,
          ai_step_id: null,
          input_summary: serializeStepSummary(row.inputSummary, hydrated.confidential),
          output_summary: serializeStepSummary(row.outputSummary, hydrated.confidential),
          error_code: row.errorCode,
          started_at: ctx.now,
          finished_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'run_id', 'step_index']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) return inserted.id;
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .where('step_index', '=', row.stepIndex)
        .executeTakeFirstOrThrow();
      return existing.id;
    };

    for (let stepIndex = startStepIndex; stepIndex < steps.length; stepIndex += 1) {
      const step = steps[stepIndex]!;
      const stepIdempotencyKey = `flow:${runId}:step:${stepIndex}`;

      // Defense-in-depth: never re-run an already-recorded terminal step on lease resume.
      const existingStep = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow_step_run')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .where('step_index', '=', stepIndex)
        .executeTakeFirst();
      if (existingStep && TERMINAL_STEP_STATUSES.has(existingStep.status)) {
        if (existingStep.status === 'failed' || existingStep.status === 'refused') {
          hasFailure = true;
          lastErrorCode = existingStep.error_code ?? 'STEP_FAILED';
          nextStepIndex = stepIndex + 1;
          break;
        }
        stepOutputs.set(step.id, new Map(Object.entries(asRecord(existingStep.output_summary))));
        if (existingStep.tainted_output) taintedStepIds.add(step.id);
        nextStepIndex = stepIndex + 1;
        continue;
      }

      const meta = FLOW_ACTION_REGISTRY[step.actionType];
      if (!meta) {
        hasFailure = true;
        lastErrorCode = 'ACTION_NOT_ALLOWED';
        await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: 'R3',
          executionMode: 'skipped',
          status: 'refused',
          taintedOutput: false,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { actionType: step.actionType },
          outputSummary: {},
          errorCode: 'ACTION_NOT_ALLOWED',
        });
        nextStepIndex = stepIndex + 1;
        break;
      }

      const emittedBefore = ctx.emittedEventIds ? ctx.emittedEventIds().length : 0;

      // Branch 1: AI step (deterministic AI-off degradation in Slice 1b; metered AI worker arrives in Slice 2).
      if (meta.mode === 'ai') {
        const mode = step.onAiUnavailable ?? 'use_deterministic_fallback';
        if (mode === 'use_deterministic_fallback') {
          const fallbackText =
            typeof step.config.fallbackText === 'string' && step.config.fallbackText.trim().length > 0
              ? truncateUtf8Bytes(
                  resolveStepString(step.config.fallbackText, snapshot, taintedStepIds, 1500).value,
                  1500,
                )
              : 'Ludy Flow deterministic fallback';
          const fallbackOutput: Record<string, unknown> =
            step.actionType === 'ai.classify'
              ? { label: 'other', urgency: 'normal', reason: fallbackText }
              : step.actionType === 'ai.summarize'
                ? { summary: fallbackText }
                : step.actionType === 'ai.draft'
                  ? { subject: 'Ludy Flow', body: fallbackText }
                  : { fields: {} };
          stepOutputs.set(step.id, new Map(Object.entries(fallbackOutput)));
          taintedStepIds.add(step.id);
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'ai_fallback',
            status: 'succeeded',
            taintedOutput: true,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: fallbackOutput,
            errorCode: 'AI_OFF',
          });
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else if (mode === 'skip_step') {
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'skipped',
            status: 'skipped',
            taintedOutput: false,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: {},
            errorCode: 'AI_OFF',
          });
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else {
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: 'R0',
            executionMode: 'skipped',
            status: 'skipped',
            taintedOutput: false,
            targetCommand: null,
            proposalId: null,
            inputSummary: { actionType: step.actionType },
            outputSummary: {},
            errorCode: 'AI_OFF',
          });
          stoppedEarly = true;
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
          break;
        }
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
        continue;
      }

      const runStepSafe = async <T>(
        invoke: () => Promise<
          | { status: 'ok'; value: T }
          | { status: 'refused'; refusal: { code: string } }
        >,
      ): Promise<
        | { status: 'ok'; value: T }
        | { status: 'refused'; refusal: { code: string } }
      > => {
        try {
          return await invoke();
        } catch (err) {
          if (err instanceof DomainError) {
            return { status: 'refused', refusal: { code: err.code } };
          }
          throw err;
        }
      };

      // Branch 2: Proposal-only tier (ALL R2/R3, non-internal side effects, or any command with an approval policy).
      const runtimeCmdInfo = ctx.command(step.actionType);
      const mustPropose =
        meta.mode === 'proposal' ||
        hasApprovalPolicy(step.actionType) ||
        (runtimeCmdInfo !== null && (runtimeCmdInfo.risk === 'R2' || runtimeCmdInfo.risk === 'R3'));

      if (mustPropose) {
        const rawProposalPayload = asRecord(step.config.payload ?? step.config);
        const resolved = resolveStepPayloadTemplates(rawProposalPayload, snapshot, taintedStepIds);
        const rawTitle =
          typeof step.config.title === 'string'
            ? resolveStepString(step.config.title, snapshot, taintedStepIds, 200)
            : null;
        const stepTainted = resolved.tainted || (rawTitle?.tainted ?? false) || taintedStepIds.size > 0;
        const entityFromConfig = isUuid(step.config.legalEntityId)
          ? step.config.legalEntityId
          : (flow.legal_entity_id ?? hydrated.recordEntityId);

        const attempt = await runStepSafe(() =>
          ctx.tryRun<{ proposalId: string; kind: string }>(
            'kernel.proposal.request_from_flow',
            {
              flowId: flow.id,
              flowRunId: runId,
              actingUserId,
              ...(resolvedTriggerActorUserId ? { triggerActorUserId: resolvedTriggerActorUserId } : {}),
              command: step.actionType,
              ...(rawTitle ? { title: rawTitle.value } : {}),
              payload: resolved.payload,
              legalEntityId: entityFromConfig,
              tainted: stepTainted,
            },
            { recover: (err) => err instanceof DomainError },
          ),
        );

        if (attempt.status === 'ok') {
          const stepOut = { proposalId: attempt.value.proposalId, kind: attempt.value.kind };
          stepOutputs.set(step.id, new Map(Object.entries(stepOut)));
          if (stepTainted) taintedStepIds.add(step.id);
          proposalsEnqueued.push(attempt.value.proposalId);
          hasWaitingApproval = true;
          const stepRunId = await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'proposal_enqueued',
            status: 'waiting_approval',
            taintedOutput: stepTainted,
            targetCommand: step.actionType,
            proposalId: attempt.value.proposalId,
            inputSummary: { command: step.actionType },
            outputSummary: stepOut,
            errorCode: null,
          });
          await recordEmittedSince(emittedBefore, stepRunId);
          nextStepIndex = stepIndex + 1;
          stepsExecutedCount += 1;
        } else {
          hasFailure = true;
          lastErrorCode = attempt.refusal.code;
          await insertStepRun({
            stepIndex,
            step,
            stepIdempotencyKey,
            riskTier: meta.risk,
            executionMode: 'proposal_enqueued',
            status: 'refused',
            taintedOutput: stepTainted,
            targetCommand: step.actionType,
            proposalId: null,
            inputSummary: { command: step.actionType },
            outputSummary: {},
            errorCode: attempt.refusal.code,
          });
          nextStepIndex = stepIndex + 1;
          break;
        }

        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
        continue;
      }

      // Branch 3: Auto-run R0/R1 internal actions (explicit static command names only).
      let autoResult:
        | { ok: true; output: Record<string, unknown>; tainted: boolean }
        | { ok: false; errorCode: string };

      const recoverDomain = { recover: (err: unknown) => err instanceof DomainError };

      switch (step.actionType) {
        case 'projects.flow.create_project_from_template': {
          const templateId =
            typeof step.config.templateId === 'string' && step.config.templateId.trim().length > 0
              ? resolveStepString(step.config.templateId, snapshot, taintedStepIds, 64)
              : null;
          const builtinKey =
            typeof step.config.builtinKey === 'string' && step.config.builtinKey.trim().length > 0
              ? resolveStepString(step.config.builtinKey, snapshot, taintedStepIds, 64)
              : null;
          const name =
            typeof step.config.name === 'string' && step.config.name.trim().length > 0
              ? resolveStepString(step.config.name, snapshot, taintedStepIds, 200)
              : null;
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 4000)
              : null;
          const hasValidTemplateId = templateId !== null && isUuid(templateId.value);
          const hasValidBuiltinKey = builtinKey !== null && builtinKey.value.trim().length > 0;
          if (!hasValidTemplateId && !hasValidBuiltinKey) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted =
            (templateId?.tainted ?? false) ||
            (builtinKey?.tainted ?? false) ||
            (name?.tainted ?? false) ||
            (desc?.tainted ?? false);
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'projects.flow.create_project_from_template',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                ...(hasValidTemplateId ? { templateId: templateId!.value } : {}),
                ...(hasValidBuiltinKey ? { builtinKey: builtinKey!.value } : {}),
                ...(name && name.value.trim().length > 0 ? { name: name.value } : {}),
                ...(desc ? { description: desc.value } : {}),
                ...(isUuid(step.config.ownerUserId) ? { ownerUserId: step.config.ownerUserId } : {}),
                ...(typeof step.config.startDate === 'string' ? { startDate: step.config.startDate } : {}),
                ...(typeof step.config.timeZone === 'string' ? { timeZone: step.config.timeZone } : {}),
                ...(step.config.language === 'vi' || step.config.language === 'en'
                  ? { language: step.config.language }
                  : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'projects.flow.create_task': {
          const projectId = resolveStepString(step.config.projectId, snapshot, taintedStepIds, 64);
          const title = resolveStepString(step.config.title, snapshot, taintedStepIds, 200);
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 2000)
              : null;
          const dueRes =
            typeof step.config.due === 'string'
              ? resolveStepString(step.config.due, snapshot, taintedStepIds, 64)
              : null;
          const columnRes =
            typeof step.config.columnId === 'string'
              ? resolveStepString(step.config.columnId, snapshot, taintedStepIds, 64)
              : null;
          if (!isUuid(projectId.value) || title.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const validPriorities = new Set(['none', 'low', 'medium', 'high', 'urgent']);
          const validIssueTypes = new Set(['task', 'bug', 'feature', 'improvement']);
          const validStatuses = new Set(['todo', 'in_progress', 'waiting', 'in_review', 'done']);
          const invalidDue =
            (step.config.due !== undefined &&
              step.config.due !== null &&
              typeof step.config.due !== 'string') ||
            (dueRes !== null && !z.iso.datetime({ offset: true }).safeParse(dueRes.value).success);
          const invalidColumn =
            (step.config.columnId !== undefined && typeof step.config.columnId !== 'string') ||
            (columnRes !== null && !isUuid(columnRes.value));
          if (
            (step.config.priority !== undefined &&
              (typeof step.config.priority !== 'string' || !validPriorities.has(step.config.priority))) ||
            (step.config.issueType !== undefined &&
              (typeof step.config.issueType !== 'string' || !validIssueTypes.has(step.config.issueType))) ||
            (step.config.status !== undefined &&
              (typeof step.config.status !== 'string' || !validStatuses.has(step.config.status))) ||
            invalidDue ||
            invalidColumn
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted =
            projectId.tainted ||
            title.tainted ||
            (desc?.tainted ?? false) ||
            (dueRes?.tainted ?? false) ||
            (columnRes?.tainted ?? false);
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'projects.flow.create_task',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                projectId: projectId.value,
                title: title.value,
                ...(desc ? { description: desc.value } : {}),
                ...(dueRes !== null ? { due: dueRes.value } : step.config.due === null ? { due: null } : {}),
                ...(typeof step.config.status === 'string' ? { status: step.config.status } : {}),
                ...(columnRes !== null ? { columnId: columnRes.value } : {}),
                ...(typeof step.config.priority === 'string' ? { priority: step.config.priority } : {}),
                ...(typeof step.config.issueType === 'string' ? { issueType: step.config.issueType } : {}),
                ...(isUuid(step.config.assigneePositionId)
                  ? { assigneePositionId: step.config.assigneePositionId }
                  : {}),
                ...(isUuid(step.config.cycleId) ? { cycleId: step.config.cycleId } : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.create_task': {
          const title = resolveStepString(step.config.title, snapshot, taintedStepIds, 200);
          const desc =
            typeof step.config.description === 'string'
              ? resolveStepString(step.config.description, snapshot, taintedStepIds, 2000)
              : null;
          if (title.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const validStatuses = new Set(['todo', 'in_progress', 'waiting', 'in_review', 'done']);
          if (
            step.config.status !== undefined &&
            (typeof step.config.status !== 'string' || !validStatuses.has(step.config.status))
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = title.tainted || (desc?.tainted ?? false);
          const sourceRefObj =
            step.config.sourceRef && typeof step.config.sourceRef === 'object' && !Array.isArray(step.config.sourceRef)
              ? (step.config.sourceRef as Record<string, unknown>)
              : null;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.create_task',
              {
                actingUserId,
                ...(resolvedTriggerActorUserId ? { triggerActorUserId: resolvedTriggerActorUserId } : {}),
                flowId: flow.id,
                flowRunId: runId,
                title: title.value,
                ...(desc ? { description: desc.value } : {}),
                ...(isUuid(step.config.assigneePositionId)
                  ? { assigneePositionId: step.config.assigneePositionId }
                  : {}),
                ...(typeof step.config.due === 'string' ? { due: step.config.due } : {}),
                ...(typeof step.config.status === 'string' ? { status: step.config.status } : {}),
                ...(sourceRefObj ? { sourceRef: sourceRefObj } : {}),
                legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'crm.flow.move_deal': {
          const dealId = resolveStepString(
            step.config.dealId ?? '{{trigger.deal.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const stageId = resolveStepString(step.config.stageId, snapshot, taintedStepIds, 64);
          if (!isUuid(dealId.value) || !isUuid(stageId.value)) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = dealId.tainted || stageId.tainted;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'crm.flow.move_deal',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                dealId: dealId.value,
                stageId: stageId.value,
                ...(typeof step.config.lostReason === 'string' ? { lostReason: step.config.lostReason } : {}),
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.assign_conversation': {
          const conversationId = resolveStepString(
            step.config.conversationId ?? '{{trigger.conversation.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const assigneeUserId =
            step.config.assigneeUserId === null || step.config.assigneeUserId === undefined
              ? null
              : resolveStepString(step.config.assigneeUserId, snapshot, taintedStepIds, 64).value;
          if (!isUuid(conversationId.value) || (assigneeUserId !== null && assigneeUserId !== '' && !isUuid(assigneeUserId))) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = conversationId.tainted;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.assign_conversation',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                conversationId: conversationId.value,
                assigneeUserId: assigneeUserId || null,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.flow.add_conversation_note': {
          const conversationId = resolveStepString(
            step.config.conversationId ?? '{{trigger.conversation.id}}',
            snapshot,
            taintedStepIds,
            64,
          );
          const body = resolveStepString(step.config.body, snapshot, taintedStepIds, 2000);
          if (!isUuid(conversationId.value) || body.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const tainted = conversationId.tainted || body.tainted;
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.flow.add_conversation_note',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                conversationId: conversationId.value,
                body: body.value,
                tainted,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.calendar.leave_block_add': {
          let employeeUserId =
            typeof step.config.userId === 'string'
              ? resolveStepString(step.config.userId, snapshot, taintedStepIds, 64).value
              : typeof step.config.employeeUserId === 'string'
                ? resolveStepString(step.config.employeeUserId, snapshot, taintedStepIds, 64).value
                : '';
          if (!isUuid(employeeUserId) && typeof hydrated.values['leave.employeeUserId'] === 'string') {
            employeeUserId = hydrated.values['leave.employeeUserId'] as string;
          }
          const rawStartOn =
            typeof step.config.startOn === 'string'
              ? resolveStepString(step.config.startOn, snapshot, taintedStepIds, 32).value
              : typeof hydrated.values['leave.startOn'] === 'string'
                ? (hydrated.values['leave.startOn'] as string)
                : '';
          const rawEndOn =
            typeof step.config.endOn === 'string'
              ? resolveStepString(step.config.endOn, snapshot, taintedStepIds, 32).value
              : typeof hydrated.values['leave.endOn'] === 'string'
                ? (hydrated.values['leave.endOn'] as string)
                : rawStartOn;
          const startsAt =
            typeof step.config.startsAt === 'string'
              ? resolveStepString(step.config.startsAt, snapshot, taintedStepIds, 64).value
              : /^\d{4}-\d{2}-\d{2}$/.test(rawStartOn)
                ? `${rawStartOn}T00:00:00+07:00`
                : rawStartOn;
          const endsAt =
            typeof step.config.endsAt === 'string'
              ? resolveStepString(step.config.endsAt, snapshot, taintedStepIds, 64).value
              : /^\d{4}-\d{2}-\d{2}$/.test(rawEndOn)
                ? `${rawEndOn}T23:59:59+07:00`
                : rawEndOn;
          const title = resolveStepString(
            step.config.title ?? 'Nghi phep (OOO)',
            snapshot,
            taintedStepIds,
            200,
          );
          if (
            !isUuid(employeeUserId) ||
            Number.isNaN(Date.parse(startsAt)) ||
            Number.isNaN(Date.parse(endsAt)) ||
            title.value.trim().length === 0
          ) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          const res = await runStepSafe(() =>
            ctx.tryRun<Record<string, unknown>>(
              'kernel.calendar.leave_block_add',
              {
                actingUserId,
                flowId: flow.id,
                flowRunId: runId,
                userId: employeeUserId,
                startsAt,
                endsAt,
                title: title.value,
                ...(typeof step.config.timeZone === 'string' ? { timeZone: step.config.timeZone } : {}),
                allDay: typeof step.config.allDay === 'boolean' ? step.config.allDay : true,
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? { ok: true, output: res.value, tainted: title.tainted }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'messenger.message.system_post': {
          const channelId = resolveStepString(step.config.channelId, snapshot, taintedStepIds, 64);
          const body = resolveStepString(step.config.body, snapshot, taintedStepIds, 2000);
          const tainted = channelId.tainted || body.tainted;
          if (!isUuid(channelId.value) || body.value.trim().length === 0) {
            autoResult = { ok: false, errorCode: 'VALIDATION' };
            break;
          }
          // Verify actingUserId is an active member of the target Messenger channel (prevents private-channel injection).
          const channelMember = await ctx.trx
            .selectFrom('ludy_messenger.channel_member')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('channel_id', '=', channelId.value)
            .where('user_id', '=', actingUserId)
            .executeTakeFirst();
          if (!channelMember) {
            autoResult = { ok: false, errorCode: 'CHANNEL_ACCESS_DENIED' };
            break;
          }
          const res = await runStepSafe(() =>
            ctx.tryRun<{ message: { id: string }; deduplicated: boolean }>(
              'messenger.message.system_post',
              {
                channelId: channelId.value,
                body: body.value,
                clientIdempotencyKey: stepIdempotencyKey,
                ...(typeof step.config.objectType === 'string' ? { objectType: step.config.objectType } : {}),
                ...(isUuid(step.config.objectId) ? { objectId: step.config.objectId } : {}),
              },
              recoverDomain,
            ),
          );
          autoResult =
            res.status === 'ok'
              ? {
                  ok: true,
                  output: {
                    messageId: res.value.message.id,
                    channelId: channelId.value,
                  },
                  tainted,
                }
              : { ok: false, errorCode: res.refusal.code };
          break;
        }

        case 'kernel.notification.dispatch': {
          const rawUsers = Array.isArray(step.config.users)
            ? step.config.users.filter((u): u is string => isUuid(u))
            : await ownersAndAdmins(ctx);
          const kind =
            typeof step.config.kind === 'string' && /^[a-z]+\.[a-z0-9_]+$/.test(step.config.kind)
              ? step.config.kind
              : 'kernel.flow_notice';
          const sent = await notifyMembers(ctx, {
            kind,
            users: rawUsers,
            key: stepIdempotencyKey,
            subject: { type: 'kernel.automation_flow', id: flow.id },
            legalEntityId: flow.legal_entity_id ?? hydrated.recordEntityId,
            detail: { flowId: flow.id, runId },
          });
          autoResult = { ok: true, output: { sent }, tainted: false };
          break;
        }

        default: {
          autoResult = { ok: false, errorCode: 'ACTION_NOT_ALLOWED' };
        }
      }

      if (autoResult.ok) {
        stepOutputs.set(step.id, new Map(Object.entries(autoResult.output)));
        if (autoResult.tainted) taintedStepIds.add(step.id);
        const stepRunId = await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: meta.risk,
          executionMode: 'auto_executed',
          status: 'succeeded',
          taintedOutput: autoResult.tainted,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { command: step.actionType },
          outputSummary: autoResult.output,
          errorCode: null,
        });
        await recordEmittedSince(emittedBefore, stepRunId);
        nextStepIndex = stepIndex + 1;
        stepsExecutedCount += 1;
        await ctx.trx
          .updateTable('ludy_kernel.automation_flow_run')
          .set({ next_step_index: nextStepIndex, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
      } else {
        hasFailure = true;
        lastErrorCode = autoResult.errorCode;
        await insertStepRun({
          stepIndex,
          step,
          stepIdempotencyKey,
          riskTier: meta.risk,
          executionMode: 'auto_executed',
          status: 'refused',
          taintedOutput: false,
          targetCommand: step.actionType,
          proposalId: null,
          inputSummary: { command: step.actionType },
          outputSummary: {},
          errorCode: autoResult.errorCode,
        });
        nextStepIndex = stepIndex + 1;
        break;
      }
    }

    if (hasFailure) {
      const bumped = await ctx.trx
        .updateTable('ludy_kernel.automation_flow')
        .set({ consecutive_fails: sql<number>`consecutive_fails + 1`, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', flow.id)
        .returning('consecutive_fails')
        .executeTakeFirst();
      const nextFails = bumped?.consecutive_fails ?? flow.consecutive_fails + 1;
      if (nextFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS) {
        await autoPauseAndAlert(ctx, flow.id, runId, 'consecutive_failures');
      }
      const status: FlowRunStatus = stepsExecutedCount > 0 || startStepIndex > 0 ? 'partial' : 'failed';
      return finalizeRun(status, lastErrorCode ?? 'STEP_FAILED', nextStepIndex, stepsExecutedCount);
    }

    await ctx.trx
      .updateTable('ludy_kernel.automation_flow')
      .set({ consecutive_fails: 0, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', flow.id)
      .where('consecutive_fails', '>', 0)
      .execute();

    if (hasWaitingApproval) {
      return finalizeRun('waiting_approval', null, nextStepIndex, stepsExecutedCount);
    }
    if (stoppedEarly) {
      return finalizeRun(
        stepsExecutedCount > 1 || startStepIndex > 0 ? 'partial' : 'skipped',
        'AI_OFF',
        nextStepIndex,
        stepsExecutedCount,
      );
    }
    return finalizeRun('succeeded', null, nextStepIndex, stepsExecutedCount);
  },
});

// --- Read-Only Queries ---

export const flowList = defineQuery({
  name: 'kernel.flow.list',
  input: zFlowListInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<FlowView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    else if (input.includeArchived === false) q = q.where('status', '!=', 'archived');
    if (input.triggerEvent) q = q.where('trigger_event', '=', input.triggerEvent);
    const rows = await q
      .orderBy('created_at', 'desc')
      .limit(input.limit ?? 50)
      .execute();
    const redact = ctx.role !== 'owner' && ctx.role !== 'admin';
    return rows.map((row) => mapFlowRow(row, redact));
  },
});

export const flowGet = defineQuery({
  name: 'kernel.flow.get',
  input: zFlowIdInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<FlowView> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.flowId)
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Flow not found');
    const redact = ctx.role !== 'owner' && ctx.role !== 'admin';
    return mapFlowRow(row, redact);
  },
});

export const flowRunsList = defineQuery({
  name: 'kernel.flow.runs.list',
  input: zFlowRunsListInput,
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowRunView[]> => {
    // Join automation_flow so le_scope on automation_flow governs run visibility too.
    let q = ctx.trx
      .selectFrom('ludy_kernel.automation_flow_run as r')
      .innerJoin('ludy_kernel.automation_flow as f', (join) =>
        join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.flow_id'),
      )
      .select([
        'r.id',
        'r.flow_id',
        'r.flow_version',
        'r.trigger_event_id',
        'r.trigger_event_type',
        'r.idempotency_key',
        'r.causation_root_event_id',
        'r.causation_parent_run_id',
        'r.recursion_depth',
        'r.acting_user_id',
        'r.next_step_index',
        'r.status',
        'r.reason_code',
        'r.ai_tokens_in',
        'r.ai_tokens_out',
        'r.started_at',
        'r.updated_at',
        'r.finished_at',
      ])
      .where('r.org_id', '=', ctx.orgId);
    if (input.flowId) q = q.where('r.flow_id', '=', input.flowId);
    if (input.status) q = q.where('r.status', '=', input.status);
    const runs = await q
      .orderBy('r.started_at', 'desc')
      .limit(input.limit ?? 30)
      .execute();

    if (runs.length === 0) return [];
    const runIds = runs.map((r) => r.id);
    const stepRows = await ctx.trx
      .selectFrom('ludy_kernel.automation_flow_step_run')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('run_id', 'in', runIds)
      .orderBy('step_index', 'asc')
      .execute();
    const redactSummaries = ctx.role !== 'owner' && ctx.role !== 'admin';
    const byRun = new Map<string, FlowStepRunView[]>();
    for (const s of stepRows) {
      const list = byRun.get(s.run_id) ?? [];
      list.push(mapStepRunRow(s, redactSummaries));
      byRun.set(s.run_id, list);
    }

    return runs.map((r) => ({
      id: r.id,
      flowId: r.flow_id,
      flowVersion: r.flow_version,
      triggerEventId: r.trigger_event_id,
      triggerEventType: r.trigger_event_type,
      idempotencyKey: r.idempotency_key,
      causationRootEventId: r.causation_root_event_id,
      causationParentRunId: r.causation_parent_run_id,
      recursionDepth: r.recursion_depth,
      actingUserId: r.acting_user_id,
      nextStepIndex: r.next_step_index,
      status: r.status as FlowRunStatus,
      reasonCode: r.reason_code,
      aiTokensIn: r.ai_tokens_in,
      aiTokensOut: r.ai_tokens_out,
      startedAt: toIso(r.started_at),
      updatedAt: toIso(r.updated_at),
      finishedAt: toIsoNullable(r.finished_at),
      steps: byRun.get(r.id) ?? [],
    }));
  },
});

async function loadDryRunSamples(
  ctx: QueryContext,
  triggerEvent: FlowTriggerEvent,
  limit: number,
  legalEntityId: string | null,
  allowedEntityIds: readonly string[] | '*',
): Promise<Array<{ recordId: string; values: Record<string, unknown>; summary: Record<string, unknown> }>> {
  const effectiveEntityIds: readonly string[] | null =
    legalEntityId !== null
      ? [legalEntityId]
      : allowedEntityIds === '*'
        ? null
        : allowedEntityIds;
  if (effectiveEntityIds !== null && effectiveEntityIds.length === 0) {
    return [];
  }

  switch (triggerEvent) {
    case 'crm.deal.won':
    case 'crm.deal.stage_changed':
    case 'crm.deal.stale': {
      // Deals do not carry a legal_entity_id column; fail closed for entity-scoped callers
      // or entity-scoped dry runs unless the deal is tied to a quote issued by an allowed entity.
      let q = ctx.trx
        .selectFrom('ludy_crm.deal as d')
        .leftJoin('ludy_crm.pipeline_stage as s', (join) =>
          join.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'),
        )
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
        )
        .select([
          'd.id',
          'd.amount',
          'd.currency',
          'd.stage_id',
          'd.owner_user_id',
          'd.party_id',
          's.kind as stage_kind',
          'p.kind as party_kind',
          'p.tax_code as party_tax_code',
        ])
        .where('d.org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) {
        q = q.where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_crm.quote as q')
              .select('q.id')
              .whereRef('q.org_id', '=', 'd.org_id')
              .whereRef('q.deal_id', '=', 'd.id')
              .where('q.issuer_entity_id', 'in', [...effectiveEntityIds]),
          ),
        );
      }
      const deals = await q.orderBy('d.created_at', 'desc').limit(limit).execute();
      return deals.map((d) => ({
        recordId: d.id,
        values: {
          'deal.id': d.id,
          'deal.amount': d.amount ?? '0',
          'deal.currency': d.currency ?? 'VND',
          'deal.stageId': d.stage_id,
          'deal.stageKind': d.stage_kind ?? null,
          'deal.ownerUserId': d.owner_user_id,
          'party.id': d.party_id,
          ...(d.party_kind ? { 'party.kind': d.party_kind } : {}),
          'party.hasTaxCode': Boolean(d.party_tax_code && d.party_tax_code.trim().length > 0),
        },
        summary: { dealId: d.id, amount: d.amount ?? '0', currency: d.currency ?? 'VND' },
      }));
    }

    case 'crm.quote.accepted': {
      let q = ctx.trx
        .selectFrom('ludy_crm.quote as q')
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'q.org_id').onRef('p.id', '=', 'q.party_id'),
        )
        .select([
          'q.id',
          'q.total',
          'q.currency',
          'q.deal_id',
          'q.party_id',
          'q.status',
          'p.kind as party_kind',
        ])
        .where('q.org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('q.issuer_entity_id', 'in', [...effectiveEntityIds]);
      const quotes = await q.orderBy('q.created_at', 'desc').limit(limit).execute();
      return quotes.map((quote) => ({
        recordId: quote.id,
        values: {
          'quote.id': quote.id,
          'quote.total': quote.total,
          'quote.currency': quote.currency,
          'deal.id': quote.deal_id,
          'party.id': quote.party_id,
          ...(quote.party_kind ? { 'party.kind': quote.party_kind } : {}),
        },
        summary: { quoteId: quote.id, total: quote.total, status: quote.status },
      }));
    }

    case 'hr.leave.approved': {
      let q = ctx.trx
        .selectFrom('ludy_hr.leave_request')
        .select(['id', 'employee_id', 'days', 'kind', 'department_id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const leaves = await q.orderBy('created_at', 'desc').limit(limit).execute();
      return leaves.map((l) => ({
        recordId: l.id,
        values: {
          'leave.id': l.id,
          'leave.employeeId': l.employee_id,
          'leave.daysCount': Number(l.days),
          'leave.kind': l.kind,
          'leave.departmentId': l.department_id,
          'leave.legalEntityId': l.legal_entity_id,
        },
        summary: { leaveId: l.id, kind: l.kind, days: Number(l.days) },
      }));
    }

    case 'finance.voucher.recorded': {
      let q = ctx.trx
        .selectFrom('ludy_finance.cash_voucher')
        .select(['id', 'voucher_type', 'amount', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId);
      if (effectiveEntityIds !== null) q = q.where('legal_entity_id', 'in', [...effectiveEntityIds]);
      const vouchers = await q.orderBy('created_at', 'desc').limit(limit).execute();
      return vouchers.map((v) => ({
        recordId: v.id,
        values: {
          'voucher.id': v.id,
          'voucher.type': v.voucher_type,
          'voucher.amount': v.amount,
          'voucher.legalEntityId': v.legal_entity_id,
        },
        summary: { voucherId: v.id, type: v.voucher_type, amount: v.amount },
      }));
    }

    case 'kernel.conversation.inbound_recorded': {
      // Conversations are org-level (no legal_entity_id); fail closed when scoped to specific legal entities.
      if (effectiveEntityIds !== null) return [];
      const convs = await ctx.trx
        .selectFrom('ludy_kernel.conversation as c')
        .leftJoin('ludy_kernel.channel_connection as cc', (join) =>
          join.onRef('cc.org_id', '=', 'c.org_id').onRef('cc.id', '=', 'c.channel_connection_id'),
        )
        .leftJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'c.org_id').onRef('p.id', '=', 'c.party_id'),
        )
        .select([
          'c.id',
          'c.kind',
          'c.assignee_user_id',
          'c.party_id',
          'c.last_seq',
          'cc.provider as channel_provider',
          'p.kind as party_kind',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .orderBy('c.created_at', 'desc')
        .limit(limit)
        .execute();
      return convs.map((c) => ({
        recordId: c.id,
        values: {
          'conversation.id': c.id,
          'conversation.kind': c.kind,
          ...(c.channel_provider ? { 'conversation.provider': c.channel_provider } : {}),
          'conversation.isUnassigned': c.assignee_user_id === null,
          'conversation.isFirstMessage': c.last_seq <= 1,
          'party.id': c.party_id,
          ...(c.party_kind ? { 'party.kind': c.party_kind } : {}),
        },
        summary: { conversationId: c.id, kind: c.kind },
      }));
    }

    default:
      return [];
  }
}

export const flowDryRun = defineQuery({
  name: 'kernel.flow.dry_run',
  input: zFlowDryRunInput,
  access: ADMIN_ROLES,
  handler: async (ctx, input): Promise<FlowDryRunResult> => {
    let triggerEvent: FlowTriggerEvent;
    let conditions: FlowConditions;
    let legalEntityId: string | null = input.legalEntityId ?? null;

    if (input.flowId) {
      const flow = await ctx.trx
        .selectFrom('ludy_kernel.automation_flow')
        .select(['trigger_event', 'conditions', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.flowId)
        .executeTakeFirst();
      if (!flow) throw new DomainError('NOT_FOUND', 404, 'Flow not found');
      triggerEvent = flow.trigger_event as FlowTriggerEvent;
      const parsed = zFlowConditions.safeParse(flow.conditions);
      conditions = parsed.success ? parsed.data : { combinator: 'and', rules: [] };
      if (legalEntityId === null) legalEntityId = flow.legal_entity_id;
    } else if (input.triggerEvent) {
      triggerEvent = input.triggerEvent;
      conditions = input.conditions ?? { combinator: 'and', rules: [] };
    } else {
      throw new DomainError('VALIDATION', 422, 'Either flowId or triggerEvent is required for dry run');
    }

    if (legalEntityId !== null) {
      await assertLegalEntityExistsAndAccessible(ctx.trx, ctx.orgId, legalEntityId);
    }
    const { rows: scopeRows } = await sql<{ scope: string[] | null }>`
      SELECT ludy_kernel.ctx_le_scope() AS scope
    `.execute(ctx.trx);
    const scopeList = scopeRows[0]?.scope ?? [];
    const allowedEntityIds: readonly string[] | '*' = scopeList.includes('*') ? '*' : scopeList;

    validateConditionFields(triggerEvent, conditions);
    const triggerModule = FLOW_TRIGGER_SPECS[triggerEvent].module;
    if (triggerModule !== 'kernel') {
      if (ctx.appEnabled) {
        if (!(await ctx.appEnabled(triggerModule))) {
          return { triggerEvent, checked: 0, matched: 0, samples: [] };
        }
      } else {
        const offApps = await offAppsOf(ctx.trx, ctx.orgId);
        if (!ctx.installed(triggerModule) || offApps.includes(triggerModule)) {
          return { triggerEvent, checked: 0, matched: 0, samples: [] };
        }
      }
    }
    const limit = Math.min(input.limit ?? FLOW_LIMITS.DRY_RUN_LIMIT, FLOW_LIMITS.DRY_RUN_LIMIT);
    const rows = await loadDryRunSamples(ctx, triggerEvent, limit, legalEntityId, allowedEntityIds);
    const allowlist = FLOW_TRIGGER_SPECS[triggerEvent].fields;

    let matched = 0;
    const samples = rows.map((row) => {
      const ok = evaluateFlowConditions(conditions, new Map(Object.entries(row.values)), allowlist);
      if (ok) matched += 1;
      return {
        recordId: row.recordId,
        matched: ok,
        summary: row.summary,
      };
    });

    return {
      triggerEvent,
      checked: samples.length,
      matched,
      samples,
    };
  },
});

export const automationFlowCommands: CommandDef<any, any>[] = [
  flowCreate,
  flowUpdate,
  flowEnable,
  flowPause,
  flowArchive,
  flowDispatch,
  flowProposalRequest,
];

export const automationFlowQueries: QueryDef<any, any>[] = [
  flowList,
  flowGet,
  flowRunsList,
  flowDryRun,
];
