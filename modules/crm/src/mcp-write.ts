// SPDX-License-Identifier: AGPL-3.0-only
// The CRM commands an MCP grant that holds `ludy.engage.write` may run (epic #3857, E2, issue #3861; ADR-0051 decisions 2, 10 and 11): open a deal, move it between stages, save or revise a draft quote,
// edit a deal it made, mark a next step done or snooze it. Each is a twin of the app's own command, with its input, handler and checks, declared for owners and admins alone (what `register()` opens `mcp` to) and for the engage
// scope; it runs in the grant's sealed write context, where the database lets it write exactly the rows its step writes (ludy_kernel.mcp_write_row_ok): a deal and its stages, a draft quote and its lines,
// a next step's status. Not here, because they leave Ludy or move money (R2 and R3, proposals in E4): sending a quote, accepting or declining one, a payment, an invoice.
import { DomainError, defineCommand, requireMcpGrant, type CommandDef } from '@ludy/kernel-runtime';
import { zDyBundleItems, zMcpDealUpdate, zMcpProposeBundleInput } from '@ludy/kernel-contract';
import { bookingLinkDeal, bookingMarkNoShow } from './bookings.ts';
import { mcpDossierAttachResearch } from './company-dossier.ts';
import { dealCreate, dealMove, dealUpdateByGrant } from './deals.ts';
import { stageDyBundleRow } from './dy-bundles.ts';
import { mcpEnrichmentProposeExternal } from './enrichment-connectors.ts';
import { nextStepDone, nextStepSnooze } from './next-steps.ts';
import { quoteRevise, quoteSave } from './quotes.ts';

const ADMINS = ['owner', 'admin'] as const;
const SCOPE = 'ludy.engage.write' as const;

function twin<I, O>(name: string, base: CommandDef<I, O>): CommandDef<I, O> {
  return defineCommand({ name, input: base.input, risk: 'R1', sideEffect: 'internal', access: ADMINS, mcp: { scope: SCOPE }, ...(base.target ? { target: base.target } : {}), handler: base.handler });
}

export const mcpDealCreate = twin('crm.mcp.deal_create', dealCreate);
export const mcpDealMove = twin('crm.mcp.deal_move', dealMove);
// The edit of a deal this very grant made (#6624): its own input (title, amount, expected close; never the customer, the owner or the stage) and its own handler, which refuses every other deal; the database
// refuses it again (`ludy_crm.deal.ai_grant_id`, written only from the sealed context).
export const mcpDealUpdate = defineCommand({
  name: 'crm.mcp.deal_update',
  input: zMcpDealUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: SCOPE },
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: dealUpdateByGrant,
});
export const mcpQuoteSave = twin('crm.mcp.quote_save', quoteSave);
export const mcpQuoteRevise = twin('crm.mcp.quote_revise', quoteRevise);
export const mcpNextStepDone = twin('crm.mcp.next_step_done', nextStepDone);
export const mcpNextStepSnooze = twin('crm.mcp.next_step_snooze', nextStepSnooze);
export const mcpBookingMarkNoShow = twin('crm.mcp.booking_mark_no_show', bookingMarkNoShow);
export const mcpBookingLinkDeal = twin('crm.mcp.booking_link_deal', bookingLinkDeal);
export { mcpEnrichmentProposeExternal };

export { mcpDossierAttachResearch };

export const mcpDyBundleStage = defineCommand({
  name: 'crm.mcp.dy_bundle_stage',
  input: zMcpProposeBundleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  mcp: { scope: SCOPE },
  mcpPrefetch: (input) =>
    input.sourceKind === 'meeting_published'
      ? [{ query: 'meetings.mcp.visible_ids', input: { meetingIds: [input.sourceId.toLowerCase()] } }]
      : [],
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input) => {
    const { grantId } = requireMcpGrant(ctx, { companyOnly: true, scope: SCOPE });
    if (!grantId) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới đề xuất được gói hành động');
    const items = zDyBundleItems.parse({
      dealNote: input.dealNote ?? null,
      replyDraft: input.replyDraft ?? null,
      proposedTask: input.proposedTask ?? null,
    });
    const { created, bundle } = await stageDyBundleRow(ctx, {
      dealId: input.dealId,
      partyId: null,
      conversationId: input.conversationId ?? null,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sourceOccurredAt: input.sourceOccurredAt ?? ctx.now.toISOString(),
      hasExplicitSourceOccurredAt: input.sourceOccurredAt !== undefined,
      sourceSnapshotToken: input.sourceSnapshotToken,
      idempotencyKey: `mcp:${grantId}:${input.idempotencyKey}`,
      origin: 'mcp',
      coworker: 'sales',
      aiGrantId: grantId,
      agentRunRef: input.agent_run_ref ?? null,
      wakeEventId: input.wake_event_id ?? null,
      items,
    });
    return { id: bundle.id, dealId: bundle.dealId, status: bundle.status, created };
  },
});

export const mcpCrmWriteCommands = [mcpDealCreate, mcpDealMove, mcpDealUpdate, mcpQuoteSave, mcpQuoteRevise, mcpNextStepDone, mcpNextStepSnooze, mcpBookingMarkNoShow, mcpBookingLinkDeal, mcpDossierAttachResearch, mcpDyBundleStage, mcpEnrichmentProposeExternal];
