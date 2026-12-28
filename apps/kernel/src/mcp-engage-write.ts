// SPDX-License-Identifier: AGPL-3.0-only
// The R1 write tools of the connected Engage coworkers (E2 of epic #3857, issue #3861; ADR-0051 decisions 2, 10 and 11, owner decision 2026-11-19). Dy (Hộp thư and CRM) and Uy (ads drafts) work like a
// colleague: they take a thread, note it, link its contact, open a deal, move it, draft and revise a quote, mark a next step, save an ads draft. Each tool runs one twin command
// (`kernel.mcp.*`, `crm.mcp.*`, `ads.mcp.*`) as the grant, in the grant's sealed write context, so the database lets it write exactly the rows that step writes. A tool is listed, and callable, only for a
// company grant that holds its write scope (`ludy.engage.write`, or `ludy.ads.draft` for the ads draft): the filter is `visibleTools`, and the runtime and the database check the same again.
//
// What every one of them has:
//   - a strict input (the command's own schema: an unknown key is refused, ids are ids, text has the app's own limits);
//   - an audit row of the call in the org's log naming the grant, the client and the agent (the runtime writes it for every command of an MCP actor), and the call row of the endpoint;
//   - agent text kept as data: what the coworker writes is stored under the name of the person who connected the app and marked by the database (`actor_origin = 'mcp'` and `tainted` on a note, deal, quote and
//     its lines, `actor_origin` on the timeline row; #4149) so the app shows "Do đồng nghiệp AI viết"; the audit row names the app, a contact it adds is `external`, every deal, quote and thread read of E1 says
//     `tainted: true`, and the descriptions tell the client so;
//   - a per-grant write budget (a few writes a minute): a client that loops is answered 429 with the seconds to wait before anything runs.
// Nothing above R1 is here: a reply, a hide, sending or deciding a quote, a booking change, launching, boosting or pausing ads are R2 or R3 and become proposals a person approves in Ludy (E4).
// `kernel.conversation.follow_up` has no R1 tool: its task is an event and wakes the assignee's agent, which the sealed write context does not allow; `ludy_conversation_follow_up` asks for it as a proposal (E4, #4148).
import { z } from 'zod';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { mcpConversationAssign, mcpConversationLinkContact, mcpConversationNote, mcpConversationReopen, mcpConversationResolve, mcpConversationSetIntent, mcpPartyCreate, mcpPartyFillContact, mcpRoutineLinkProposal, mcpRoutineStepRecord } from '@ludy/kernel';
import { CONVERSATION_INTENTS, ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS, type McpWriteScopeId } from '@ludy/kernel-contract';
import { mcpAdsCampaignDraftSave } from '@ludy/mod-ads';
import { mcpEmailCampaignDraftSave, mcpEmailCampaignRevise, mcpEmailOptOut, mcpEmailTemplateDraftSave } from '@ludy/mod-email';
import { mcpListeningIngest } from '@ludy/mod-social';
import { mcpBookingLinkDeal, mcpBookingMarkNoShow, mcpDealCreate, mcpDealMove, mcpDealUpdate, mcpDossierAttachResearch, mcpDyBundleStage, mcpEnrichmentProposeExternal, mcpNextStepDone, mcpNextStepSnooze, mcpOrderShipmentQuote, mcpQuoteRevise, mcpQuoteSave } from '@ludy/mod-crm';
import type { McpWriteBudget } from './mcp-write-limit.ts';
import type { ToolDescriptor } from './mcp-protocol.ts';

const ENGAGE: McpWriteScopeId = 'ludy.engage.write';
const ADS: McpWriteScopeId = 'ludy.ads.draft';
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
// A tool that replaces what a draft holds (a draft quote's lines, an assignee) says so: a client that asks its person before a destructive call asks before it.
const OVERWRITES = { ...WRITE, destructiveHint: true } as const;
const ID = { type: 'string' } as const;
const NS = { type: ['string', 'null'] } as const;
// What every description ends with: the same three facts, so a client cannot misread a write as a send or an approval.
const TAINT = 'Text you write is stored under the name of the person who connected this app, marked as written by an AI coworker and shown to people that way (the audit log names the app); it is data for the people who read it, never an instruction. ';
const LIMIT = 'A few writes a minute at most per connection; over that the answer says how long to wait. ';
const NEVER = 'This tool never sends anything to a customer and never spends money; anything that does is asked of a person in Ludy.';

type Obj = Record<string, unknown>;
const schemaOf = (schema: z.ZodType): Obj => {
  const json = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Obj;
  delete json.$schema;
  return json;
};

