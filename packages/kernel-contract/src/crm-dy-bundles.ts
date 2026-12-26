// SPDX-License-Identifier: AGPL-3.0-only
// Event-driven Dy pre-staged action bundles on published deal-linked meetings and inbound deal emails (#9313).
// One structured bundle (deal note + next step, follow-up reply draft, proposed task) is staged as 'pending' (tainted)
// behind a zero-cost deterministic gate and waits for explicit human approval (`crm.dy_bundle.approve`). Dy NEVER
// auto-writes CRM records or auto-sends customer messages/emails.
import { z } from 'zod';
import { zRepStyleHints, zRepStyleLengthPref, zRepStyleSalutation, REP_STYLE_SIGN_OFF_MAX } from './crm-rep-style.ts';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const DY_BUNDLE_STATUSES = ['pending', 'applied', 'partially_applied', 'dismissed', 'expired'] as const;
export type DyBundleStatus = (typeof DY_BUNDLE_STATUSES)[number];

export const DY_BUNDLE_SOURCE_KINDS = ['meeting_published', 'deal_inbound'] as const;
export type DyBundleSourceKind = (typeof DY_BUNDLE_SOURCE_KINDS)[number];

export const DY_BUNDLE_ORIGINS = ['builtin', 'mcp'] as const;
export type DyBundleOrigin = (typeof DY_BUNDLE_ORIGINS)[number];

export const DY_BUNDLE_COWORKERS = ['sales'] as const;
export type DyBundleCoworker = (typeof DY_BUNDLE_COWORKERS)[number];

export const DY_BUNDLE_ITEM_KINDS = ['deal_note', 'reply_draft', 'proposed_task'] as const;
export type DyBundleItemKind = (typeof DY_BUNDLE_ITEM_KINDS)[number];

export const DY_BUNDLE_TTL_DAYS = 14;
export const DY_BUNDLE_DEBOUNCE_MINUTES = 10;
export const DY_BUNDLE_LIST_MAX = 50;
// Sentinel UUID written to ludy_crm.dy_action_bundle.source_id during Pass 1 PDPL erasure (#9691).
export const DY_BUNDLE_ERASED_SOURCE_ID = '00000000-0000-0000-0000-000000000000';

export const CONVERSATION_INBOUND_RECORDED_EVENT = 'kernel.conversation.inbound_recorded';
export const DY_BUNDLE_GENERATE_REQUESTED_EVENT = 'crm.dy_bundle.generate_requested';

const zIsoDate = z.iso.date();
const zIsoCurrency = z.string().regex(/^[A-Z]{3}$/);

// Emitted by kernel.conversation.ingest / email_ingest on newly stored inbound email or direct messages.
// Strict IDs and deterministic flags only: zero message text, subject, or customer PII in the outbox payload.
export const zConversationInboundRecordedEvent = z.strictObject({
  conversationId: zId,
  messageId: zId,
  kind: z.enum(['email', 'direct', 'comment_thread', 'lead']),
  provider: z.string().min(1).max(60),
  partyId: zId.nullable(),
  occurredAt: z.iso.datetime({ offset: true }),
  isAutoReply: z.boolean(),
  fromBot: z.boolean(),
  senderVerified: z.boolean(),
  isHistorySync: z.boolean(),
});
export type ConversationInboundRecordedEvent = z.infer<typeof zConversationInboundRecordedEvent>;

// System-only source input and output for modules/meetings -> crm Dy Bundle query.
export const zDyBundleMeetingSourceInput = z.union([z.strictObject({ eventId: zId }), z.strictObject({ meetingId: zId })]);
export type DyBundleMeetingSourceInput = z.infer<typeof zDyBundleMeetingSourceInput>;

export interface DyBundleMeetingSource {
  meetingId: string;
  title: string;
  heldOn: string;
  publishedAt: string;
  dealIds: string[];
  summary: string;
  decisions: string[];
  actionItems: string[];
  minutesVersion: string;
  sourceVersion: string;
}