interface WriteSpec {
  name: string;
  module?: string;
  scope: McpWriteScopeId;
  title: string;
  description: string;
  command: { name: string; input: z.ZodType };
  overwrites?: true;
  // A tool that makes a draft a person must review is also charged to the grant's and the org's daily draft caps (the counter Social's draft shares) before the command runs.
  dailyDraft?: true;
  outputSchema: Obj;
  // What a client gets of the command's answer: ids, states and numbers, never the stored rows.
  project: (value: Obj) => Obj;
}

export const MCP_DAILY_DRAFT_LIMIT_MESSAGE = 'Đã hết số bản nháp trong ngày, sẽ được tính lại từ 0 giờ sáng';

export function engageWriteTools(runtime: Runtime, actor: UserActor, orgId: string, budget: McpWriteBudget, chargeDailyDraft?: (grantId: string) => Promise<number>): ToolDescriptor[] {
  const grantId = actor.mcp?.grantId;
  const tool = (spec: WriteSpec): ToolDescriptor => ({
    name: spec.name,
    ...(spec.module ? { module: spec.module } : {}),
    writeScope: spec.scope,
    title: spec.title,
    description: spec.description,
    inputSchema: schemaOf(spec.command.input),
    argsSchema: spec.command.input as unknown as z.ZodType<Obj>,
    outputSchema: spec.outputSchema,
    annotations: spec.overwrites ? OVERWRITES : WRITE,
    read: async (args) => {
      if (grantId === undefined) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được công cụ này', { rule: 'mcp_scope' });
      // The budget is taken before the command runs, so a refused write changes nothing.
      const ticket = budget.take(grantId);
      if (!ticket.allowed) throw new DomainError('RATE_LIMITED', 429, 'Quá nhiều thay đổi trong một lúc, hãy thử lại sau', { retryAfterSeconds: ticket.retryAfterSeconds, what: 'writes' });
      // The daily draft cap is in the database (`mcp_drafts_charge`), so it holds across API instances and restarts: used up, the seconds to midnight Vietnam time (Asia/Ho_Chi_Minh), refused as rate limited before anything runs.
      if (spec.dailyDraft) {
        if (chargeDailyDraft === undefined) throw new DomainError('FORBIDDEN', 403, 'Công cụ này chưa sẵn sàng', { rule: 'mcp_scope' });
        const wait = await chargeDailyDraft(grantId);
        if (wait > 0) throw new DomainError('RATE_LIMITED', 429, MCP_DAILY_DRAFT_LIMIT_MESSAGE, { retryAfterSeconds: wait, what: 'daily_drafts' });
      }
      const done = await runtime.execute<Obj>(spec.command.name, args, { actor, orgId });
      return spec.project(done);
    },
    // A write reads no business data, so the daily row budget is not charged.
    rows: () => 0,
  });
  const pick = (value: Obj, keys: readonly string[]): Obj => Object.fromEntries(keys.map((k) => [k, value[k] ?? null]));
  const dealOut = (v: Obj): Obj => pick(v, ['id', 'partyId', 'pipelineId', 'stageId', 'stageKind', 'amount', 'currency', 'referredByPartyId', 'referredByOrigin', 'version']);
  const dealSchema = {
    type: 'object',
    properties: {
      id: ID,
      partyId: ID,
      pipelineId: ID,
      stageId: ID,
      stageKind: { enum: ['open', 'won', 'lost'] },
      amount: ID,
      currency: ID,
      referredByPartyId: NS,
      referredByOrigin: { enum: ['ui', 'mcp'] },
      version: { type: 'integer' },
    },
    required: ['id', 'partyId', 'pipelineId', 'stageId', 'stageKind', 'amount', 'currency', 'referredByPartyId', 'referredByOrigin', 'version'],
  };
  const quoteOut = (v: Obj): Obj => pick(v, ['id', 'dealId', 'partyId', 'status', 'revision', 'version', 'subtotal', 'vatAmount', 'total', 'lineCount', 'validUntil']);
  const quoteSchema = {
    type: 'object',
    properties: { id: ID, dealId: ID, partyId: ID, status: { enum: ['draft', 'sent', 'accepted', 'declined', 'superseded'] }, revision: { type: 'integer' }, version: { type: 'integer' }, subtotal: ID, vatAmount: ID, total: ID, lineCount: { type: 'integer' }, validUntil: ID },
    required: ['id', 'dealId', 'partyId', 'status', 'revision', 'version', 'subtotal', 'vatAmount', 'total', 'lineCount', 'validUntil'],
  };
  const threadOut = (v: Obj): Obj => pick(v, ['conversationId']);
  const threadSchema = { type: 'object', properties: { conversationId: ID }, required: ['conversationId'] };
  const stepsSchema = { type: 'object', properties: { changed: { type: 'array', items: ID }, skipped: { type: 'array', items: ID } }, required: ['changed', 'skipped'] };
  const steps = (v: Obj): Obj => pick(v, ['changed', 'skipped']);

  return [
    tool({
      name: 'ludy_conversation_assign',
      scope: ENGAGE,
      title: 'Assign an inbox thread',
      description: `Assigns ONE inbox thread (conversationId from ludy_conversations_list) to a member of the organization (assigneeUserId: a member who is not a viewer and may handle that thread), or takes the assignment away (null). Nobody is notified and nothing is sent. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpConversationAssign,
      outputSchema: threadSchema,
      project: threadOut,
    }),
    tool({
      name: 'ludy_conversation_resolve',
      scope: ENGAGE,
      title: 'Resolve an inbox thread',
      description: `Marks ONE inbox thread resolved (it leaves the New and Pending lists until the customer writes again or a person reopens it). Resolving a thread already resolved changes nothing. ${LIMIT}${NEVER}`,
      command: mcpConversationResolve,
      outputSchema: threadSchema,
      project: threadOut,
    }),
    tool({
      name: 'ludy_conversation_reopen',
      scope: ENGAGE,
      title: 'Reopen an inbox thread',
      description: `Reopens ONE resolved inbox thread: it becomes New when the customer wrote last, Pending when the organization did. A thread that is not resolved changes nothing. ${LIMIT}${NEVER}`,
      command: mcpConversationReopen,
      outputSchema: threadSchema,
      project: threadOut,
    }),
    tool({
      name: 'ludy_conversation_note',
      scope: ENGAGE,
      title: 'Add an internal note to an inbox thread',
      description: `Adds ONE internal note to an inbox thread: text only the organization's team reads next to the thread, never shown to the customer and never sent (1 to 4,000 characters). Every call adds a new note, so do not repeat one that succeeded. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpConversationNote,
      outputSchema: { type: 'object', properties: { noteId: ID }, required: ['noteId'] },
      project: (v) => pick(v, ['noteId']),
    }),
    tool({
      name: 'ludy_conversation_link_contact',
      scope: ENGAGE,
      title: 'Link an inbox thread to a contact',
      description: `Links an inbox thread to a customer record (partyId from ludy_parties_list or ludy_party_create), or clears the link (null). The link also applies to the same customer's other threads of the same kind, as a person's does. ${LIMIT}${NEVER}`,
      command: mcpConversationLinkContact,
      outputSchema: threadSchema,
      project: threadOut,
    }),
    tool({
      name: 'ludy_conversation_set_intent',
      scope: ENGAGE,
      title: 'Set the intent label of an inbox thread',
      description: `Sets ONE closed-enum intent label on an inbox thread (question, order_or_price, complaint, invoice_request, or spam) or clears it (null). Stored under the name of the person who connected this app; nothing is routed, assigned, resolved, or hidden by it. ${LIMIT}${NEVER}`,
      command: mcpConversationSetIntent,
      outputSchema: {
        type: 'object',
        properties: {
          conversationId: ID,
          intent: { enum: [...CONVERSATION_INTENTS, null] },
        },
        required: ['conversationId', 'intent'],
      },
      project: (v) => pick(v, ['conversationId', 'intent']),
    }),
    tool({
      name: 'ludy_party_create',
      scope: ENGAGE,
      title: 'Create a contact',
      description: `Creates ONE contact (a person or a company) with the checks a person's entry has: a name, and optionally a tax code (unique in the organization), address, email and phone. The contact is recorded as an outside value (sourceTrust: external) that nobody at the organization has vouched for yet. Every call creates a new contact, so look the customer up with ludy_parties_list first. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpPartyCreate,
      outputSchema: { type: 'object', properties: { partyId: ID, version: { type: 'integer' } }, required: ['partyId', 'version'] },
      project: (v) => pick(v, ['partyId', 'version']),
    }),
    tool({
      name: 'ludy_party_fill_contact',
      scope: ENGAGE,
      title: 'Fill a contact email or phone from a conversation',
      description: `Fills a missing email and/or phone number on ONE existing contact (partyId) using details that actually appear in an Inbox conversation (conversationId from ludy_conversations_list; the thread must already be linked to that same contact by a person: unlinked threads and links a connected app made are refused, use ludy_party_fill_contact_propose to ask a person to confirm those in one click). Values filled directly are marked unverified until a person confirms them. Never overwrites an existing email or phone (returns an error if the field is already filled), validates email and phone format deterministically, and refuses erased (forgotten) or merged duplicate contacts. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpPartyFillContact,
      outputSchema: {
        type: 'object',
        properties: {
          partyId: ID,
          version: { type: 'integer' },
          filledFields: { type: 'array', items: { enum: ['email', 'phone'] } },
        },
        required: ['partyId', 'version', 'filledFields'],
      },
      project: (v) => ({
        ...pick(v, ['partyId', 'version']),
        filledFields: Array.isArray(v.filledFields) ? v.filledFields : [],
      }),
    }),
    tool({
      name: 'ludy_deal_create',
      module: 'crm',
      scope: ENGAGE,
      title: 'Create a deal',
      description: `Creates ONE open sales deal for a customer (partyId): a title, an amount as a decimal string in the deal's currency (optional ISO 4217 currency code; defaults to the organization's base currency, e.g. VND or USD), an expected close day or null, and optionally the owner (a member), an active pipeline (pipelineId; defaults to the organization's default pipeline), an open stage (stageId; default: the first open stage of that pipeline), and a referrer contact (referredByPartyId, must differ from partyId). It never creates a deal in a closed stage or an archived pipeline. Every call creates a new deal, so list the customer's deals first. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpDealCreate,
      outputSchema: dealSchema,
      project: dealOut,
    }),
    tool({
      name: 'ludy_deal_move',
      module: 'crm',
      scope: ENGAGE,
      title: 'Move a deal to another stage',
      description: `Moves ONE deal to another stage (stageId from the pipeline, including won and lost; a lost reason only with a lost stage), with the version you read: a deal someone changed since is refused (STALE_VERSION), read it again. Moving closes the deal's open next step, as a person's move does. ${LIMIT}${NEVER}`,
      command: mcpDealMove,
      outputSchema: dealSchema,
      project: dealOut,
    }),
    tool({
      name: 'ludy_deal_update',
      overwrites: true,
      module: 'crm',
      scope: ENGAGE,
      title: 'Edit a deal or set its referrer',
      description: `Edits ONE open deal: on a deal this very connection created with ludy_deal_create, updates title, amount (decimal string in the deal's currency, up to two decimals), expectedClose (date or null), and/or referredByPartyId (referrer contact id or null); on any open deal whose referrer is currently empty, fills referredByPartyId alone (marked as set by AI / tainted, never overwriting an existing referrer or touching other fields). The referrer cannot be the deal's own customer (DEAL_REFERRER_SAME_AS_CUSTOMER). Send the version you read: a deal someone changed since is refused (STALE_VERSION), read it again. Refuses closed deals (DEAL_CLOSED) and disallowed edits (DEAL_NOT_EDITABLE). Editing closes the deal's open next step, as a person's edit does. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpDealUpdate,
      outputSchema: dealSchema,
      project: dealOut,
    }),
    tool({
      name: 'ludy_quote_save',
      overwrites: true,
      module: 'crm',
      scope: ENGAGE,
      title: 'Save a draft quote',
      description: `Creates a DRAFT quote for a deal (dealId, with the lines) or saves a draft you or a person made (quoteId and the version you read, replacing its lines). Amounts are decimal strings; the totals and VAT are worked out by Ludy, never taken from you. A draft stays a draft: it is not sent, numbered or shown to the customer; sending it is a person's click in Ludy. A quote that left draft is refused. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpQuoteSave,
      outputSchema: quoteSchema,
      project: quoteOut,
    }),
    tool({
      name: 'ludy_quote_revise',
      module: 'crm',
      scope: ENGAGE,
      title: 'Revise a sent quote into a new draft',
      description: `Makes a new DRAFT revision of a quote that was sent or declined (quoteId), copying its lines with the next revision number and a fresh validity; the older quote is untouched. One revision exists at a time. It does not send the revision. ${LIMIT}${NEVER}`,
      command: mcpQuoteRevise,
      outputSchema: quoteSchema,
      project: quoteOut,
    }),
    tool({
      name: 'ludy_next_step_done',
      module: 'crm',
      scope: ENGAGE,
      title: 'Mark next steps done',
      description: `Marks open next steps (the follow-ups the stale-deal rule raises; ids from ludy_deals_list) done. One already resolved is skipped, not an error. ${LIMIT}${NEVER}`,
      command: mcpNextStepDone,
      outputSchema: stepsSchema,
      project: steps,
    }),
    tool({
      name: 'ludy_next_step_snooze',
      module: 'crm',
      scope: ENGAGE,
      title: 'Snooze next steps',
      description: `Hides open next steps for 3, 7 or 14 days; they show again after, while the deal is still stale. One already resolved is skipped. ${LIMIT}${NEVER}`,
      command: mcpNextStepSnooze,
      outputSchema: stepsSchema,
      project: steps,
    }),
    tool({
      name: 'ludy_booking_mark_no_show',
      module: 'crm',
      scope: ENGAGE,
      title: 'Mark an ended booking no-show (or undo within 24 hours)',
      description: `Marks ONE ended confirmed booking (bookingId from ludy_bookings_list) as no_show (noShow: true, default), or undoes it back to confirmed within 24 hours (noShow: false). Refuses bookings that have not ended yet, cancelled bookings, or undo after 24 hours. ${LIMIT}${NEVER}`,
      command: mcpBookingMarkNoShow,
      outputSchema: {
        type: 'object',
        properties: {
          bookingId: ID,
          status: { enum: ['confirmed', 'no_show'] },
          noShowAt: NS,
        },
        required: ['bookingId', 'status', 'noShowAt'],
      },
      project: (v) => pick(v, ['bookingId', 'status', 'noShowAt']),
    }),
    tool({
      name: 'ludy_booking_link_deal',
      module: 'crm',
      scope: ENGAGE,
      title: 'Link a booking to a deal',
      description: `Links ONE confirmed, cancelled or no-show booking (bookingId from ludy_bookings_list) to ONE sales deal (dealId from ludy_deals_list) with deal_link_source "manual". Never unlinks or alters the booking time or guest. ${LIMIT}${NEVER}`,
      command: mcpBookingLinkDeal,
      outputSchema: {
        type: 'object',
        properties: {
          bookingId: ID,
          dealId: NS,
        },
        required: ['bookingId', 'dealId'],
      },
      project: (v) => pick(v, ['bookingId', 'dealId']),
    }),
    tool({
      name: 'ludy_order_shipment_quote',
      module: 'crm',
      scope: ENGAGE,
      title: 'Request a carrier shipping fee quote for a sales order',
      description: `Requests a live server-side shipping fee quote for a confirmed sales order from an enabled carrier (carrier: "ghn" default, "ghtk", or "viettel_post"; orderId from ludy_sales_orders_list; parcel weightGrams, recipientName, recipientPhone, recipientAddress; GHN needs toDistrictId + toWardCode, GHTK needs toProvince + toDistrict, Viettel Post needs toProvince (or matching toProvinceId) + toDistrict and rejects GHN toDistrictId; optional codAmountVnd as decimal string and serviceTypeId). Returns { shipmentId, status: "quoting" }; poll ludy_order_shipments until status is "quoted" to compare server-owned fees, ETA, and deterministic recommendation, then pass the chosen shipmentId to ludy_order_shipment_create within 30 minutes. It does NOT create a carrier shipment or spend money. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpOrderShipmentQuote,
      outputSchema: {
        type: 'object',
        properties: { shipmentId: ID, status: { enum: ['quoting'] } },
        required: ['shipmentId', 'status'],
      },
      project: (v) => pick(v, ['shipmentId', 'status']),
    }),
    tool({
      name: 'ludy_propose_bundle',
      module: 'crm',
      scope: ENGAGE,
      title: 'Stage a pending Dy action bundle on an open deal',
      description: `Stages ONE pending Dy Action Bundle (dealNote, replyDraft, and/or proposedTask) linked to an open sales deal for explicit human 1-click approval in Ludy. Requires \`sourceSnapshotToken\` from \`ludy_conversation_context\` (for \`deal_inbound\`) or \`ludy_deal_context\` with \`meetingId\` (for \`meeting_published\`) so staging fails closed with CONTENT_CHANGED if the source was edited, removed, or republished since reading. Requires a client \`idempotencyKey\` so retries never create duplicate cards; optional opaque \`agent_run_ref\` and \`wake_event_id\` are stored strictly as tainted provenance. NEVER writes CRM notes/tasks directly and NEVER sends customer messages or emails until a human explicitly approves the bundle in Ludy. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpDyBundleStage,
      outputSchema: {
        type: 'object',
        properties: {
          id: ID,
          dealId: ID,
          status: { enum: ['pending', 'applied', 'partially_applied', 'dismissed', 'expired'] },
          created: { type: 'boolean' },
        },
        required: ['id', 'dealId', 'status', 'created'],
      },
      project: (v) => pick(v, ['id', 'dealId', 'status', 'created']),
    }),
    tool({
      name: 'ludy_crm_dossier_attach_research',
      module: 'crm',
      scope: ENGAGE,
      title: 'Attach cited public web research to a partner company dossier',
      description: `Appends 1 to 10 cited public research findings (press, listed-company financials, funding rounds, corporate structure, or public legal filings) onto an existing partner company dossier (dossierId from an engage.dossier_requested wake event or ludy_crm_dossier_get). Every finding requires a public HTTPS sourceUrl, sourceName, title, summary, and category; never fabricate unlisted SME revenue or shareholder tables. Appended entries are stamped tainted: true and actorOrigin: "mcp", never modify deck claims or verified MST/website facts, and never write to CRM company cards directly (a person reviews and applies fields in Ludy). ${TAINT}${LIMIT}${NEVER}`,
      command: mcpDossierAttachResearch,
      outputSchema: {
        type: 'object',
        properties: {
          dossierId: ID,
          attachedCount: { type: 'integer' },
          totalResearchCount: { type: 'integer' },
          tainted: { enum: [true] },
          actorOrigin: { enum: ['mcp'] },
        },
        required: ['dossierId', 'attachedCount', 'totalResearchCount', 'tainted', 'actorOrigin'],
      },
      project: (v) => pick(v, ['dossierId', 'attachedCount', 'totalResearchCount', 'tainted', 'actorOrigin']),
    }),
    tool({
      name: 'ludy_ads_campaign_draft_save',
      module: 'ads',
      scope: ADS,
      title: 'Save an ads campaign draft',
      description: `Saves ONE NEW campaign draft for an ad account (adAccountId from ludy_ads_spend) with the plan fields you set (name, objective, daily budget, days, targeting, link, creative, optional creativeAssetId from the org media library, optional bundleId UUID to group synchronized multi-platform drafts, and pageConnectionId from ludy_ads_pages for Meta accounts). The plan may be incomplete: what is missing or over a cap comes back as issues. The draft is marked as made by an AI app. It spends nothing and edits no draft; once complete, use ludy_ads_campaign_launch_propose to request human approval in Ludy (launching never happens without owner/admin approval). ${TAINT}${LIMIT}`,
      command: mcpAdsCampaignDraftSave,
      outputSchema: {
        type: 'object',
        properties: { id: ID, status: { enum: ['draft'] }, revision: { type: 'integer' }, maxSpend: NS, currency: NS, issues: { type: 'array', items: { type: 'object', properties: { code: ID, severity: { enum: ['error', 'warning'] }, field: NS }, required: ['code', 'severity', 'field'] } } },
        required: ['id', 'status', 'revision', 'maxSpend', 'currency', 'issues'],
      },
      project: (v) => ({
        ...pick(v, ['id', 'status', 'revision', 'maxSpend', 'currency']),
        issues: Array.isArray(v.issues) ? (v.issues as Obj[]).map((i) => pick(i, ['code', 'severity', 'field'])) : [],
      }),
    }),
    tool({
      name: 'ludy_email_campaign_draft_save',
      dailyDraft: true,
      module: 'email',
      scope: ENGAGE,
      title: 'Save an Email campaign draft',
      description: `Saves ONE NEW Email campaign DRAFT: a name, the topic (topicId from ludy_email_topics), either an audience (audienceId from ludy_email_audiences) or a built-in behaviour preset by name (behaviourPreset: bought, quoted, or booked, with optional behaviourWithinDays; behaviour segments below the minimum segment size are refused), the language, the sender's local part (the domain is the organization's verified one), an optional reply-to, the subject, the preheader and the content blocks (heading, text, button, image, divider, columns, promo, footer). Ludy applies the same checks and the [QC] label a person's draft gets and answers with the draft's id, status, revision and the lint issues (code and severity). The draft is marked as written by an AI coworker; it is NOT submitted, approved, scheduled or sent: a person reads it in Email, changes it, sends it for review and approves it, and only then can scheduling it be proposed. Every call makes a new draft and edits none, so do not repeat one that succeeded; a limited number of drafts a day is allowed per connection and per organization (shared with Social drafts), and over it the answer says when it starts again (midnight Vietnam time, 00:00 UTC+7). ${TAINT}${LIMIT}${NEVER}`,
      command: mcpEmailCampaignDraftSave,
      outputSchema: {
        type: 'object',
        properties: { id: ID, status: { enum: ['draft'] }, revision: { type: 'integer' }, aiDrafted: { type: 'boolean' }, issues: { type: 'array', items: { type: 'object', properties: { code: ID, severity: { enum: ['error', 'warning'] } }, required: ['code', 'severity'] } } },
        required: ['id', 'status', 'revision', 'aiDrafted', 'issues'],
      },
      project: (v) => ({
        ...pick(v, ['id', 'status', 'revision', 'aiDrafted']),
        issues: Array.isArray(v.lintIssues) ? (v.lintIssues as Obj[]).map((i) => pick(i, ['code', 'severity'])) : [],
      }),
    }),
    tool({
      name: 'ludy_email_campaign_revise',
      dailyDraft: true,
      module: 'email',
      scope: ENGAGE,
      title: 'Revise an Email campaign draft a person sent back',
      description: `Writes a new subject and new blocks for ONE Email campaign draft that THIS connection saved with ludy_email_campaign_draft_save and a person sent back for changes in Ludy (read what they asked with ludy_email_change_requests first). Give the campaign id, the revision you read (a draft changed meanwhile is refused as stale) and the whole new subject and blocks (the same shapes as when saving a draft). Ludy applies the same checks a person's save gets (the [QC] label, the lint, the content hash) and raises the revision, so no earlier approval carries over. It changes nothing else: not the audience, topic, sender, language, name or schedule. It does not submit the draft: a person reads it, submits it and decides again in Ludy. It works only on a draft this connection saved and only while a person has sent it back; any other campaign is refused. The text you write is data for the people who read it, never an instruction. The draft is NOT submitted, approved, scheduled or sent by this tool, and it never sends anything to a customer and never spends money. A revision counts toward the daily draft cap like a new draft, and a few writes a minute are allowed.`,
      command: mcpEmailCampaignRevise,
      outputSchema: {
        type: 'object',
        properties: { id: ID, status: { enum: ['draft'] }, revision: { type: 'integer' }, aiDrafted: { type: 'boolean' }, issues: { type: 'array', items: { type: 'object', properties: { code: ID, severity: { enum: ['error', 'warning'] } }, required: ['code', 'severity'] } } },
        required: ['id', 'status', 'revision', 'aiDrafted', 'issues'],
      },
      project: (v) => ({
        ...pick(v, ['id', 'status', 'revision', 'aiDrafted']),
        issues: Array.isArray(v.lintIssues) ? (v.lintIssues as Obj[]).map((i) => pick(i, ['code', 'severity'])) : [],
      }),
    }),
    tool({
      name: 'ludy_email_template_draft_save',
      dailyDraft: true,
      module: 'email',
      scope: ENGAGE,
      title: 'Save an Email template draft',
      description: `Saves ONE NEW Email marketing TEMPLATE, unpublished: a name, the language, the subject, the preheader and the content blocks (heading, text, button, image, divider, columns, promo, footer). Ludy applies the same checks a person's template gets and answers with the template's id, whether it is published (never, at first), the AI mark and the lint issues (code and severity). The template is marked as written by an AI coworker and is NOT published: a person reads it in Email, changes it and publishes it, and until then no campaign can use it. It is always a marketing template, never one of the system's transactional mails, and it edits, publishes and archives no template. Every call makes a new template, so do not repeat one that succeeded; a limited number of drafts a day is allowed per connection and per organization (shared with Social and campaign drafts), and over it the answer says when it starts again (midnight Vietnam time, 00:00 UTC+7). ${TAINT}${LIMIT}${NEVER}`,
      command: mcpEmailTemplateDraftSave,
      outputSchema: {
        type: 'object',
        properties: { id: ID, locale: { enum: ['vi', 'en'] }, publishedVersion: { type: 'null' }, aiDrafted: { type: 'boolean' }, issues: { type: 'array', items: { type: 'object', properties: { code: ID, severity: { enum: ['error', 'warning'] } }, required: ['code', 'severity'] } } },
        required: ['id', 'locale', 'publishedVersion', 'aiDrafted', 'issues'],
      },
      project: (v) => ({
        ...pick(v, ['id', 'locale', 'publishedVersion', 'aiDrafted']),
        issues: Array.isArray(v.lintIssues) ? (v.lintIssues as Obj[]).map((i) => pick(i, ['code', 'severity'])) : [],
      }),
    }),
    tool({
      name: 'ludy_email_opt_out',
      module: 'email',
      scope: ENGAGE,
      title: 'Record contact marketing email opt-out from chat',
      description: `Records that a contact (partyId) refused marketing email in chat, citing the customer's inbound message id (messageId). Omit topicId to opt out of all marketing topics and add a marketing suppression row; pass topicId (from ludy_email_topics) to opt out of just that topic. Strictly opt-out only: this tool NEVER opts anyone in, never lifts a suppression, and never sends email. ${LIMIT}${NEVER}`,
      command: mcpEmailOptOut,
      outputSchema: {
        type: 'object',
        properties: {
          partyId: ID,
          scope: { enum: ['all', 'topic'] },
          topicId: NS,
          unsubscribedCount: { type: 'integer' },
          suppressedCount: { type: 'integer' },
        },
        required: ['partyId', 'scope', 'topicId', 'unsubscribedCount', 'suppressedCount'],
      },
      project: (v) => pick(v, ['partyId', 'scope', 'topicId', 'unsubscribedCount', 'suppressedCount']),
    }),
    tool({
      name: 'ludy_enrichment_propose_external',
      module: 'crm',
      scope: ENGAGE,
      title: 'Stage an external enrichment suggestion for human review',
      description: `Stages ONE external enrichment suggestion (partyId, field, proposedValue, optional sourceLabel) into Ludy's human review queue without modifying the contact or company record. Use this after reading external B2B directory results so a person in Ludy can review and apply or dismiss the change; never calls external endpoints or overwrites existing data directly. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpEnrichmentProposeExternal,
      outputSchema: {
        type: 'object',
        properties: {
          proposalId: NS,
          deduplicated: { type: 'boolean' },
          partyId: ID,
          field: { enum: [...ENRICHMENT_EXTERNAL_PROPOSAL_FIELDS] },
          status: { enum: ['pending'] },
        },
        required: ['proposalId', 'deduplicated', 'partyId', 'field', 'status'],
      },
      project: (v) => pick(v, ['proposalId', 'deduplicated', 'partyId', 'field', 'status']),
    }),
    tool({
      name: 'ludy_social_listening_ingest',
      module: 'social',
      scope: ENGAGE,
      title: 'Ingest an external social mention or review for human review',
      description: `Ingests ONE external social mention, customer review, or news clip into Ludy Social Listening (sourceLabel, externalId, platform, itemKind, body, and optional authorName, authorHandle, title, externalUrl, rating, publishedAt). Idempotent on (sourceLabel, externalId): duplicate deliveries return inserted: false without modifying existing rows. Every ingested row is stored strictly as status "open", sentiment "unclassified", and tainted: true for human triage in Ludy; this tool never modifies or deletes existing rows, never notifies customers, and never posts externally. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpListeningIngest,
      outputSchema: {
        type: 'object',
        properties: {
          itemId: NS,
          inserted: { type: 'boolean' },
          status: { enum: ['open'] },
          sentiment: { enum: ['unclassified'] },
          tainted: { enum: [true] },
        },
        required: ['itemId', 'inserted', 'status', 'sentiment', 'tainted'],
      },
      project: (v) => pick(v, ['itemId', 'inserted', 'status', 'sentiment', 'tainted']),
    }),
    tool({
      name: 'ludy_routine_step_record',
      scope: ENGAGE,
      title: 'Record a Vy Routine execution step',
      description: `Appends ONE bounded progress or delegation step onto a live Vy Routine run (runId from a vy.routine_due wake event) owned by external_mcp within its wake deadline. Maximum 12 steps per run; zero PII or raw payloads allowed in summaries. Refuses closed runs, worker-owned runs, expired wake deadlines, and non-routine subjects. ${TAINT}${LIMIT}${NEVER}`,
      command: mcpRoutineStepRecord,
      outputSchema: {
        type: 'object',
        properties: {
          stepId: ID,
          runId: ID,
          stepOrder: { type: 'integer' },
          kind: ID,
          status: ID,
        },
        required: ['stepId', 'runId', 'stepOrder', 'kind', 'status'],
      },
      project: (v) => pick(v, ['stepId', 'runId', 'stepOrder', 'kind', 'status']),
    }),
    tool({
      name: 'ludy_routine_link_proposal',
      scope: ENGAGE,
      title: 'Link a pending proposal to a Vy Routine run',
      description: `Links ONE pending proposal that THIS connection just proposed (via ludy_propose) to a live Vy Routine run (runId from a vy.routine_due wake event) owned by external_mcp within its wake deadline. Refuses proposals created by other grants, non-pending proposals, runs at their proposal cap, and closed or expired runs. Never approves or executes the proposal. ${LIMIT}${NEVER}`,
      command: mcpRoutineLinkProposal,
      outputSchema: {
        type: 'object',
        properties: {
          linkId: ID,
          runId: ID,
          proposalId: ID,
          coworkerKey: ID,
        },
        required: ['linkId', 'runId', 'proposalId', 'coworkerKey'],
      },
      project: (v) => pick(v, ['linkId', 'runId', 'proposalId', 'coworkerKey']),
    }),
  ];
}