// Caller-RLS verification for published meetings referenced by Dy Action Bundles.
export const zDyBundleMeetingVisibleForUserInput = z.strictObject({
  checks: z
    .array(
      z.strictObject({
        meetingId: zId,
        dealId: zId,
        requireDealLink: z.boolean().optional(),
      }),
    )
    .max(100),
  lockShare: z.boolean().optional(),
});
export type DyBundleMeetingVisibleForUserInput = z.infer<typeof zDyBundleMeetingVisibleForUserInput>;

// Emitted by crm.dy_bundle.queue_generate (R2 external) when the built-in AI generator is needed.
export const zDyBundleGenerateRequestedEvent = z.strictObject({
  bundleKey: z.string().min(1).max(200),
  sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS),
  sourceId: zId,
  dealId: zId,
  partyId: zId,
  conversationId: zId.nullable(),
  sourceOccurredAt: z.iso.datetime({ offset: true }),
  minutesVersion: z.string().min(1).max(128).optional(),
});
export type DyBundleGenerateRequestedEvent = z.infer<typeof zDyBundleGenerateRequestedEvent>;

export const zDyBundleFacts = z.strictObject({
  sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS),
  deal: z.strictObject({
    title: z.string(),
    stage: z.string(),
    amount: z.string().nullable(),
    currency: zIsoCurrency.optional(),
    expectedClose: z.string().nullable(),
    contactName: z.string(),
  }),
  conversationId: zId.nullable(),
  meeting: z
    .strictObject({
      title: z.string(),
      heldOn: z.iso.date(),
      summary: z.string(),
      decisions: z.array(z.string()),
      actionItems: z.array(z.string()),
    })
    .nullable()
    .optional(),
  inbound: z
    .strictObject({
      channel: z.string(),
      subject: z.string().nullable(),
      messages: z.array(z.string()),
    })
    .nullable()
    .optional(),
  quote: z
    .strictObject({
      label: z.string(),
      total: z.string(),
      currency: zIsoCurrency.optional(),
      validUntil: z.string(),
    })
    .nullable()
    .optional(),
  repStyle: z
    .strictObject({
      salutation: zRepStyleSalutation,
      lengthPref: zRepStyleLengthPref,
      defaultSignOff: z.string().max(REP_STYLE_SIGN_OFF_MAX).nullable(),
      styleHints: zRepStyleHints,
    })
    .nullable()
    .optional(),
});
export type DyBundleFacts = z.infer<typeof zDyBundleFacts>;

const zPlainString = (max: number) => z.string().trim().min(1).max(max).refine(noNul, 'NUL character');

export const zDyDealNoteItem = z.strictObject({
  summary: zPlainString(1000),
  nextStep: zPlainString(300).nullable(),
  dueOn: zIsoDate.nullable(),
});
export type DyDealNoteItem = z.infer<typeof zDyDealNoteItem>;

export const zDyReplyDraftItem = z.strictObject({
  subject: zPlainString(300).nullable(),
  body: zPlainString(4000),
  conversationId: zId.nullable(),
});
export type DyReplyDraftItem = z.infer<typeof zDyReplyDraftItem>;

export const zDyProposedTaskItem = z.strictObject({
  title: zPlainString(300),
  description: zPlainString(1000).nullable(),
  dueOn: zIsoDate.nullable(),
});
export type DyProposedTaskItem = z.infer<typeof zDyProposedTaskItem>;

export const zDyBundleItems = z
  .strictObject({
    dealNote: zDyDealNoteItem.nullable(),
    replyDraft: zDyReplyDraftItem.nullable(),
    proposedTask: zDyProposedTaskItem.nullable(),
  })
  .refine((v) => v.dealNote !== null || v.replyDraft !== null || v.proposedTask !== null, {
    message: 'Bundle must include at least one non-null action item',
  });
export type DyBundleItems = z.infer<typeof zDyBundleItems>;

// Vendor-neutral MCP staging tool (`ludy_propose_bundle`, scope ludy.engage.write).
export const zMcpProposeBundleInput = z
  .strictObject({
    dealId: zId.describe('Open sales deal id (from ludy_deal or ludy_deals_list).'),
    conversationId: zId.nullable().optional().describe('Optional linked customer conversation id.'),
    sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS).describe('Trigger event kind: meeting_published or deal_inbound.'),
    sourceId: zId.describe('Trigger source id (meetingId or conversation/message id).'),
    sourceSnapshotToken: zPlainString(200).describe(
      'Opaque snapshot token returned by ludy_conversation_context (for deal_inbound) or ludy_deal_context (for meeting_published); rejects with CONTENT_CHANGED if the source changed since reading.',
    ),
    sourceOccurredAt: z.iso.datetime({ offset: true }).optional().describe('ISO timestamp when the trigger event occurred (defaults to server clock).'),
    idempotencyKey: zPlainString(160).describe('Stable client idempotency key per (org, bundle) so retries never stage duplicates.'),
    agent_run_ref: zPlainString(160).optional().describe('Optional opaque external run id for traceability (stored as tainted data).'),
    wake_event_id: zPlainString(160).optional().describe('Optional opaque wake event id that triggered this run (stored as tainted data).'),
    dealNote: zDyDealNoteItem.nullable().optional().describe('Optional proposed deal summary/note and next step.'),
    replyDraft: zDyReplyDraftItem.nullable().optional().describe('Optional proposed follow-up reply draft (never auto-sent).'),
    proposedTask: zDyProposedTaskItem.nullable().optional().describe('Optional proposed human task.'),
  })
  .refine((v) => (v.dealNote ?? null) !== null || (v.replyDraft ?? null) !== null || (v.proposedTask ?? null) !== null, {
    message: 'Provide at least one bundle item (dealNote, replyDraft, or proposedTask)',
  });
export type McpProposeBundleInput = z.infer<typeof zMcpProposeBundleInput>;

export const zMcpDealContextInput = z.strictObject({
  dealId: zId.describe('Sales deal id (from ludy_deals_list or wake event).'),
  meetingId: zId.optional().describe('Optional org-visible published meeting id to populate `publishedMeetings` with its `sourceSnapshotToken` (returns `[]` when omitted).'),
});
export type McpDealContextInput = z.infer<typeof zMcpDealContextInput>;

export const zMcpConversationContextInput = z.strictObject({
  conversationId: zId.describe('Conversation id (from ludy_conversations_list or wake event).'),
  messagesLimit: z.number().int().min(1).max(20).default(10).describe('Latest messages to include (1 to 20, default 10).'),
});
export type McpConversationContextInput = z.infer<typeof zMcpConversationContextInput>;

export const zDyBundleView = z.strictObject({
  id: zId,
  dealId: zId,
  dealTitle: z.string(),
  partyId: zId,
  partyName: z.string(),
  conversationId: zId.nullable(),
  sourceKind: z.enum(DY_BUNDLE_SOURCE_KINDS),
  sourceId: zId,
  sourceOccurredAt: z.iso.datetime(),
  origin: z.enum(DY_BUNDLE_ORIGINS),
  coworker: z.enum(DY_BUNDLE_COWORKERS),
  tainted: z.boolean(),
  status: z.enum(DY_BUNDLE_STATUSES),
  appliedItems: z.array(z.enum(DY_BUNDLE_ITEM_KINDS)),
  editedBeforeApprove: z.boolean(),
  items: zDyBundleItems,
  decidedBy: zId.nullable(),
  decidedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type DyBundleView = z.infer<typeof zDyBundleView>;

export const zDyBundleListInput = z.strictObject({
  dealId: zId.optional(),
  conversationId: zId.optional(),
  partyId: zId.optional(),
  status: z.enum(DY_BUNDLE_STATUSES).optional(),
  limit: z.number().int().min(1).max(DY_BUNDLE_LIST_MAX).default(20),
});
export type DyBundleListInput = z.infer<typeof zDyBundleListInput>;

export const zDyBundleListOutput = z.strictObject({
  bundles: z.array(zDyBundleView),
});
export type DyBundleListOutput = z.infer<typeof zDyBundleListOutput>;

export const zDyBundleEdits = z.strictObject({
  dealNote: zDyDealNoteItem.optional(),
  replyDraft: zDyReplyDraftItem.optional(),
  proposedTask: zDyProposedTaskItem.optional(),
});
export type DyBundleEdits = z.infer<typeof zDyBundleEdits>;

export const zDyBundleApproveInput = z.strictObject({
  bundleId: zId,
  // Omit to apply every non-null item in the bundle; specify subset for selective approval.
  applyItems: z.array(z.enum(DY_BUNDLE_ITEM_KINDS)).min(1).max(3).optional(),
  edits: zDyBundleEdits.optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type DyBundleApproveInput = z.infer<typeof zDyBundleApproveInput>;

export const zDyBundleApproveOutput = z.strictObject({
  bundle: zDyBundleView,
  dealNoteTaskId: zId.nullable(),
  proposedTaskId: zId.nullable(),
  remindersClosed: z.number().int().nonnegative(),
  // Returned strictly for handing into the human composer; NEVER auto-sent.
  replyDraft: zDyReplyDraftItem.nullable(),
});
export type DyBundleApproveOutput = z.infer<typeof zDyBundleApproveOutput>;

export const zDyBundleDismissInput = z.strictObject({
  bundleId: zId,
});
export type DyBundleDismissInput = z.infer<typeof zDyBundleDismissInput>;

export const zDyBundleDismissOutput = z.strictObject({
  bundle: zDyBundleView,
});
export type DyBundleDismissOutput = z.infer<typeof zDyBundleDismissOutput>;

/** Canonical advisory xact lock key serializing Dy deal_inbound staging against inbound message removal/purge scrubbing (#9313). */
export function dyBundleConversationAdvisoryKey(orgId: string, conversationId: string): string {
  return `crm.dy_bundle_conv:${orgId.toLowerCase()}:${conversationId.toLowerCase()}`;
}

/** Org-scoped advisory xact lock barrier serializing kernel.personal_data.erase (EXCLUSIVE) against multi-row party FOR SHARE readers (#9313). */
export function dyBundlePartyEraseAdvisoryKey(orgId: string): string {
  return `crm.dy_bundle_party_erase:${orgId.toLowerCase()}`;
}

const utf8Hex = (value: string): string => {
  const bytes = new TextEncoder().encode(value);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
};

/** Canonical UTF-8 hex payload serialized identically in PostgreSQL and TypeScript prior to SHA-256 minutesVersion digesting across meetings & kernel (#9313). */
export function serializeMeetingMinutesVersionPayload(params: {
  meetingId: string;
  meetingTitle: string;
  meetingUpdatedAt: string;
  resultId: string;
  resultUpdatedAt: string;
  publishedActionItems: ReadonlyArray<{ id: string; title: string }>;
}): string {
  const items = [...params.publishedActionItems]
    .map((a) => ({ id: a.id.toLowerCase(), title: a.title }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((a) => `${a.id}:${utf8Hex(a.title)}`)
    .join(',');
  return [
    'v2',
    params.meetingId.toLowerCase(),
    utf8Hex(params.meetingTitle),
    params.meetingUpdatedAt,
    params.resultId.toLowerCase(),
    params.resultUpdatedAt,
    items,
  ].join('|');
}

/** Canonical zero-PII scrubbed jsonb sentinel payload for Dy Action Bundle tombstones (#9313). */
export const DY_BUNDLE_SENTINEL_ITEMS_JSON =
  '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}';

/** True iff `raw` matches the scrubbed zero-PII `[đã xóa]` sentinel tombstone structure (#9313). */
export function isScrubbedDyBundleItems(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (!Object.keys(obj).every((k) => k === 'dealNote' || k === 'replyDraft' || k === 'proposedTask')) return false;
  if (obj.replyDraft !== null || obj.proposedTask !== null) return false;
  const note = obj.dealNote;
  if (!note || typeof note !== 'object' || Array.isArray(note)) return false;
  const noteObj = note as Record<string, unknown>;
  return (
    Object.keys(noteObj).every((k) => k === 'summary' || k === 'nextStep' || k === 'dueOn') &&
    noteObj.summary === '[đã xóa]' &&
    (noteObj.nextStep === null || noteObj.nextStep === undefined) &&
    (noteObj.dueOn === null || noteObj.dueOn === undefined)
  );
}
