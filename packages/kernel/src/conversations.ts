// SPDX-License-Identifier: AGPL-3.0-only
// The conversation core (issue #2303, plan docs/plan/conversations.md, ADR-0041): comments under the org's posts and private
// messages on a connected channel, in one store, with the commands that take them in and answer them.
//
// Who may do what (the database holds the same rules, ludy_kernel.conversation_access):
// - the worker, as the system, takes platform events in (kernel.conversation.ingest) and settles the calls a reply or a hide
//   makes (reply_begin, reply_record, hide_begin, hide_record); the org of an event comes from the stored connection;
// - owners, admins and members read and answer a comment thread of a channel they may use; a viewer only reads; a private
//   message or email is read only by owners, admins and holders of kernel.conversation.direct.read, and written/answered only
//   with kernel.conversation.direct.write as well, and the channel limit (ludy_kernel.channel_access) applies to every member;
//   an agent reads and writes none.
//
// A reply is a message (queued) and, before the platform is called, an external_call row written by reply_begin in its own
// transaction and committed first, so a worker that dies mid-call leaves a row that says the call may have gone through. No
// platform send call has an idempotency key, so a send is never repeated by a job: an unknown outcome waits for a person
// (reply_settle). A newer message than the one the sender saw refuses the reply (CONVERSATION_MOVED), which is what keeps two
// people from answering one customer. Hide and unhide are idempotent calls, so a job may repeat them.
//
// Nothing the customer wrote reaches an audit row, an event or a log: those carry ids, counts and lengths (ADR-0037).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { assertAutomationActor } from './automation-flow-actor.ts';
import {
  BIO_INQUIRY_PROVIDER,
  WEB_INQUIRY_PROVIDER,
  LANDING_PAGE_PROVIDER,
  WEB_CHAT_PROVIDER,
  CONVERSATION_CALL_STALE_MS,
  CONVERSATION_DRAFT_MAX,
  CONVERSATION_PROVIDER_RULES,
  CONVERSATION_FACEBOOK_DIRECT_MAX,
  CONVERSATION_INSTAGRAM_DIRECT_MAX,
  CONVERSATION_PREVIEW_CHARS,
  CONVERSATION_REPLY_ELAPSED_MS_MAX,
  CONVERSATION_WHATSAPP_CLOCK_SKEW_MS,
  hasAnyPublicUtm,
  sanitizePublicUtmPayload,
  classifyDraftEditBand,
  clampReplyTiming,
  type ConversationDraftEditBand,
  type ConversationReplyAssistMode,
  EMAIL_PROVIDER,
  EMAIL_REFS_MAX,
  GOOGLE_BUSINESS_POLL_DELAYS_MINUTES,
  GOOGLE_BUSINESS_POLL_OVERLAP_MS,
  GOOGLE_BUSINESS_POLL_RETRY_MINUTES,
  GOOGLE_BUSINESS_REVIEW_SCOPE,
  GOOGLE_REVIEW_LINK_SQL_PATTERN,
  TIKTOK_SHOP_CS_READ_SCOPE,
  TIKTOK_SHOP_CS_WRITE_SCOPE,
  TIKTOK_SHOP_RETENTION_DAYS,
  LEAD_CONTACT_DEFAULT_NAME,
  REVIEW_ASK_ACTIVITY_KIND,
  REVIEW_ASK_COOLDOWN_DAYS,
  containsGoogleReviewLink,
  hasAutoReplyHeaders,
  hasGoogleReviewLinkMarker,
  extractLeadContact,
  formatLeadBody,
  googleBusinessPollDelayMinutes,
  conversationRules,
  conversationOutboundMediaRules,
  type ConversationOutboundMediaKind,
  type ConversationOutboundType,
  CONVERSATION_IMAGE_TYPES,
  CONVERSATION_OUTBOUND_FILE_TYPES,
  CONVERSATION_OUTBOUND_MEDIA_KINDS,
  CONVERSATION_OUTBOUND_TYPES,
  CONVERSATION_VIDEO_TYPES,
  CONVERSATION_VIDEO_MAX_BYTES,
  isConversationOutboundType,
  zConversationAssign,
  zConversationAvatars,
  type ConversationAvatarsResult,
  zConversationBulkAssign,
  zConversationBulkResolve,
  zConversationAutoAttachmentAiSet,
  zConversationAutoDraftSet,
  zConversationAwayReplyApprove,
  zConversationAwayReplyEnqueue,
  zConversationAwayReplySet,
  type ConversationAwayReply,
  type ConversationAwayReplyEnqueue,
  type ConversationLeadIngested,
  zConversationLeadExists,
  zConversationLeadIngest,
  zConversationLandingPageLeadIngest,
  zConversationAttachmentAiBegin,
  zConversationAttachmentAiEnqueue,
  zConversationAttachmentAiRecord,
  zConversationAttachmentAiRequest,
  zConversationAttachmentGet,
  zConversationAttachmentRecord,
  zConversationAttachmentRequest,
  zConversationAttachmentSource,
  zConversationCounted,
  zConversationCounts,
  zConversationInboxFacets,
  zConversationInboxFacetsInput,
  type ConversationInboxFacets,
  zConversationPostCounted,
  zConversationPostCounts,
  zConversationDraftDiscard,
  zConversationDraftEnqueue,
  zConversationDraftRecord,
  zConversationDraftRequest,
  zConversationDraftSource,
  zConversationEraseConnection,
  zConversationEraseChannel,
  zConversationEraseContact,
  zConversationGet,
  zConversationHistoryBegin,
  zConversationHistoryRecord,
  zConversationHide,
  zConversationId,
  zConversationBioInquiryIngest,
  zConversationWebInquiryIngest,
  zConversationWebChatIngest,
  zConversationEmailIngest,
  zConversationIngest,
  zConversationLinkContact,
  zConversationList,
  zConversationMarkRead,
  zConversationNoteAdd,
  CONVERSATION_NOTE_MENTIONS_MAX,
  zConversationFollowUp,
  CONVERSATION_TASKS_MAX,
  CONVERSATION_TASK_TITLE_CHANNEL_CHARS,
  CONVERSATION_TASK_TITLE_MESSAGE_CHARS,
  CONVERSATION_TASK_TITLE_MESSAGES_MAX,
  CONVERSATION_TASK_TITLE_SUBJECT_CHARS,
  zConversationTaskTitleAuditInput,
  zConversationTaskTitleSourceOutput,
  type ConversationFollowedUp,
  type ConversationTaskList,
  type ConversationTaskTitleSourceOutput,
  zConversationPrivateReply,
  zConversationProfileApply,
  zConversationProfileBegin,
  zConversationPurgeExpired,
  zConversationReply,
  zConversationRetentionSet,
  zConversationSandboxComment,
  zConversationSyncRequest,
  zConversationSettle,
  zYoutubeCommentsSet,
  YOUTUBE_COMMENT_SCOPE,
  YOUTUBE_MODERATE_UNITS,
  YOUTUBE_ORG_DAILY_BUDGET_MAX,
  YOUTUBE_ORG_DAILY_BUDGET_UNITS,
  YOUTUBE_POLL_BUDGET_UNITS,
  YOUTUBE_POLL_MAX_UNITS,
  YOUTUBE_POLL_RETRY_MINUTES,
  YOUTUBE_POLL_DELAYS_MINUTES,
  YOUTUBE_REPLY_UNITS,
  youtubeOrgBudgetAllowed,
  youtubeOrgQuotaNow,
  youtubePollAllowed,
  youtubePollDelayMinutes,
  youtubeQuotaNow,
  type YoutubeOrgQuotaState,
  type YoutubeCommentsStatus,
  zSavedReplyId,
  zSavedReplyInput,
  zSavedReplyList,
  zSavedReplyUpdate,
  SAVED_REPLIES_MAX,
  CONVERSATION_DRAFT_MESSAGES,
  CONVERSATION_OTHERS_MAX,
  CONVERSATION_OTHER_PREVIEW_CHARS,
  clipConversationPostExcerpt,
  resolveConversationPostPermalink,
  safeConversationPostPermalink,
  type ConversationPostContext,
  CONVERSATION_COMPOSING_EVERY_SECONDS,
  CONVERSATION_COMPOSING_SECONDS,
  zConversationComposing,
  zAvailabilitySet,
  zConversationSetIntent,
  zConversationIntentSuggest,
  zConversationContactMatches,
  CONVERSATION_CONTACT_MATCHES_MAX,
  CONVERSATION_INTENT_CHARS,
  CONVERSATION_INTENT_MESSAGES,
  phoneKey,
  phoneKeysIn,
  conversationCanResendUnknown,
  type Availability,
  type ConversationIntent,
  CONVERSATION_ATTACHMENTS_MAX,
  CONVERSATION_PERSONAL_DATA_LINKED_NAMES_MAX,
  CONVERSATION_PERSONAL_DATA_MATCH_MAX,
  CONVERSATION_RETENTION_DEFAULT_MONTHS,
  personalDataProbe,
  zPersonalDataQuery,
  type ConversationPersonalDataItem,
  type ConversationPersonalDataResult,
  type ConversationAttachmentAiState,
  type ConversationAttachmentKind,
  type ConversationAttachmentType,
  type ConversationAttachmentView,
  type ConversationEventAttachment,
  type ConversationAutoAttachmentAi,
  type ConversationAutoDraft,
  type ConversationBulkResult,
  type ConversationBulkSkipReason,
  type ConversationCounted,
  type ConversationChannelCounts,
  type ConversationChannelErased,
  type ConversationPostCounted,
  type ConversationErased,
  type ConversationPrivateReplied,
  type ConversationPurged,
  type ConversationRetention,
  type ConversationSavedReplyContext,
  type ConversationCommentAutoCandidate,
  type ConversationDetail,
  type ConversationEvent,
  type ConversationFaqReplyEnqueue,
  type ConversationKind,
  type ConversationStatus,
  type ConversationIngested,
  type ConversationListed,
  CONVERSATION_SEARCH_DAYS,
  CONVERSATION_SEARCH_OLDER_THREADS,
  CONVERSATION_SEARCH_PER_THREAD,
  CONVERSATION_SEARCH_THREADS,
  type ConversationSummary,
  type SavedReplyListed,
  type SavedReplyView,
  contactNameOf,
  fillNamePlaceholder,
  hasNamePlaceholder,
} from '@ludy/kernel-contract';
import { z } from 'zod';
import { zId, zTodayItems, type TodayItem } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, conversationKey, defineCommand, defineQuery, newConversationBlobId, type CommandContext, type CommandDef, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, acquireChannelLocksForStoredRow, advisoryLockKey } from './advisory-lock.ts';
import { releaseOrgStorageReservationById } from './billing-quotas.ts';
import { parseBusinessAccounts } from './channels.ts';
import { conversationDraftOutcomes } from './conversation-draft-outcomes.ts';
import {
  autoAssignInboundConversation,
  conversationRoutingCommands,
  conversationRoutingQueries,
  lockOrgRoutingIfEnabled,
} from './conversation-routing.ts';
import { conversationFaqCommands, conversationFaqQueries } from './conversation-faq.ts';
import {
  buildConversationCommentCommands,
  commentOptOutHashInput,
  conversationCommentCommands,
  conversationCommentQueries,
  isCommentContactOptedOut,
} from './conversation-comment-automation.ts';
import { webChatCommands, webChatConnectionId, webChatQueries } from './web-chat.ts';
import { acquireDyBundleConvLocks, deleteOrphanIdentities, deleteThreads, EMAIL_REPLY_SOURCE, eraseConnectionConversations, eraseGoneProposals, lockSourceConversationParties, scrubCommentSuggestionsForConversations, scrubFaqSuggestionsForConversations, scrubRemovedInboundBundles, scrubSupersededInboundBundles } from './conversation-erase.ts';
import { evaluateAwayReplyGate, formatAwayReplySetting, type AwayReplySettingRow } from './conversations-away-reply.ts';
import { createMailMessage, mailAddressHash, unsubscribedEmailPartyIds } from './mail.ts';
import { notifyMembers, ownersAndAdmins } from './notifications.ts';
import { createPartyAs } from './parties.ts';
import {
  activeGooglePlaceIds,
  lockCanonicalPartyReviewAsk,
  recordReviewAskSentIfNeeded,
  resolveCanonicalPartyForConversation,
} from './review-ask-activity.ts';
import { zaloShareInfoSettingOf } from './zalo-share-info.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const HOUR_MS = 3_600_000;
// How far before the last read a YouTube poll starts (#3134).
const YOUTUBE_POLL_OVERLAP_MS = 30 * 60_000;
// The most messages one detail read returns (a thread longer than this shows its latest).
export const CONVERSATION_MESSAGES_MAX = 500;

export const REPLY_QUEUED = 'kernel.conversation.reply_queued';
export const HIDE_QUEUED = 'kernel.conversation.hide_queued';
export const SYNC_QUEUED = 'kernel.conversation.sync_queued';
export const ATTACHMENT_QUEUED = 'kernel.conversation.attachment_queued';
export const ATTACHMENT_AI_QUEUED = 'kernel.conversation.attachment_ai_queued';
export const DRAFT_QUEUED = 'kernel.conversation.draft_queued';
export const CONVERSATION_NOTE_MENTIONED = 'kernel.conversation.note_mentioned';

const requireUser = (ctx: Pick<CommandContext, 'actor'>): string => {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
};
const requireSystem = (ctx: Pick<CommandContext, 'actor'>): void => {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
};
const notFound = () => new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
const messageNotFound = () => new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn này');

interface ConversationRow {
  id: string;
  channel_connection_id: string;
  kind: ConversationKind;
  external_thread_id: string;
  external_post_id: string | null;
  identity_id: string | null;
  party_id: string | null;
  // Who made the link to party_id (#8188): a person, or a connected AI app (a grant). Null when party_id is null.
  party_linked_by: 'person' | 'grant' | null;
  sender_unverified: boolean;
  status: ConversationStatus;
  assignee_user_id: string | null;
  assignment_manual: boolean;
  intent: ConversationIntent | null;
  last_seq: number;
  last_inbound_at: Date | null;
  last_message_at: Date | null;
  reply_window_until: Date | null;
  resolved_at: Date | null;
  referral_ad_id: string | null;
  away_reply_last_day: Date | string | null;
  lead_form_name: string | null;
  lead_ad_name: string | null;
  lead_form_id: string | null;
  marketplace_order_no: string | null;
  campaign_id: string | null;
  campaign_mail_message_id: string | null;
}
const CONVERSATION_COLUMNS = [
  'id', 'channel_connection_id', 'kind', 'external_thread_id', 'external_post_id', 'identity_id', 'party_id', 'party_linked_by', 'sender_unverified', 'status',
  'assignee_user_id', 'assignment_manual', 'intent', 'last_seq', 'last_inbound_at', 'last_message_at', 'reply_window_until', 'resolved_at', 'referral_ad_id', 'away_reply_last_day',
  'lead_form_name', 'lead_ad_name', 'lead_form_id', 'marketplace_order_no', 'campaign_id', 'campaign_mail_message_id',
] as const;

// The thread, locked. A thread the caller may not read is not found (row-level security hides it).
async function lockConversation(ctx: CommandContext, conversationId: string): Promise<ConversationRow> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(CONVERSATION_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  return row as ConversationRow;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  channel_connection_id: string;
  kind: ConversationKind;
  seq: number;
  direction: string;
  external_message_id: string | null;
  body: string;
  send_state: string | null;
  send_attempt: number;
  hidden_at: Date | null;
  hidden_by: string | null;
  hide_request: string | null;
  hide_attempt: number;
  hide_error_code: string | null;
  hide_uncertain: boolean;
  hide_uncertain_at: Date | null;
  hide_observed_at: Date | null;
  hide_settled_at: Date | null;
  hide_requested_at: Date | null;
  hide_event_id: string | null;
  hide_active_calls: string[];
  hide_overlap_attempt: number | null;
  hide_rejected: boolean;
  hide_call_seq: number;
  hide_contradicted: boolean;
  hide_call_started_at: Date | null;
  hide_settled_call_started_at: Date | null;
  platform_removed_at: Date | null;
  is_auto_reply: boolean;
  auto_reply_kind: string | null;
  auto_hidden_reason: string | null;
  template_kind: string | null;
  attachments: string[];
  send_error_code: string | null;
}
const MESSAGE_COLUMNS = [
  'id', 'conversation_id', 'channel_connection_id', 'kind', 'seq', 'direction', 'external_message_id', 'body', 'send_state', 'send_attempt',
  'hidden_at', 'hidden_by', 'auto_hidden_reason', 'hide_request', 'hide_attempt', 'hide_error_code', 'hide_uncertain', 'hide_uncertain_at', 'hide_observed_at', 'hide_settled_at', 'hide_requested_at', 'hide_event_id', 'hide_active_calls', 'hide_overlap_attempt', 'hide_rejected', 'hide_call_seq', 'hide_contradicted', 'hide_call_started_at', 'hide_settled_call_started_at', 'platform_removed_at', 'is_auto_reply', 'auto_reply_kind', 'template_kind', 'attachments', 'send_error_code',
] as const;

// Serializes removal notices in ingest with outbound reply_record ID registration per channel so an early
// secondary-part removal tombstone and reply_record never commit without scrubbing the outbound message (#13889).
async function lockRemovalSync(ctx: CommandContext, connectionId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.conversation.removal:${ctx.orgId}:${connectionId}`}, 0))`.execute(ctx.trx);
}

async function lockMessage(ctx: CommandContext, messageId: string): Promise<MessageRow> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(MESSAGE_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', messageId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw messageNotFound();
  return row as MessageRow;
}

// Whether this statement runs in the sealed write context of a connected AI app (an MCP grant). The database stamps such a link as the app's whatever a statement says
// (conversation_party_linked_by_stamp); a command asks first so it does not name a column the sealed context may not write (#8188).
async function inMcpEngageWrite(ctx: CommandContext): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_mcp_engage_write() AS ok`.execute(ctx.trx);
  return rows[0]?.ok === true;
}

// A member with kernel.conversation.direct.read passes WRITERS and lockConversation/lockMessage SELECT policies on direct and email
// threads, so write commands verify conversation_access(..., true) (or the engage-write MCP company context, matching write RLS) up front.
async function requireConversationWriteAccess(ctx: Pick<CommandContext, 'trx'>, kind: string, channelConnectionId: string): Promise<void> {
  const access = await sql<{ ok: boolean }>`SELECT (ludy_kernel.conversation_access(${kind}, ${channelConnectionId}::uuid, true) OR ludy_kernel.ctx_mcp_engage_write()) AS ok`.execute(ctx.trx);
  if (!access.rows[0]?.ok) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
  }
}

interface ConnectionRow {
  id: string;
  provider: string;
  external_account_id: string;
  status: string;
  display_name: string;
  scopes: string[];
  updated_at: Date;
}
// Per-org daily Google/YouTube quota cap configuration (#3149) and public origin for comment-to-DM links (#12845).
export interface ConversationQuotaOptions {
  youtubeOrgDailyBudget?: number | undefined;
  publicOrigin?: string | null | undefined;
}

function normalizeYoutubeOrgDailyBudget(value?: number): number {
  if (value === undefined) return YOUTUBE_ORG_DAILY_BUDGET_UNITS;
  if (!Number.isInteger(value) || value < 1 || value > YOUTUBE_ORG_DAILY_BUDGET_MAX) {
    throw new Error(`YOUTUBE_ORG_DAILY_BUDGET_INVALID: must be an integer from 1 to ${YOUTUBE_ORG_DAILY_BUDGET_MAX}`);
  }
  return value;
}

// A YouTube connection's quota counters (#3134), as the pure functions of the contract read them.
async function youtubeQuotaRow(ctx: Pick<QueryContext, 'trx' | 'orgId'>, connectionId: string, lock = false) {
  const query = ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['provider', 'external_account_id', 'status', 'scopes', 'comments_enabled', 'quota_reset_at', 'quota_poll_units', 'quota_reply_units', 'quota_blocked_until', 'history_next_at', 'history_idle_polls', 'history_synced_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId);
  // The two writers of the counters (a poll's record and an accepted reply's units) read the row under a lock, so two transactions on one connection
  // never write totals computed from the same stale read; the readers that only decide do not lock.
  return (lock ? query.forUpdate() : query).executeTakeFirst();
}

// Reads all YouTube connections of the org (active and revoked, so disconnecting and reconnecting cannot bypass the daily cap)
// and aggregates the org's Pacific-day total units and active project-quota block (#3149).
async function youtubeOrgQuotaRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>) {
  return ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'quota_reset_at', 'quota_poll_units', 'quota_reply_units', 'quota_blocked_until'])
    .where('org_id', '=', ctx.orgId)
    .where('provider', '=', 'youtube')
    .execute();
}

async function youtubeOrgQuota(ctx: Pick<QueryContext, 'trx' | 'orgId'>, now: Date): Promise<YoutubeOrgQuotaState> {
  const rows = await youtubeOrgQuotaRows(ctx);
  return youtubeOrgQuotaNow(
    rows.map((r) => ({ resetAt: r.quota_reset_at, pollUnits: r.quota_poll_units, replyUnits: r.quota_reply_units, blockedUntil: r.quota_blocked_until })),
    now,
  );
}

// Reads all YouTube connections of the org (active and revoked, so disconnecting and reconnecting cannot bypass the daily cap)
// together with units reserved by queued or in-flight YouTube replies and pending hides in a single SQL statement (#3149).
// Using one MVCC snapshot prevents a READ COMMITTED split-snapshot race if reply_record/hide_record commits between reads.
async function youtubeOrgQuotaWithInFlight(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
  excludeMessageId?: string,
): Promise<{ org: YoutubeOrgQuotaState; inFlightUnits: number }> {
  const { rows } = await sql<{
    quota_reset_at: Date | null;
    quota_poll_units: number;
    quota_reply_units: number;
    quota_blocked_until: Date | null;
    in_flight_units: string;
  }>`
    WITH yt_channels AS (
      SELECT id, quota_reset_at, quota_poll_units, quota_reply_units, quota_blocked_until
      FROM ludy_kernel.channel_connection
      WHERE org_id = ${ctx.orgId}::uuid AND provider = 'youtube'
    ),
    in_flight AS (
      SELECT coalesce(sum(
        (CASE WHEN m.send_state IN ('queued', 'sending') THEN ${YOUTUBE_REPLY_UNITS} ELSE 0 END)
        + (CASE WHEN m.hide_request IS NOT NULL THEN ${YOUTUBE_MODERATE_UNITS} ELSE 0 END)
      ), 0)::text AS units
      FROM ludy_kernel.conversation_message m
      JOIN yt_channels c ON c.id = m.channel_connection_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND (m.send_state IN ('queued', 'sending') OR m.hide_request IS NOT NULL)
        AND (${excludeMessageId ?? null}::uuid IS NULL OR m.id <> ${excludeMessageId ?? null}::uuid)
    )
    SELECT c.quota_reset_at, c.quota_poll_units, c.quota_reply_units, c.quota_blocked_until, f.units AS in_flight_units
    FROM yt_channels c
    CROSS JOIN in_flight f`.execute(ctx.trx);
  const org = youtubeOrgQuotaNow(
    rows.map((r) => ({ resetAt: r.quota_reset_at, pollUnits: r.quota_poll_units, replyUnits: r.quota_reply_units, blockedUntil: r.quota_blocked_until })),
    now,
  );
  return { org, inFlightUnits: Number(rows[0]?.in_flight_units ?? 0) };
}

// Lock hierarchy Level 0 (acquired before any channel_connection, conversation, or conversation_message FOR UPDATE lock)
// to serialize per-org YouTube quota reservations without deadlocking with channel_connection -> conversation_message locks (#3149).
async function lockYoutubeOrgQuota(ctx: CommandContext): Promise<void> {
  await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy.youtube_quota', ctx.orgId));
}

// Unlocked peeks used before Level 0 acquisition so non-YouTube channels pay zero advisory lock overhead.
async function isYoutubeConversation(ctx: Pick<QueryContext, 'trx' | 'orgId'>, conversationId: string): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation as cv')
    .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'cv.org_id').onRef('c.id', '=', 'cv.channel_connection_id'))
    .select('c.provider')
    .where('cv.org_id', '=', ctx.orgId)
    .where('cv.id', '=', conversationId)
    .executeTakeFirst();
  return row?.provider === 'youtube';
}

async function isYoutubeMessage(ctx: Pick<QueryContext, 'trx' | 'orgId'>, messageId: string): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message as m')
    .innerJoin('ludy_kernel.channel_connection as c', (j) => j.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.channel_connection_id'))
    .select('c.provider')
    .where('m.org_id', '=', ctx.orgId)
    .where('m.id', '=', messageId)
    .executeTakeFirst();
  return row?.provider === 'youtube';
}

// A reply or hide on a YouTube comment is refused up front while Google has said the project's quota is spent,
// or when the org has reached its fair-share daily YouTube quota cap (#3134, #3149).
async function refuseWhileYoutubeQuotaSpent(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
  act: 'reply' | 'hide' = 'reply',
  orgBudget: number = YOUTUBE_ORG_DAILY_BUDGET_UNITS,
  excludeMessageId?: string,
): Promise<void> {
  const { org, inFlightUnits: inFlight } = await youtubeOrgQuotaWithInFlight(ctx, now, excludeMessageId);
  const cost = act === 'hide' ? YOUTUBE_MODERATE_UNITS : YOUTUBE_REPLY_UNITS;
  const check = youtubeOrgBudgetAllowed(org, now, cost, orgBudget, inFlight);
  if (check.allowed) return;
  if (check.reason === 'blocked') {
    const until = { until: check.until.toISOString() };
    if (act === 'hide') throw new DomainError('YOUTUBE_QUOTA_SPENT', 409, 'Hạn mức YouTube trong ngày đã hết, chưa ẩn hay hiện lại được bình luận. Làm lại được sau khi hạn mức đặt lại', until);
    throw new DomainError('YOUTUBE_QUOTA_SPENT', 409, 'Hạn mức YouTube trong ngày đã hết, chưa gửi được trả lời. Sẽ gửi lại được sau khi hạn mức đặt lại', until);
  }
  const detail = { until: check.until.toISOString(), used: String(org.totalUnits + inFlight), budget: String(orgBudget) };
  if (act === 'hide') {
    throw new DomainError('YOUTUBE_ORG_QUOTA_SPENT', 409, 'Tổ chức đã dùng hết hạn mức YouTube được chia trong ngày, chưa ẩn hay hiện lại được bình luận. Làm lại được sau khi hạn mức đặt lại', detail);
  }
  throw new DomainError('YOUTUBE_ORG_QUOTA_SPENT', 409, 'Tổ chức đã dùng hết hạn mức YouTube được chia trong ngày, chưa gửi được trả lời. Sẽ gửi lại được sau khi hạn mức đặt lại', detail);
}

// Records Google's project-level quota refusal from a reply or hide call onto the channel row (#3149),
// holding subsequent replies, hides, and polls until the Pacific midnight reset.
async function blockYoutubeQuota(ctx: CommandContext, connectionId: string, retryAt?: string): Promise<void> {
  const row = await youtubeQuotaRow(ctx, connectionId, true);
  if (row?.provider !== 'youtube') return;
  const q = youtubeQuotaNow({ resetAt: row.quota_reset_at, pollUnits: row.quota_poll_units, replyUnits: row.quota_reply_units, blockedUntil: row.quota_blocked_until }, ctx.now);
  const parsed = retryAt ? new Date(retryAt) : null;
  if (parsed && Number.isFinite(parsed.getTime()) && parsed.getTime() <= ctx.now.getTime()) return;
  const maxBlockMs = ctx.now.getTime() + 48 * HOUR_MS;
  const target = parsed && Number.isFinite(parsed.getTime()) && parsed.getTime() <= maxBlockMs ? parsed : q.resetAt;
  const blockedUntil = q.blockedUntil && q.blockedUntil.getTime() > target.getTime() ? q.blockedUntil : target;
  const nextPollAt = row.comments_enabled && (!row.history_next_at || row.history_next_at.getTime() < blockedUntil.getTime()) ? blockedUntil : row.history_next_at;
  await ctx.trx
    .updateTable('ludy_kernel.channel_connection')
    .set({ quota_reset_at: q.resetAt, quota_poll_units: q.pollUnits, quota_reply_units: q.replyUnits, quota_blocked_until: blockedUntil, history_next_at: nextPollAt })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .execute();
}

// `lock`: the intake reads the connection under a key-share lock held to the end of its transaction (#3299). A disconnect holds the row for update,
// so it waits for a notice in flight (which then commits its thread, to be erased by the "delete too" choice that follows), and a notice that starts
// after the disconnect committed reads it as revoked and is ignored. Key-share locks do not block each other or ordinary updates of the row.
async function connectionOf(ctx: Pick<QueryContext, 'trx' | 'orgId'>, connectionId: string, lock = false): Promise<ConnectionRow | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider', 'external_account_id', 'status', 'display_name', 'scopes', 'updated_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId);
  if (lock) query = query.forKeyShare();
  return (await query.executeTakeFirst()) ?? null;
}

// Account scope for conversation_identity (#2340): isolates platform user ids (such as Meta PSIDs or Zalo OA user ids)
// per external account so two accounts of the same provider in one org never share an identity or leak linked parties,
// while reconnecting the same external account preserves existing contact links. Email identities stay org-wide ('').
function conversationAccountScope(provider: string, connection?: { id: string; external_account_id: string | null } | null): string {
  if (provider === EMAIL_PROVIDER || !connection) return '';
  const ext = connection.external_account_id?.trim() ?? '';
  return ext.length > 0 ? ext : connection.id;
}

// A provider's error code as stored on a message and a call row: only a code-shaped value (letters, digits and _ . : -, no space),
// else the fallback. What a platform says in words may name a person, so it never lands in a row (ADR-0037).
const code = (value: string | undefined, fallback: string): string => (value !== undefined && /^[A-Za-z0-9_.:-]{1,60}$/.test(value) ? value : fallback);

// The last words of a thread on one line, cut to `max` characters with an ellipsis (the list's preview, and the shorter one of the contact panel, #3722).
const previewOf = (body: string, max: number = CONVERSATION_PREVIEW_CHARS): string => {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};
// How much of another thread's last message the contact panel's read takes from the database (#3722): enough for its short preview after spaces fold.
const OTHER_PREVIEW_READ_CHARS = 1000;

// ---------------------------------------------------------------------------------------------------------------------
// Telegram Business threads (#3191): a thread `b:<chat id>:<business connection id>` is answered only through the account it came in on, and only
// while that account is enabled, allowed by a person of the org and has the right to reply, and the 24 hours Telegram gives after the customer's last
// message have not run out. Stopping an account stops answering its threads at once (the connection to Telegram is still live, so nothing else would).
// ---------------------------------------------------------------------------------------------------------------------

type BusinessReplyBlock = 'business_stopped' | 'business_read_only' | 'window_closed';
const BUSINESS_THREAD = /^b:-?\d{1,20}:(.+)$/;
async function businessReplyBlock(ctx: Pick<QueryContext, 'trx' | 'orgId'>, connectionId: string, provider: string, threadId: string, replyWindowUntil: Date | null, now: number): Promise<BusinessReplyBlock | null> {
  if (provider !== 'telegram' || !threadId.startsWith('b:')) return null;
  const via = BUSINESS_THREAD.exec(threadId)?.[1];
  const stored = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('chat_business').where('org_id', '=', ctx.orgId).where('id', '=', connectionId).executeTakeFirst();
  const account = via ? parseBusinessAccounts(stored?.chat_business).find((a) => a.id === via) : undefined;
  if (!account || !account.enabled || !account.approved) return 'business_stopped';
  if (!account.canReply) return 'business_read_only';
  // A business thread with no customer message in it has no window to answer in: Telegram answers only chats with a message in the last 24 hours.
  return replyWindowUntil === null || replyWindowUntil.getTime() < now ? 'window_closed' : null;
}
const businessBlockError = (block: BusinessReplyBlock): DomainError =>
  block === 'window_closed'
    ? new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá thời gian nền tảng cho phép trả lời cuộc trò chuyện này')
    : block === 'business_stopped'
      ? new DomainError('BUSINESS_ACCOUNT_STOPPED', 409, 'Tài khoản Telegram Business này chưa được cho phép hoặc đã ngắt, nên chưa trả lời được')
      : new DomainError('BUSINESS_ACCOUNT_READ_ONLY', 409, 'Bot chưa có quyền trả lời của tài khoản Telegram Business này');

// Whether the platform's free-reply window is closed for this thread: either the stored deadline passed, or an
// outbound-only Meta direct thread (Messenger / Instagram DM) has no observed customer message so neither the 24h
// standard window nor the 7d HUMAN_AGENT window is known to be open.
const isReplyWindowClosed = (
  provider: string,
  kind: ConversationKind,
  externalThreadId: string,
  replyWindowUntil: Date | null,
  lastInboundAt: Date | null,
  nowMs: number,
): boolean => {
  if (replyWindowUntil && replyWindowUntil.getTime() < nowMs) return true;
  if (
    (provider === 'facebook_page' || provider === 'instagram') &&
    kind === 'direct' &&
    !externalThreadId.startsWith('private:') &&
    replyWindowUntil === null &&
    lastInboundAt === null
  ) {
    return true;
  }
  return false;
};

// ---------------------------------------------------------------------------------------------------------------------
// Intake
// ---------------------------------------------------------------------------------------------------------------------

// Takes the events of a verified notice into the core, for one connection. Idempotent: a replayed message changes nothing.
// The caller (the worker) found the connection from the platform's own account id, so the org is the connection's.
export const conversationIngest = defineCommand({
  name: 'kernel.conversation.ingest',
  input: zConversationIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<ConversationIngested> => {
    requireSystem(ctx);
    return ingestEvents(ctx, input.connectionId, input.events, input.businessConnectionId, input.receivedAt, input.observedAt);
  },
});

// Folds one thread of a connection into another (#3139): the system's repair for a thread a reply split off from its parent's (Threads), and the one command
// that moves messages between threads. Idempotent: a source already gone changes nothing. The intake makes the same fold in its own transaction when a
// stored message is the id another thread was opened under; this command is for a split already in the data. The audit row holds ids and counts.
export const conversationMerge = defineCommand({
  name: 'kernel.conversation.merge',
  input: z.strictObject({ sourceConversationId: zId, targetConversationId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.targetConversationId }),
  handler: async (ctx, input): Promise<{ merged: boolean; messages: number; notes: number }> => {
    requireSystem(ctx);
    const done = await mergeConversationInto(ctx, input.sourceConversationId, input.targetConversationId, true);
    ctx.audit(done ? { source_conversation_id: done.sourceConversationId, target_conversation_id: done.targetConversationId, message_count: done.messageCount, note_count: done.noteCount } : { source_conversation_id: input.sourceConversationId, target_conversation_id: input.targetConversationId, merged: false });
    return { merged: done !== null, messages: done?.messageCount ?? 0, notes: done?.noteCount ?? 0 };
  },
});

const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;
const WHATSAPP_CLOCK_SKEW_NANOS = BigInt(CONVERSATION_WHATSAPP_CLOCK_SKEW_MS) * 1_000_000n;

// Parse ISO-8601 timestamps into UTC epoch nanoseconds so Postgres `timestamptz` checks never truncate at milliseconds (#5047).
function isoToEpochNanos(value: string): bigint | null {
  const match = ISO_DATETIME.exec(value);
  if (!match) return null;
  const wholeSecondMs = Date.parse(`${match[1]}T${match[2]}${match[4]}`);
  if (!Number.isFinite(wholeSecondMs)) return null;
  const frac = (match[3] ?? '').slice(0, 9).padEnd(9, '0');
  return BigInt(wholeSecondMs) * 1_000_000n + BigInt(frac);
}

function formatUtcTimestamptz(wholeSecondMs: number, microFrac: string): string {
  const d = new Date(wholeSecondMs);
  let year = d.getUTCFullYear();
  const isBcYear = year < 1;
  if (isBcYear) year = Math.abs(year) + 1;
  const base =
    `${String(year).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}` +
    `T${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
  return `${base}.${microFrac}+00:00${isBcYear ? ' BC' : ''}`;
}

// Normalize ISO-8601 timestamps (including offsets beyond PostgreSQL's +/-15:59 limit and 5-digit or BC years) to UTC while preserving microsecond precision.
function normalizeIsoUtc(value: string): string {
  const match = ISO_DATETIME.exec(value);
  if (!match) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return new Date(value).toISOString();
    const msPart = ((ms % 1000) + 1000) % 1000;
    return formatUtcTimestamptz(ms - msPart, String(msPart * 1000).padStart(6, '0'));
  }
  const wholeSecondMs = Date.parse(`${match[1]}T${match[2]}${match[4]}`);
  if (!Number.isFinite(wholeSecondMs)) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return new Date(value).toISOString();
    const msPart = ((ms % 1000) + 1000) % 1000;
    return formatUtcTimestamptz(ms - msPart, String(msPart * 1000).padStart(6, '0'));
  }
  const microFrac = (match[3] ?? '').slice(0, 6).padEnd(6, '0');
  return formatUtcTimestamptz(wholeSecondMs, microFrac);
}

type TimestampValue = { iso: string; nanos: bigint };

function parseTimestampNanos(value: string | undefined): TimestampValue | null {
  if (!value) return null;
  const normalized = normalizeIsoUtc(value);
  const nanos = isoToEpochNanos(normalized);
  if (nanos !== null) return { iso: normalized, nanos };
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const iso = normalizeIsoUtc(new Date(ms).toISOString());
  return { iso, nanos: isoToEpochNanos(iso) ?? BigInt(ms) * 1_000_000n };
}

async function ingestEvents(
  ctx: CommandContext,
  connectionId: string,
  inputEvents: readonly ConversationEvent[],
  businessConnectionId?: string,
  receivedAt?: string,
  observedAt?: string,
): Promise<ConversationIngested> {
  const observedTs = parseTimestampNanos(observedAt);
  const receivedTs = parseTimestampNanos(receivedAt);
  const observedInBatch = new Set<string>();
  const out: ConversationIngested = { stored: 0, duplicates: 0, ignored: 0 };
  const reserved: MailImageSlot[] = [];
  const awayCandidates: ConversationAwayReplyEnqueue[] = [];
  const faqCandidates: ConversationFaqReplyEnqueue[] = [];
  const commentAutoCandidates: ConversationCommentAutoCandidate[] = [];
  const connection = await connectionOf(ctx, connectionId, true);
  const rules = connection && connection.status === 'active' ? conversationRules(connection.provider) : null;
  if (!connection || !rules) {
    out.ignored = inputEvents.length;
    ctx.audit({ connection_id: connectionId, ...out });
    return out;
  }
  const accountScope = conversationAccountScope(connection.provider, connection);
  // A YouTube channel whose owner did not opt in to reading comments (#3134) has none stored.
  if (connection.provider === 'youtube') {
    const on = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('comments_enabled').where('org_id', '=', ctx.orgId).where('id', '=', connectionId).executeTakeFirst();
    if (!on?.comments_enabled) {
      out.ignored = inputEvents.length;
      ctx.audit({ connection_id: connectionId, ...out });
      return out;
    }
  }
  let allowedEvents = inputEvents;
  // A Threads profile that did not opt in to reading replies (#3133) has none stored, whatever the platform pushes for the app.
  if (connection.provider === 'threads') {
    const scopes = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('scopes').where('org_id', '=', ctx.orgId).where('id', '=', connectionId).executeTakeFirst();
    if (!scopes?.scopes.includes('threads_read_replies')) {
      out.ignored = inputEvents.length;
      ctx.audit({ connection_id: connectionId, ...out });
      return out;
    }
  }
  // A Facebook Page drops comment and direct-message webhooks whose corresponding inbox scope was not granted
  // (`pages_read_user_content` for `comment_thread`, `pages_messaging` for `direct`) at intake without issuing
  // an app-wide DELETE /{page-id}/subscribed_apps that could break linked Instagram accounts or other orgs (#13678, #13746).
  // Removal/unsend events always pass through so previously stored bodies are still blanked.
  if (connection.provider === 'facebook_page') {
    const storedScopes = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('scopes').where('org_id', '=', ctx.orgId).where('id', '=', connectionId).executeTakeFirst();
    const granted = new Set((storedScopes?.scopes ?? []).map((s) => s.toLowerCase()));
    if (granted.size > 0) {
      const canComments = granted.has('pages_read_user_content');
      const canMessages = granted.has('pages_messaging');
      allowedEvents = inputEvents.filter((event) => {
        if (event.removed) return true;
        if (event.kind === 'comment_thread') return canComments;
        if (event.kind === 'direct') return canMessages;
        return true;
      });
      const dropped = inputEvents.length - allowedEvents.length;
      if (dropped > 0) {
        out.ignored += dropped;
        if (allowedEvents.length === 0) {
          ctx.audit({ connection_id: connectionId, ...out });
          return out;
        }
      }
    }
  }
  // Telegram Business (#3191): the events came through a business connection, which counts only while this connection's stored state lists it as
  // enabled and allowed by a person of the org (any Premium user can connect a bot that has Business Mode on). An unknown, disabled or not yet allowed
  // one stores nothing, and a chat of the business account with itself (the contact is the account's own user) is nobody's customer.
  let ownerUserId: string | null = null;
  if (businessConnectionId !== undefined) {
    const stored = connection.provider === 'telegram' ? await ctx.trx.selectFrom('ludy_kernel.channel_connection').select('chat_business').where('org_id', '=', ctx.orgId).where('id', '=', connectionId).executeTakeFirst() : undefined;
    const account = parseBusinessAccounts(stored?.chat_business).find((a) => a.id === businessConnectionId && a.enabled && a.approved);
    if (!account) {
      out.ignored = inputEvents.length;
      ctx.audit({ connection_id: connectionId, ...out });
      return out;
    }
    ownerUserId = account.userId;
  }
  // A WhatsApp number can change hands (one org disconnects it, another connects it) while notices of the first are still waiting: a notice names no org
  // and may wait up to seven days. An event dated before this connection began (or parked in the inbound queue before it began, even if Meta's timestamp was
  // skewed forward) is the earlier holder's customer's, never ours. A reconnect of a live connection keeps its row and its date; a number connected again
  // after a disconnect is a new row, so its date is the start of this holder.
  const receivedAtNanos = receivedAt !== undefined ? isoToEpochNanos(receivedAt) : null;
  const validReceivedAt = receivedAt !== undefined && receivedAtNanos !== null ? receivedAt : null;
  let notBeforeNanos: bigint | null = null;
  let hasNotBefore = false;
  let receivedBeforeConnected = false;
  if (connection.provider === 'whatsapp') {
    const since = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select([
        sql<string | null>`CASE WHEN pg_catalog.isfinite(connected_at) THEN pg_catalog.to_char(connected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END`.as('connected_at_iso'),
        sql<boolean>`(${validReceivedAt}::timestamptz IS NOT NULL AND ${validReceivedAt}::timestamptz < connected_at)`.as('received_before_connected'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', connectionId)
      .executeTakeFirst();
    hasNotBefore = since !== undefined;
    notBeforeNanos = since?.connected_at_iso ? isoToEpochNanos(since.connected_at_iso) : null;
    receivedBeforeConnected = Boolean(since?.received_before_connected);
  }
  // Oldest first, so a thread's messages take their seq in the order the platform dated them within one notice.
  const events = allowedEvents
    .map((event, i) => ({ event, i, eventNanos: isoToEpochNanos(event.at) }))
    .sort((a, b) => (a.eventNanos !== null && b.eventNanos !== null ? (a.eventNanos < b.eventNanos ? -1 : a.eventNanos > b.eventNanos ? 1 : a.i - b.i) : Date.parse(a.event.at) - Date.parse(b.event.at) || a.i - b.i));
  const isEventBlocked = (event: ConversationEvent, eventNanos: bigint | null): boolean => {
    // A Telegram business thread (`b:<chat>:<business connection id>`) is stored only through the gate above, and only for the connection that gate
    // checked: a thread of that shape with no business connection, or of another one, is refused whatever the notice parser said.
    const businessThread = connection.provider === 'telegram' && event.threadId.startsWith('b:');
    const businessMismatch = connection.provider === 'telegram' && (businessThread !== (businessConnectionId !== undefined) || (businessThread && BUSINESS_THREAD.exec(event.threadId)?.[1] !== businessConnectionId));
    // For WhatsApp (#5047), require receivedAt and enforce sub-millisecond boundaries, failing closed when:
    //   1) receivedAt is missing or non-ISO (blocks direct WhatsApp ingest bypassing webhook queue timestamps),
    //   2) event.at < connected_at (blocks delayed Meta retries of pre-handover messages),
    //   3) receivedAt < connected_at (blocks pre-handover queued webhooks whose event.at was skewed forward), or
    //   4) event.at > receivedAt + CONVERSATION_WHATSAPP_CLOCK_SKEW_MS (defense-in-depth at command boundary).
    const whatsappBlocked =
      connection.provider === 'whatsapp' &&
      (!hasNotBefore ||
        notBeforeNanos === null ||
        eventNanos === null ||
        receivedAtNanos === null ||
        receivedBeforeConnected ||
        eventNanos < notBeforeNanos ||
        receivedAtNanos < notBeforeNanos ||
        eventNanos > receivedAtNanos + WHATSAPP_CLOCK_SKEW_NANOS);
    return !rules.kinds.includes(event.kind) || businessMismatch || (ownerUserId !== null && event.contact.id === ownerUserId) || whatsappBlocked;
  };
  const msgCounts = new Map<string, number>();
  const preloadIds = new Set<string>();
  for (const { event } of events) {
    msgCounts.set(event.messageId, (msgCounts.get(event.messageId) ?? 0) + 1);
    if (event.hiddenOnly || (observedTs !== null && event.hidden !== undefined && !event.removed && !event.edited && !event.attachments?.length && !event.mailImages)) {
      preloadIds.add(event.messageId);
    }
  }
  const preloadedRows = new Map<
    string,
    Array<{
      id: string;
      direction: string;
      platform_removed_at: Date | null;
      hidden_at: Date | null;
      hide_uncertain: boolean;
      hide_request: string | null;
      hide_contradicted: boolean;
      hide_observed_at: Date | null;
      hide_observed_at_iso: string | null;
      hide_settled_at: Date | null;
      hide_settled_at_iso: string | null;
      author_ext_id: string | null;
      author_erased_or_k1: boolean;
      conv_erased_or_k1: boolean;
    }>
  >();
  const priorExistingMsgIds = new Set<string>();
  const existingMsgRowIds: string[] = [];
  const extraAuthorExtIds: string[] = [];
  const hashTargets = new Set<string>();
  const extraK1Locks: string[] = [];
  const erasedPreloadContacts = new Set<string>();
  if (preloadIds.size > 0) {
    const preloadContactIds = [
      ...new Set(
        events
          .filter(({ event, eventNanos }) => !isEventBlocked(event, eventNanos) && preloadIds.has(event.messageId) && !TOMBSTONE_KEY_RE.test(event.contact.id))
          .map(({ event }) => event.contact.id),
      ),
    ];
    if (preloadContactIds.length > 0) {
      const tombstoneScopes = accountScope === '' ? [''] : [accountScope, ''];
      const erasedContacts = await sql<{ u: string }>`
        SELECT DISTINCT t.u
        FROM pg_catalog.unnest(${preloadContactIds}::text[]) AS t(u)
        JOIN ludy_kernel.conversation_identity i
          ON i.org_id = ${ctx.orgId}::uuid
         AND i.provider = ${connection.provider}
         AND i.account_scope = ANY(${tombstoneScopes}::text[])
         AND i.external_user_id IN (t.u, 'erased:' || ludy_kernel.conversation_identity_hash(${connection.provider}, t.u))
        WHERE i.erased_at IS NOT NULL`.execute(ctx.trx);
      for (const r of erasedContacts.rows) erasedPreloadContacts.add(r.u);
    }
    const existingRows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message as m')
      .leftJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'm.org_id').onRef('i.id', '=', 'm.author_identity_id'))
      .leftJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
      .leftJoin('ludy_kernel.conversation_identity as ci', (join) => join.onRef('ci.org_id', '=', 'c.org_id').onRef('ci.id', '=', 'c.identity_id'))
      .select([
        'm.id',
        'm.external_message_id',
        'm.direction',
        'm.platform_removed_at',
        'm.hidden_at',
        'm.hide_uncertain',
        'm.hide_request',
        'm.hide_contradicted',
        'm.hide_observed_at',
        sql<string | null>`CASE WHEN m.hide_observed_at IS NOT NULL AND pg_catalog.isfinite(m.hide_observed_at) THEN pg_catalog.to_char(m.hide_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END`.as('hide_observed_at_iso'),
        'm.hide_settled_at',
        sql<string | null>`CASE WHEN m.hide_settled_at IS NOT NULL AND pg_catalog.isfinite(m.hide_settled_at) THEN pg_catalog.to_char(m.hide_settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END`.as('hide_settled_at_iso'),
        sql<string | null>`COALESCE(i.external_user_id, ci.external_user_id)`.as('author_ext_id'),
        sql<boolean>`(i.id IS NOT NULL AND (i.erased_at IS NOT NULL OR i.external_user_id ~ ${TOMBSTONE_KEY_SQL_RE}))`.as('author_erased_or_k1'),
        sql<boolean>`(ci.id IS NOT NULL AND (ci.erased_at IS NOT NULL OR ci.external_user_id ~ ${TOMBSTONE_KEY_SQL_RE}))`.as('conv_erased_or_k1'),
      ])
      .where('m.org_id', '=', ctx.orgId)
      .where('m.channel_connection_id', '=', connectionId)
      .where('m.external_message_id', 'in', [...preloadIds])
      .execute();
    for (const r of existingRows) {
      if (!r.external_message_id) continue;
      priorExistingMsgIds.add(r.external_message_id);
      const list = preloadedRows.get(r.external_message_id) ?? [];
      list.push({
        id: r.id,
        direction: r.direction,
        platform_removed_at: r.platform_removed_at,
        hidden_at: r.hidden_at,
        hide_uncertain: r.hide_uncertain,
        hide_request: r.hide_request,
        hide_contradicted: r.hide_contradicted,
        hide_observed_at: r.hide_observed_at,
        hide_observed_at_iso: r.hide_observed_at_iso,
        hide_settled_at: r.hide_settled_at,
        hide_settled_at_iso: r.hide_settled_at_iso,
        author_ext_id: r.author_ext_id,
        author_erased_or_k1: Boolean(r.author_erased_or_k1),
        conv_erased_or_k1: Boolean(r.conv_erased_or_k1),
      });
      preloadedRows.set(r.external_message_id, list);
    }
  }
  const advanceObservedFalse: Array<{ id: string; event: ConversationEvent }> = [];
  const advanceObservedTrue: Array<{ id: string; event: ConversationEvent }> = [];
  const preloadedHandledSet = new Set<number>();
  for (let eventIdx = 0; eventIdx < events.length; eventIdx++) {
    const { event, eventNanos } = events[eventIdx]!;
    if (isEventBlocked(event, eventNanos)) continue;
    if (TOMBSTONE_KEY_RE.test(event.contact.id)) continue;
    if (erasedPreloadContacts.has(event.contact.id)) continue;
    const canFastBatch =
      msgCounts.get(event.messageId) === 1 &&
      !event.removed &&
      !event.edited &&
      !event.attachments?.length &&
      !event.mailImages &&
      preloadIds.has(event.messageId);
    if (!canFastBatch) continue;
    const matched = preloadedRows.get(event.messageId);
    if (event.hiddenOnly && (!matched || matched.length === 0)) {
      preloadedHandledSet.add(eventIdx);
      continue;
    }
    if (
      matched &&
      matched.length > 0 &&
      !matched.some((r) => r.author_erased_or_k1 || r.conv_erased_or_k1) &&
      (event.hiddenOnly ? observedTs !== null : observedTs !== null && !event.deliveryFailed) &&
      matched.every(
        (r) =>
          r.platform_removed_at !== null ||
          r.direction !== 'in' ||
          event.hidden === undefined ||
          (!r.hide_uncertain && r.hide_request === null && !r.hide_contradicted && (r.hidden_at !== null) === event.hidden),
      )
    ) {
      preloadedHandledSet.add(eventIdx);
      // Include preloaded rows needing hide_observed_at advancement in upfront customer locks and unified ORDER BY m.id message locks.
      let needsAdvance = false;
      if (event.hidden !== undefined && observedTs !== null) {
        for (const r of matched) {
          if (r.platform_removed_at !== null || r.direction !== 'in') continue;
          const storedObservedNanos = rowTsNanos(r.hide_observed_at_iso, r.hide_observed_at);
          const settledNanos = rowTsNanos(r.hide_settled_at_iso, r.hide_settled_at);
          if (
            (storedObservedNanos === null || observedTs.nanos > storedObservedNanos) &&
            (settledNanos === null || observedTs.nanos > settledNanos)
          ) {
            needsAdvance = true;
            existingMsgRowIds.push(r.id);
            if (r.author_ext_id) extraAuthorExtIds.push(r.author_ext_id);
          }
        }
      }
      if (needsAdvance) hashTargets.add(event.contact.id);
    }
  }
  // Pre-filter unchanged duplicate redeliveries and ignored hiddenOnly/tombstone notices in PostgreSQL (without transferring
  // message bodies to Node) before hashing or acquiring customer/thread/message locks so unchanged notices take zero locks.
  const eligibleEvents = events
    .map((entry, eventIdx) => ({ ...entry, eventIdx }))
    .filter(
      ({ event, eventNanos, eventIdx }) =>
        !isEventBlocked(event, eventNanos) &&
        !preloadedHandledSet.has(eventIdx) &&
        !event.deliveryFailed &&
        (!TOMBSTONE_KEY_RE.test(event.contact.id) || Boolean(event.removed)),
    );
  const eligibleEventIdxSet = new Set<number>(eligibleEvents.map((e) => e.eventIdx));
  const needLockSet = new Set<number>();
  const newMsgSet = new Set<number>();
  const missingIgnoredSet = new Set<number>();
  if (eligibleEvents.length > 0) {
    if (eligibleEvents.some(({ event }) => event.removed)) {
      await lockRemovalSync(ctx, connectionId);
    }
    let commentAutoHideOn = false;
    let commentAutoDmOn = false;
    if (observedTs === null && (connection.provider === 'facebook_page' || connection.provider === 'instagram')) {
      const commentSetting = await ctx.trx
        .selectFrom('ludy_kernel.conversation_setting')
        .select(['comment_auto_hide_phone_enabled', 'comment_auto_dm_enabled'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      commentAutoHideOn = Boolean(commentSetting?.comment_auto_hide_phone_enabled);
      commentAutoDmOn = Boolean(commentSetting?.comment_auto_dm_enabled);
    }
    const observedIso = observedTs ? normalizeIsoUtc(observedTs.iso) : null;
    const receivedIso = receivedTs ? normalizeIsoUtc(receivedTs.iso) : null;
    const incomingIso = observedIso ?? receivedIso;
    const qIdx: number[] = [];
    const qIds: string[] = [];
    const qRemoved: boolean[] = [];
    const qEdited: boolean[] = [];
    const qTexts: string[] = [];
    const qHiddenMode: number[] = [];
    const qHasAttach: boolean[] = [];
    const qHasMailImages: boolean[] = [];
    const qHiddenOnly: boolean[] = [];
    const qTombKey: boolean[] = [];
    const qCanReemitComment: boolean[] = [];
    for (const { event, eventIdx } of eligibleEvents) {
      qIdx.push(eventIdx);
      qIds.push(event.messageId);
      qRemoved.push(Boolean(event.removed));
      qEdited.push(Boolean(event.edited));
      qTexts.push(event.edited ? event.text : '');
      qHiddenMode.push(event.hidden === undefined ? -1 : event.hidden ? 1 : 0);
      qHasAttach.push(Boolean(event.attachments && event.attachments.length > 0));
      qHasMailImages.push(Boolean(event.kind === 'email' && event.mailImages));
      qHiddenOnly.push(Boolean(event.hiddenOnly));
      qTombKey.push(TOMBSTONE_KEY_RE.test(event.contact.id));
      qCanReemitComment.push(
        (commentAutoHideOn || commentAutoDmOn) &&
          event.kind === 'comment_thread' &&
          event.messageId !== '' &&
          !event.removed &&
          !event.fromBot &&
          !event.hiddenOnly &&
          !event.moderation,
      );
    }
    const needRows = await sql<{ idx: number; msg_id: string; msg_row_id: string | null; author_ext_id: string | null; needs_lock: boolean; missing_ignored: boolean }>`
      WITH classified AS (
        SELECT
          r.idx,
          r.msg_id,
          m.id AS msg_row_id,
          COALESCE(i.external_user_id, ci.external_user_id) AS author_ext_id,
          (
            (m.id IS NULL AND NOT r.is_hidden_only AND NOT r.is_tomb_key)
            OR (m.id IS NOT NULL AND r.is_removed AND NOT r.is_hidden_only AND m.platform_removed_at IS NULL)
            OR (
              m.id IS NOT NULL
              AND NOT r.is_removed
              AND m.platform_removed_at IS NULL
              AND (
                (NOT r.is_hidden_only AND NOT r.is_tomb_key AND r.is_edited AND m.direction = 'in' AND r.txt <> '' AND r.txt IS DISTINCT FROM m.body)
                OR (
                  NOT r.is_tomb_key
                  AND r.hidden_mode >= 0
                  AND m.direction = 'in'
                  AND (
                    (r.hidden_mode = 1 AND m.hidden_at IS NULL)
                    OR (r.hidden_mode = 0 AND m.hidden_at IS NOT NULL)
                    OR m.hide_uncertain
                    OR m.hide_request IS NOT NULL
                    OR m.hide_contradicted
                    OR (
                      ${incomingIso}::timestamptz IS NOT NULL
                      AND (m.hide_observed_at IS NULL OR m.hide_observed_at < ${incomingIso}::timestamptz)
                      AND (
                        (${observedIso}::timestamptz IS NOT NULL AND (m.hide_settled_at IS NULL OR m.hide_settled_at < ${observedIso}::timestamptz))
                        OR (${observedIso}::timestamptz IS NULL AND (m.hide_settled_call_started_at IS NULL OR m.hide_settled_call_started_at < ${receivedIso}::timestamptz))
                      )
                    )
                  )
                )
                OR (NOT r.is_hidden_only AND NOT r.is_tomb_key AND r.has_attach AND m.direction = 'in')
                OR (NOT r.is_hidden_only AND NOT r.is_tomb_key AND r.has_mail_images AND m.direction = 'in')
                OR (
                  r.can_reemit_comment
                  AND NOT r.is_tomb_key
                  AND m.kind = 'comment_thread'
                  AND m.direction = 'in'
                  AND (
                    (${commentAutoHideOn}::boolean AND NOT EXISTS (
                      SELECT 1
                      FROM ludy_kernel.conversation_comment_log l
                      WHERE l.org_id = m.org_id
                        AND l.action_kind = 'auto_hide'
                        AND l.comment_external_id = r.msg_id
                    ))
                    OR (${commentAutoDmOn}::boolean AND NOT r.is_edited AND NOT EXISTS (
                      SELECT 1
                      FROM ludy_kernel.conversation_comment_log l
                      WHERE l.org_id = m.org_id
                        AND l.action_kind = 'private_reply'
                        AND l.comment_external_id = r.msg_id
                    ))
                  )
                )
              )
            )
          ) AS needs_lock,
          (m.id IS NULL AND (r.is_hidden_only OR r.is_tomb_key)) AS missing_ignored
        FROM ROWS FROM (
          pg_catalog.unnest(${qIdx}::int[]),
          pg_catalog.unnest(${qIds}::text[]),
          pg_catalog.unnest(${qRemoved}::boolean[]),
          pg_catalog.unnest(${qEdited}::boolean[]),
          pg_catalog.unnest(${qTexts}::text[]),
          pg_catalog.unnest(${qHiddenMode}::int[]),
          pg_catalog.unnest(${qHasAttach}::boolean[]),
          pg_catalog.unnest(${qHasMailImages}::boolean[]),
          pg_catalog.unnest(${qHiddenOnly}::boolean[]),
          pg_catalog.unnest(${qTombKey}::boolean[]),
          pg_catalog.unnest(${qCanReemitComment}::boolean[])
        ) AS r(idx, msg_id, is_removed, is_edited, txt, hidden_mode, has_attach, has_mail_images, is_hidden_only, is_tomb_key, can_reemit_comment)
        LEFT JOIN LATERAL (
          SELECT cm.*
          FROM ludy_kernel.conversation_message cm
          WHERE cm.org_id = ${ctx.orgId}::uuid
            AND cm.channel_connection_id = ${connectionId}::uuid
            AND cm.external_message_id = r.msg_id
          UNION ALL
          SELECT cm.*
          FROM ludy_kernel.conversation_message cm
          WHERE r.is_removed
            AND cm.org_id = ${ctx.orgId}::uuid
            AND cm.channel_connection_id = ${connectionId}::uuid
            AND pg_catalog.cardinality(cm.external_message_ids) > 0
            AND cm.external_message_ids @> ARRAY[r.msg_id]::text[]
            AND cm.external_message_id IS DISTINCT FROM r.msg_id
          LIMIT 1
        ) m ON true
        LEFT JOIN ludy_kernel.conversation_identity i
          ON i.org_id = m.org_id AND i.id = m.author_identity_id
        LEFT JOIN ludy_kernel.conversation c
          ON c.org_id = m.org_id AND c.id = m.conversation_id
        LEFT JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = c.org_id AND ci.id = c.identity_id
      )
      SELECT idx, msg_id, msg_row_id, author_ext_id, needs_lock, missing_ignored
      FROM classified
      WHERE needs_lock OR missing_ignored`.execute(ctx.trx);
    for (const r of needRows.rows) {
      if (r.needs_lock) {
        needLockSet.add(r.idx);
        if (r.msg_row_id) {
          priorExistingMsgIds.add(r.msg_id);
          existingMsgRowIds.push(r.msg_row_id);
          if (r.author_ext_id) extraAuthorExtIds.push(r.author_ext_id);
        } else {
          newMsgSet.add(r.idx);
        }
      } else if (r.missing_ignored) {
        missingIgnoredSet.add(r.idx);
      }
    }
  }
  const lockEntries = eligibleEvents.filter(({ eventIdx }) => needLockSet.has(eventIdx));
  // Acquire all customer advisory locks (including stored authors on edits/hiddenOnly/advanceObserved whose webhook omitted from.id)
  // upfront in deterministic sorted order before locking any conversation or message row.
  for (const { event } of lockEntries) {
    if (TOMBSTONE_KEY_RE.test(event.contact.id)) extraK1Locks.push(event.contact.id);
    else hashTargets.add(event.contact.id);
  }
  for (const authorExtId of extraAuthorExtIds) {
    if (TOMBSTONE_KEY_RE.test(authorExtId)) extraK1Locks.push(authorExtId);
    else hashTargets.add(authorExtId);
  }
  const batchContactIds = [...hashTargets];
  const tombstoneKeyByContact = new Map<string, string>();
  if (batchContactIds.length > 0 || extraK1Locks.length > 0) {
    if (batchContactIds.length > 0) {
      const hashedBatch = await sql<{ u: string; h: string }>`
        SELECT u, 'erased:' || ludy_kernel.conversation_identity_hash(${connection.provider}, u) AS h
        FROM pg_catalog.unnest(${batchContactIds}::text[]) AS t(u)`.execute(ctx.trx);
      for (const row of hashedBatch.rows) tombstoneKeyByContact.set(row.u, row.h);
    }
    if (newMsgSet.size > 0) {
      // Acquire the org-level routing advisory lock once before locking customer keys or conversation rows,
      // and only when the batch carries at least one new message (duplicate redeliveries take zero locks).
      await lockOrgRoutingIfEnabled(ctx);
    }
    await lockCustomerKeys(ctx, connection.provider, [...batchContactIds, ...tombstoneKeyByContact.values(), ...extraK1Locks]);
    // Pre-lock existing batch conversations only for new (not yet stored) messages in deterministic id order in a single batch query.
    const directKeys = new Set<string>();
    const directKinds: string[] = [];
    const directThreads: string[] = [];
    const threadsParentIds: string[] = [];
    const emailRefKeys = new Set<string>();
    const emailRefContacts: string[] = [];
    const emailRefIds: string[] = [];
    const sesRefKeys = new Set<string>();
    const sesRefContacts: string[] = [];
    const sesRefIds: string[] = [];
    const addDirectPair = (kind: string, extId: string) => {
      const k = `${kind}\0${extId}`;
      if (directKeys.has(k)) return;
      directKeys.add(k);
      directKinds.push(kind);
      directThreads.push(extId);
    };
    for (const { event, eventIdx } of lockEntries) {
      if (!newMsgSet.has(eventIdx)) continue;
      if (event.kind === 'email') {
        addDirectPair('email', event.messageId);
        if (event.verified === true && event.refs && event.refs.length > 0) {
          for (const ref of event.refs) {
            const rk = `${event.contact.id}\0${ref}`;
            if (!emailRefKeys.has(rk)) {
              emailRefKeys.add(rk);
              emailRefContacts.push(event.contact.id);
              emailRefIds.push(ref);
            }
          }
          for (const sesId of sesProviderIdsFromRefs(event.refs)) {
            const sk = `${event.contact.id}\0${sesId}`;
            if (!sesRefKeys.has(sk)) {
              sesRefKeys.add(sk);
              sesRefContacts.push(event.contact.id);
              sesRefIds.push(sesId);
            }
          }
        }
      } else {
        addDirectPair(event.kind, event.threadId);
        if (connection.provider === 'threads' && event.kind === 'comment_thread' && event.threadId !== event.messageId) {
          threadsParentIds.push(event.threadId);
        }
      }
    }
    const uniqueThreadsParentIds = [...new Set(threadsParentIds)];
    if (directThreads.length > 0 || uniqueThreadsParentIds.length > 0 || emailRefIds.length > 0 || sesRefIds.length > 0) {
      await sql`
        WITH target_convs AS (
          SELECT c.id
          FROM ludy_kernel.conversation c
          JOIN ROWS FROM (pg_catalog.unnest(${directKinds}::text[]), pg_catalog.unnest(${directThreads}::text[])) AS t(kind, external_thread_id)
            ON c.kind = t.kind AND c.external_thread_id = t.external_thread_id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.channel_connection_id = ${connectionId}::uuid
            AND ${directThreads.length > 0}
          UNION
          SELECT m.conversation_id AS id
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c
            ON c.org_id = m.org_id AND c.id = m.conversation_id AND c.kind = 'comment_thread'
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.channel_connection_id = ${connectionId}::uuid
            AND ${uniqueThreadsParentIds.length > 0}
            AND m.external_message_id IS NOT NULL
            AND m.external_message_id = ANY(${uniqueThreadsParentIds}::text[])
          UNION
          SELECT m.conversation_id AS id
          FROM ROWS FROM (pg_catalog.unnest(${emailRefContacts}::text[]), pg_catalog.unnest(${emailRefIds}::text[])) AS r(contact_id, ref_id)
          JOIN ludy_kernel.conversation_message m
            ON m.org_id = ${ctx.orgId}::uuid
           AND m.channel_connection_id = ${connectionId}::uuid
           AND m.external_message_id = r.ref_id
          JOIN ludy_kernel.conversation c
            ON c.org_id = m.org_id AND c.id = m.conversation_id AND c.kind = 'email'
          JOIN ludy_kernel.conversation_identity i
            ON i.org_id = c.org_id AND i.id = c.identity_id AND i.external_user_id = r.contact_id
          WHERE ${emailRefIds.length > 0}
          UNION
          SELECT m.conversation_id AS id
          FROM ROWS FROM (pg_catalog.unnest(${sesRefContacts}::text[]), pg_catalog.unnest(${sesRefIds}::text[])) AS r(contact_id, ses_id)
          JOIN ludy_kernel.mail_message mm
            ON mm.org_id = ${ctx.orgId}::uuid
           AND mm.provider = 'ses'
           AND mm.source = 'kernel.conversation.reply'
           AND mm.provider_message_id = r.ses_id
          JOIN ludy_kernel.conversation_message m
            ON m.org_id = mm.org_id AND m.id = mm.source_id AND m.channel_connection_id = ${connectionId}::uuid
          JOIN ludy_kernel.conversation c
            ON c.org_id = m.org_id AND c.id = m.conversation_id AND c.kind = 'email'
          JOIN ludy_kernel.conversation_identity i
            ON i.org_id = c.org_id AND i.id = c.identity_id AND i.external_user_id = r.contact_id
          WHERE ${sesRefIds.length > 0}
          UNION
          SELECT c.id
          FROM ROWS FROM (pg_catalog.unnest(${emailRefContacts}::text[]), pg_catalog.unnest(${emailRefIds}::text[])) AS r(contact_id, ref_id)
          JOIN ludy_kernel.mail_message mm
            ON mm.org_id = ${ctx.orgId}::uuid
           AND mm.stream = 'marketing'
           AND mm.source = 'email.campaign'
           AND mm.source_id IS NOT NULL
           AND pg_catalog.lower(mm.message_id_header) = pg_catalog.lower(r.ref_id)
           AND mm.to_hash = ludy_kernel.mail_address_hash(r.contact_id)
          JOIN ludy_kernel.conversation c
            ON c.org_id = mm.org_id
           AND c.channel_connection_id = ${connectionId}::uuid
           AND c.kind = 'email'
           AND c.external_thread_id = mm.message_id_header
          WHERE ${emailRefIds.length > 0}
          UNION
          SELECT c.id
          FROM ROWS FROM (pg_catalog.unnest(${sesRefContacts}::text[]), pg_catalog.unnest(${sesRefIds}::text[])) AS r(contact_id, ses_id)
          JOIN ludy_kernel.mail_message mm
            ON mm.org_id = ${ctx.orgId}::uuid
           AND mm.stream = 'marketing'
           AND mm.source = 'email.campaign'
           AND mm.source_id IS NOT NULL
           AND mm.provider = 'ses'
           AND mm.provider_message_id = r.ses_id
           AND mm.to_hash = ludy_kernel.mail_address_hash(r.contact_id)
          JOIN ludy_kernel.conversation c
            ON c.org_id = mm.org_id
           AND c.channel_connection_id = ${connectionId}::uuid
           AND c.kind = 'email'
           AND c.external_thread_id = mm.message_id_header
          WHERE ${sesRefIds.length > 0}
        )
        SELECT c.id
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.id IN (SELECT id FROM target_convs)
        ORDER BY c.id
        FOR UPDATE OF c`.execute(ctx.trx);
    }
  }
  // Pre-lock existing mutating messages in unified id order after conversation locks so concurrent hide/edit/removal batches never invert row locks.
  if (existingMsgRowIds.length > 0) {
    const uniqueMsgRowIds = [...new Set(existingMsgRowIds)];
    await sql`
      SELECT m.id
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY(${uniqueMsgRowIds}::uuid[])
      ORDER BY m.id
      FOR UPDATE OF m`.execute(ctx.trx);
  }
  const mutatingMsgIdsSeen = new Set<string>();
  const bundleScrubQueue: BundleScrubQueue = {
    removedMessageIds: [],
    removedConversationIds: [],
    editedMessageIds: [],
    editedConversationIds: [],
    supersededMessageIds: [],
    supersededCutoffByConv: new Map(),
  };
  for (let eventIdx = 0; eventIdx < events.length; eventIdx++) {
    const { event, eventNanos } = events[eventIdx]!;
    if (isEventBlocked(event, eventNanos)) {
      out.ignored++;
      continue;
    }
    if (preloadedHandledSet.has(eventIdx)) {
      const matched = preloadedRows.get(event.messageId);
      if (event.hiddenOnly && (!matched || matched.length === 0)) {
        out.ignored++;
        continue;
      }
      if (event.hidden !== undefined && observedTs !== null && matched) {
        for (const r of matched) {
          if (r.platform_removed_at !== null || r.direction !== 'in') continue;
          const storedObservedNanos = rowTsNanos(r.hide_observed_at_iso, r.hide_observed_at);
          const settledNanos = rowTsNanos(r.hide_settled_at_iso, r.hide_settled_at);
          if (
            (storedObservedNanos === null || observedTs.nanos > storedObservedNanos) &&
            (settledNanos === null || observedTs.nanos > settledNanos)
          ) {
            (event.hidden ? advanceObservedTrue : advanceObservedFalse).push({ id: r.id, event });
          }
        }
      }
      out.duplicates++;
      continue;
    }
    // Unchanged duplicate redelivery or missing hiddenOnly/tombstone notice confirmed by the batch SQL check (and not touched by an earlier
    // event in this same batch): count directly without per-row body reads, advisory locks, or resurrection risk if erased mid-batch.
    if (eligibleEventIdxSet.has(eventIdx) && !needLockSet.has(eventIdx) && !mutatingMsgIdsSeen.has(event.messageId)) {
      if (missingIgnoredSet.has(eventIdx)) out.ignored++;
      else out.duplicates++;
      continue;
    }
    if (needLockSet.has(eventIdx)) mutatingMsgIdsSeen.add(event.messageId);
    const result = await ingestEvent(ctx, connectionId, connection.provider, accountScope, event.replyWindowHours ?? rules.windowHours, event, reserved, awayCandidates, faqCandidates, commentAutoCandidates, tombstoneKeyByContact, priorExistingMsgIds, observedTs, receivedTs, observedInBatch, bundleScrubQueue);
    if (result === 'deferred') out.deferred = (out.deferred ?? 0) + 1;
    else out[result]++;
  }
  if (observedTs !== null) {
    for (const [hiddenFlag, entries] of [
      [false, advanceObservedFalse],
      [true, advanceObservedTrue],
    ] as const) {
      if (entries.length === 0) continue;
      const ids = [...new Set(entries.map((entry) => entry.id))];
      const updated = await sql<{ id: string }>`
        UPDATE ludy_kernel.conversation_message
        SET hide_observed_at = ${observedTs.iso}::timestamptz
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ANY (${ids}::uuid[])
          AND NOT hide_uncertain
          AND hide_request IS NULL
          AND NOT hide_contradicted
          AND (hidden_at IS NOT NULL) = ${hiddenFlag}::boolean
          AND (hide_observed_at IS NULL OR hide_observed_at < ${observedTs.iso}::timestamptz)
          AND (hide_settled_at IS NULL OR hide_settled_at < ${observedTs.iso}::timestamptz)
        RETURNING id`.execute(ctx.trx);
      const updatedIds = new Set(updated.rows.map((r) => r.id));
      for (const entry of entries) {
        if (updatedIds.has(entry.id)) continue;
        out.duplicates--;
        const result = await ingestEvent(ctx, connectionId, connection.provider, accountScope, entry.event.replyWindowHours ?? rules.windowHours, entry.event, reserved, awayCandidates, faqCandidates, commentAutoCandidates, tombstoneKeyByContact, priorExistingMsgIds, observedTs, receivedTs, observedInBatch, bundleScrubQueue);
        if (result === 'deferred') out.deferred = (out.deferred ?? 0) + 1;
        else out[result]++;
      }
    }
  }
  if (
    bundleScrubQueue.removedMessageIds.length > 0 ||
    bundleScrubQueue.editedMessageIds.length > 0 ||
    bundleScrubQueue.supersededCutoffByConv.size > 0
  ) {
    // Acquire crm.dy_bundle_conv locks across ALL affected conversations in sorted order before locking any dy_action_bundle row.
    await acquireDyBundleConvLocks(ctx, [
      ...bundleScrubQueue.removedConversationIds,
      ...bundleScrubQueue.editedConversationIds,
      ...bundleScrubQueue.supersededCutoffByConv.keys(),
    ]);
    if (bundleScrubQueue.removedMessageIds.length > 0) {
      await scrubRemovedInboundBundles(ctx, {
        messageIds: bundleScrubQueue.removedMessageIds,
        conversationIds: bundleScrubQueue.removedConversationIds,
      });
    }
    if (bundleScrubQueue.editedMessageIds.length > 0) {
      await scrubRemovedInboundBundles(ctx, {
        messageIds: bundleScrubQueue.editedMessageIds,
        conversationIds: bundleScrubQueue.editedConversationIds,
        mode: 'edited',
      });
    }
    if (bundleScrubQueue.supersededCutoffByConv.size > 0) {
      await scrubSupersededInboundBundles(ctx, {
        cutoffByConversation: bundleScrubQueue.supersededCutoffByConv,
        excludingMessageIds: bundleScrubQueue.supersededMessageIds,
      });
    }
  }
  // The audit row holds counts only: the reserved keys are the worker's to write and are never recorded.
  const merged = mergesOfIngest.get(ctx);
  const mergedConversations = merged?.map((m) => ({ source: m.sourceConversationId, target: m.targetConversationId, message_count: m.messageCount, note_count: m.noteCount }));
  ctx.audit({ connection_id: connectionId, ...out, ...(mergedConversations ? { merged_conversations: mergedConversations } : {}) });
  const editedCommentMessageIds = new Set(
    commentAutoCandidates.filter((c) => c.edited).map((c) => c.inboundMessageId),
  );
  const finalizedCommentAutoCandidates =
    editedCommentMessageIds.size > 0
      ? commentAutoCandidates.map((c) => {
          if (!editedCommentMessageIds.has(c.inboundMessageId)) return c;
          const { expectedBodySha256: _drop, ...rest } = c;
          return { ...rest, edited: true };
        })
      : commentAutoCandidates;
  return {
    ...out,
    ...(reserved.length > 0 ? { images: reserved } : {}),
    ...(awayCandidates.length > 0 ? { awayReplyCandidates: awayCandidates } : {}),
    ...(faqCandidates.length > 0 ? { faqReplyCandidates: faqCandidates } : {}),
    ...(finalizedCommentAutoCandidates.length > 0 ? { commentAutoCandidates: finalizedCommentAutoCandidates } : {}),
  };
}

// The org's email connection (#2439): one, made when the first customer mail arrives, so an org that never gets mail has none. It has no
// account behind it, so it carries no credential; the member named is the org's creator, as the connection needs one.
async function emailConnectionId(ctx: CommandContext): Promise<string> {
  const find = () =>
    ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', EMAIL_PROVIDER)
      .where('status', '<>', 'revoked')
      .orderBy('connected_at')
      .limit(1)
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('created_by').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
  await ctx.trx
    .insertInto('ludy_kernel.channel_connection')
    .values({ org_id: ctx.orgId, provider: EMAIL_PROVIDER, external_account_id: 'inbox', display_name: 'Email', status: 'active', connected_by: org.created_by, connected_at: ctx.now, updated_at: ctx.now })
    .onConflict((oc) => oc.columns(['org_id', 'provider', 'external_account_id']).where('status', '<>', 'revoked').doNothing())
    .execute();
  const made = await find();
  if (!made) throw new DomainError('EMAIL_CONNECTION', 409, 'Không mở được kênh email');
  return made.id;
}

// The org's conversation address (#2439, security review of #2528): its own token, issued the first time an owner or admin opens the Inbox (a later call
// returns the same one) and rotated by the owner (kernel.conversation.address_rotate). The definer checks the role again.
export const conversationAddressIssue = defineCommand({
  name: 'kernel.conversation.address_issue',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx): Promise<{ issued: boolean }> => {
    requireUser(ctx);
    const { rows } = await sql<{ token: string | null }>`SELECT ludy_kernel.conversation_address_issue() AS token`.execute(ctx.trx);
    if (!rows[0]?.token) throw new DomainError('INTERNAL', 500, 'Không tạo được địa chỉ email của Hộp thư');
    return { issued: true };
  },
});

// The org's bio inquiry connection (#6828): one virtual direct channel made when the first visitor inquiry arrives
// from the org's public link-in-bio page. Carries no platform credential.
async function bioInquiryConnectionId(ctx: CommandContext): Promise<string> {
  const find = () =>
    ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', BIO_INQUIRY_PROVIDER)
      .where('status', '<>', 'revoked')
      .orderBy('connected_at')
      .limit(1)
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('created_by').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
  await ctx.trx
    .insertInto('ludy_kernel.channel_connection')
    .values({ org_id: ctx.orgId, provider: BIO_INQUIRY_PROVIDER, external_account_id: 'bio', display_name: 'Trang giới thiệu', status: 'active', connected_by: org.created_by, connected_at: ctx.now, updated_at: ctx.now })
    .onConflict((oc) => oc.columns(['org_id', 'provider', 'external_account_id']).where('status', '<>', 'revoked').doNothing())
    .execute();
  const made = await find();
  if (!made) throw new DomainError('BIO_INQUIRY_CONNECTION', 409, 'Không mở được kênh liên hệ từ trang bio');
  return made.id;
}

// A public bio page inquiry the worker claimed (#6828): lands in Hop thu as a direct conversation so Dy wakes via
// engage.conversation_new (or a person answers by hand with AI off), and links conversation_id back to bio_inquiry.
export const conversationBioInquiryIngest = defineCommand({
  name: 'kernel.conversation.bio_inquiry_ingest',
  input: zConversationBioInquiryIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationIngested & { conversationId: string | null; partyId: string | null }> => {
    requireSystem(ctx);
    const connectionId = await bioInquiryConnectionId(ctx);
    const contactId = phoneKey(input.phone) ?? input.phone.trim();
    const threadId = `bio:${input.inquiryId}`;
    const messageId = `bio-msg:${input.inquiryId}`;
    const text = `Họ tên: ${input.name}\nSố điện thoại: ${input.phone}\n\n${input.message}`;
    const result = await ingestEvents(ctx, connectionId, [
      {
        kind: 'direct',
        threadId,
        messageId,
        direction: 'in',
        contact: { id: contactId, name: input.name },
        text,
        at: input.consentedAt,
      },
    ]);
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'attribution'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    const bioUtm = sanitizePublicUtmPayload(input);
    if (conv && conv.attribution === null && hasAnyPublicUtm(bioUtm)) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({ attribution: JSON.stringify(bioUtm), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conv.id)
        .execute();
    }
    ctx.audit({ inquiry_id: input.inquiryId, page_id: input.pageId, consent_version: input.consentVersion, stored: result.stored });
    return { ...result, conversationId: conv?.id ?? null, partyId: conv?.party_id ?? null };
  },
});

async function webInquiryConnectionId(ctx: CommandContext): Promise<string> {
  const find = () =>
    ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', WEB_INQUIRY_PROVIDER)
      .where('status', '<>', 'revoked')
      .orderBy('connected_at')
      .limit(1)
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('created_by').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
  await ctx.trx
    .insertInto('ludy_kernel.channel_connection')
    .values({
      org_id: ctx.orgId,
      provider: WEB_INQUIRY_PROVIDER,
      external_account_id: 'help_center',
      display_name: 'Trung tâm trợ giúp',
      status: 'active',
      connected_by: org.created_by,
      connected_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'provider', 'external_account_id']).where('status', '<>', 'revoked').doNothing(),
    )
    .execute();
  const made = await find();
  if (!made) throw new DomainError('WEB_INQUIRY_CONNECTION', 409, 'Không mở được kênh liên hệ từ Trung tâm trợ giúp');
  return made.id;
}

// A public Help Center contact inquiry the worker claimed (#13308): lands in Hop thu as a direct conversation
// with sender_unverified = true and party_id = NULL so Dy wakes via engage.conversation_new (or staff follow up by hand).
export const conversationWebInquiryIngest = defineCommand({
  name: 'kernel.conversation.web_inquiry_ingest',
  input: zConversationWebInquiryIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationIngested & { conversationId: string | null; partyId: string | null }> => {
    requireSystem(ctx);
    const connectionId = await webInquiryConnectionId(ctx);
    const emailClean = input.email?.trim().toLowerCase() ?? '';
    const phoneClean = input.phone?.trim() ?? '';
    const emailIdentityId = emailClean
      ? emailClean.length <= 200
        ? emailClean
        : `email:${createHash('sha256').update(emailClean).digest('hex')}`
      : null;
    const contactId =
      (phoneClean ? phoneKey(phoneClean) ?? phoneClean : null) ??
      emailIdentityId ??
      `web_inquiry:${input.inquiryId}`;
    const threadId = `web_inquiry:${input.inquiryId}`;
    const messageId = `web-inquiry-msg:${input.inquiryId}`;
    const contactLines = [`Họ tên: ${input.name}`];
    if (emailClean) contactLines.push(`Email: ${emailClean}`);
    if (phoneClean) contactLines.push(`Số điện thoại: ${phoneClean}`);
    const text = `${contactLines.join('\n')}\n\n${input.message}`;
    const result = await ingestEvents(ctx, connectionId, [
      {
        kind: 'direct',
        threadId,
        messageId,
        direction: 'in',
        contact: { id: contactId, name: input.name },
        text,
        at: input.consentedAt,
      },
    ]);
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    ctx.audit({ inquiry_id: input.inquiryId, consent_version: input.consentVersion, stored: result.stored });
    return { ...result, conversationId: conv?.id ?? null, partyId: conv?.party_id ?? null };
  },
});

// A public website live chat message the worker claimed (#12307, Wave E5): lands in Hop thu as a direct conversation
// with sender_unverified = true so Dy can triage (intent labels, contact match suggestions, reply/order draft proposals
// for human approval) and human agents can answer back to the visitor widget without any external platform queue.
export const conversationWebChatIngest = defineCommand({
  name: 'kernel.conversation.web_chat_ingest',
  input: zConversationWebChatIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationIngested & { conversationId: string | null; partyId: string | null; createdConversation: boolean }> => {
    requireSystem(ctx);
    const widget = await ctx.trx
      .selectFrom('ludy_kernel.web_chat_widget')
      .select('enabled')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.widgetId)
      .executeTakeFirst();
    if (!widget?.enabled) {
      throw new DomainError('WEB_CHAT_DISABLED', 409, 'Khung chat trực tuyến website đã tắt');
    }
    const connectionId = await webChatConnectionId(ctx);
    const threadId = `web_chat:${input.sessionId}`;
    const existingConv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    const createdConversation = !existingConv;
    const messageId = `wc-msg:${input.clientMessageId}`;
    const contactLines: string[] = [];
    if (input.visitorName) contactLines.push(`Họ tên: ${input.visitorName}`);
    if (input.visitorPhone) contactLines.push(`Số điện thoại: ${input.visitorPhone}`);
    if (input.visitorEmail) contactLines.push(`Email: ${input.visitorEmail}`);
    const text = contactLines.length > 0 ? `${contactLines.join('\n')}\n\n${input.message}` : input.message;
    const result = await ingestEvents(ctx, connectionId, [
      {
        kind: 'direct',
        threadId,
        messageId,
        direction: 'in',
        contact: { id: threadId, name: input.visitorName ?? 'Khách website' },
        text,
        at: input.sentAt,
      },
    ]);
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'attribution'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    const webChatUtm = sanitizePublicUtmPayload(input);
    const hasIncomingAnyUtm = hasAnyPublicUtm(webChatUtm);
    const hasExplicitIncomingUtm = Boolean(
      webChatUtm.utmSource ||
        webChatUtm.utmMedium ||
        webChatUtm.utmCampaign ||
        webChatUtm.utmContent ||
        (webChatUtm.clickId && webChatUtm.clickIdKind),
    );
    const sameUtm = (a: ReturnType<typeof sanitizePublicUtmPayload>, b: ReturnType<typeof sanitizePublicUtmPayload>): boolean =>
      a.utmSource === b.utmSource &&
      a.utmMedium === b.utmMedium &&
      a.utmCampaign === b.utmCampaign &&
      a.utmContent === b.utmContent &&
      a.referrerHost === b.referrerHost &&
      (a.clickId ?? null) === (b.clickId ?? null) &&
      (a.clickIdKind ?? null) === (b.clickIdKind ?? null);
    if (conv && hasIncomingAnyUtm) {
      let existingObj: Record<string, unknown> | null = null;
      if (conv.attribution) {
        if (typeof conv.attribution === 'string') {
          try {
            const parsed: unknown = JSON.parse(conv.attribution);
            if (parsed && typeof parsed === 'object') existingObj = parsed as Record<string, unknown>;
          } catch {
            existingObj = null;
          }
        } else if (typeof conv.attribution === 'object') {
          existingObj = conv.attribution as Record<string, unknown>;
        }
      }
      if (!existingObj) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation')
          .set({ attribution: JSON.stringify(webChatUtm), updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', conv.id)
          .execute();
      } else {
        const existingFirst = sanitizePublicUtmPayload(existingObj);
        const existingFirstHasExplicit = Boolean(
          existingFirst.utmSource ||
            existingFirst.utmMedium ||
            existingFirst.utmCampaign ||
            existingFirst.utmContent,
        );
        const rawLast = existingObj.last;
        const existingLast =
          rawLast && typeof rawLast === 'object'
            ? sanitizePublicUtmPayload(rawLast as Record<string, unknown>)
            : existingFirst;
        const existingLastHasExplicit = Boolean(
          existingLast.utmSource ||
            existingLast.utmMedium ||
            existingLast.utmCampaign ||
            existingLast.utmContent,
        );
        if (!existingFirstHasExplicit && hasExplicitIncomingUtm) {
          await ctx.trx
            .updateTable('ludy_kernel.conversation')
            .set({ attribution: JSON.stringify(webChatUtm), updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', conv.id)
            .execute();
        } else if (
          !sameUtm(existingLast, webChatUtm) &&
          (hasExplicitIncomingUtm || !existingLastHasExplicit)
        ) {
          const nextPayload = sameUtm(existingFirst, webChatUtm)
            ? existingFirst
            : { ...existingFirst, last: webChatUtm };
          await ctx.trx
            .updateTable('ludy_kernel.conversation')
            .set({ attribution: JSON.stringify(nextPayload), updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', conv.id)
            .execute();
        }
      }
    }
    ctx.audit({
      widget_id: input.widgetId,
      session_id: input.sessionId,
      client_message_id: input.clientMessageId,
      source_kind: input.sourceKind,
      consent_version: input.consentVersion ?? null,
      message_length: input.message.length,
      stored: result.stored,
    });
    return { ...result, conversationId: conv?.id ?? null, partyId: conv?.party_id ?? null, createdConversation };
  },
});

// The org's virtual campaign landing page channel (#12123): made on first public form submission. Carries no credential.
async function landingPageConnectionId(ctx: CommandContext): Promise<string> {
  const find = () =>
    ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', LANDING_PAGE_PROVIDER)
      .where('status', '<>', 'revoked')
      .orderBy('connected_at')
      .limit(1)
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('created_by').where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
  await ctx.trx
    .insertInto('ludy_kernel.channel_connection')
    .values({
      org_id: ctx.orgId,
      provider: LANDING_PAGE_PROVIDER,
      external_account_id: 'landing_page',
      display_name: 'Trang đích thu lead',
      status: 'active',
      connected_by: org.created_by,
      connected_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'provider', 'external_account_id']).where('status', '<>', 'revoked').doNothing())
    .execute();
  const made = await find();
  if (!made) throw new DomainError('LANDING_PAGE_CONNECTION', 409, 'Không mở được kênh nhận lead từ trang đích');
  return made.id;
}

// Public campaign landing page lead submission claimed by the worker (#12123):
// - Idempotent per (org, submissionId) via advisory lock and external_thread_id = 'lp:<submissionId>'.
// - Deterministically matches an existing CRM contact (party) by normalized phone_key or email, or creates a new person
//   party (`source_trust: 'external'`), works 100% with AI off.
// - Creates a read-only `lead` conversation (`sender_unverified = true`) so Dy wakes via engage.lead_new.
// - Stores form answers and UTM attribution as one tainted inbound message; zero visitor PII reaches audit_event.
export const conversationLandingPageLeadIngest = defineCommand({
  name: 'kernel.conversation.landing_page_lead_ingest',
  input: zConversationLandingPageLeadIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationLeadIngested> => {
    requireSystem(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.conversation.lp:${ctx.orgId}:${input.submissionId}`}, 0))`.execute(ctx.trx);
    const connectionId = await landingPageConnectionId(ctx);
    const threadId = `lp:${input.submissionId}`;
    const messageId = `lp-msg:${input.submissionId}`;

    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'lead_form_name'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('kind', '=', 'lead')
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    if (existing) {
      return {
        stored: 0,
        duplicates: 1,
        conversationId: existing.id,
        partyId: existing.party_id,
        partyCreated: false,
        formName: existing.lead_form_name,
      };
    }

    const cleanName = input.name?.trim() || null;
    const cleanPhone = input.phone?.trim() || null;
    const cleanEmail = input.email?.trim().toLowerCase() || null;
    const cleanCompany = input.company?.trim() || null;
    const cleanNote = input.note?.trim() || null;
    const pKey = cleanPhone ? phoneKey(cleanPhone) : null;

    let partyId: string | null = null;
    let partyCreated = false;
    if (pKey) {
      const byPhone = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`ludy_kernel.phone_key(phone) = ${pKey}`)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (byPhone) partyId = byPhone.id;
    }
    if (!partyId && cleanEmail) {
      const byEmail = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(email)) = ${cleanEmail}`)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (byEmail) partyId = byEmail.id;
    }
    if (!partyId) {
      const partyName = (cleanName ?? cleanPhone ?? cleanEmail ?? 'Khách từ trang đích').slice(0, 200);
      const createdParty = await createPartyAs(
        ctx,
        {
          kind: 'person',
          name: partyName,
          phone: cleanPhone,
          email: cleanEmail,
          taxCode: null,
          address: null,
          jobTitle: null,
          website: null,
        },
        'external',
      );
      partyId = createdParty.partyId;
      partyCreated = true;
    }

    const accountScope = 'landing_page';
    const displayName = cleanName ? cleanName.slice(0, 200) : null;
    await ctx.trx
      .insertInto('ludy_kernel.conversation_identity')
      .values({
        org_id: ctx.orgId,
        provider: LANDING_PAGE_PROVIDER,
        account_scope: accountScope,
        external_user_id: threadId,
        display_name: displayName,
        party_id: partyId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({
          party_id: partyId,
          ...(displayName ? { display_name: displayName } : {}),
          updated_at: ctx.now,
        }),
      )
      .execute();
    const identity = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', LANDING_PAGE_PROVIDER)
      .where('account_scope', '=', accountScope)
      .where('external_user_id', '=', threadId)
      .executeTakeFirstOrThrow();

    const sentAt = new Date(input.consentedAt);
    const safeSentAt = Number.isFinite(sentAt.getTime()) ? sentAt : ctx.now;
    const formName = input.pageTitle.trim().slice(0, 300);
    const adName = (input.utmCampaign?.trim() || input.sourceTag?.trim() || input.slug).slice(0, 300);

    // Acquire the org-level routing advisory lock before inserting/locking the new lead conversation row.
    await lockOrgRoutingIfEnabled(ctx);
    const lpUtm = sanitizePublicUtmPayload(input);
    const lpAttributionJson = hasAnyPublicUtm(lpUtm) ? JSON.stringify(lpUtm) : null;
    const conversation = await ctx.trx
      .insertInto('ludy_kernel.conversation')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: connectionId,
        kind: 'lead',
        external_thread_id: threadId,
        external_post_id: null,
        identity_id: identity.id,
        party_id: partyId,
        subject: null,
        sender_unverified: true,
        referral_ad_id: null,
        lead_form_name: formName,
        lead_ad_name: adName,
        lead_form_id: input.slug.slice(0, 64),
        attribution: lpAttributionJson,
        status: 'new',
        last_seq: 1,
        last_inbound_at: safeSentAt,
        last_message_at: safeSentAt,
        reply_window_until: null,
        opened_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const bodyLines: string[] = [`Trang đích: ${formName} (/p/${input.slug})`];
    if (cleanName) bodyLines.push(`Họ tên: ${cleanName}`);
    if (cleanPhone) bodyLines.push(`Số điện thoại: ${cleanPhone}`);
    if (cleanEmail) bodyLines.push(`Email: ${cleanEmail}`);
    if (cleanCompany) bodyLines.push(`Công ty: ${cleanCompany}`);
    if (cleanNote) bodyLines.push(`Ghi chú: ${cleanNote}`);
    if (input.promoCode) bodyLines.push(`Mã ưu đãi: ${input.promoCode}`);
    const utmParts = [
      input.utmSource ? `utm_source=${input.utmSource}` : null,
      input.utmMedium ? `utm_medium=${input.utmMedium}` : null,
      input.utmCampaign ? `utm_campaign=${input.utmCampaign}` : null,
      input.utmContent ? `utm_content=${input.utmContent}` : null,
      input.utmTerm ? `utm_term=${input.utmTerm}` : null,
      input.referrerHost ? `referrer=${input.referrerHost}` : null,
    ].filter((part): part is string => part !== null);
    if (utmParts.length > 0) bodyLines.push(`Nguồn: ${utmParts.join(' · ')}`);

    const leadBody = bodyLines.join('\n').slice(0, 20_000);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        channel_connection_id: connectionId,
        kind: 'lead',
        seq: 1,
        direction: 'in',
        external_message_id: messageId,
        sent_at: safeSentAt,
        received_at: ctx.now,
        author_kind: 'contact',
        body: leadBody,
        author_identity_id: identity.id,
        send_state: null,
        tainted: true,
        email_refs: [],
        sender_verified: null,
      })
      .execute();

    const routedLead = await autoAssignInboundConversation(ctx, {
      conversationId: conversation.id,
      channelProvider: LANDING_PAGE_PROVIDER,
      channelConnectionId: connectionId,
      conversationKind: 'lead',
      inboundText: leadBody,
      currentAssigneeUserId: null,
      assignmentManual: false,
    });
    await routeNewConversation(ctx, conversation.id, routedLead.assigneeUserId, 1);

    ctx.audit({
      submission_id: input.submissionId,
      page_id: input.pageId,
      conversation_id: conversation.id,
      party_id: partyId,
      party_created: partyCreated,
      consent_version: input.consentVersion,
      email_marketing_consent: input.emailMarketingConsent,
      promo_code_id: input.promoCodeId ?? null,
      stored: 1,
    });
    return {
      stored: 1,
      duplicates: 0,
      conversationId: conversation.id,
      partyId,
      partyCreated,
      formName,
    };
  },
});

// Checks whether a Meta Lead Ads leadgenId has already been ingested on this Page connection (#8175), so duplicate
// webhook deliveries skip calling the Graph API. System-only, returns ids/formName only (zero lead answers).
export const conversationLeadExists = defineQuery({
  name: 'kernel.conversation.lead_exists',
  input: zConversationLeadExists,
  access: 'system',
  handler: async (ctx, input): Promise<{ exists: boolean; conversationId: string | null; partyId: string | null; formName: string | null; leadsAllowed: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới chạy được việc này');
    const connection = await connectionOf(ctx, input.connectionId, false);
    const granted = connection ? new Set(connection.scopes.map((s) => s.toLowerCase())) : null;
    const leadsAllowed = granted !== null && (granted.size === 0 || granted.has('leads_retrieval'));
    const threadId = `lead:${input.leadgenId}`;
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'lead_form_name'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', input.connectionId)
      .where('kind', '=', 'lead')
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    if (!existing) return { exists: false, conversationId: null, partyId: null, formName: null, leadsAllowed };
    return { exists: true, conversationId: existing.id, partyId: existing.party_id, formName: existing.lead_form_name, leadsAllowed };
  },
});

// Ingests one Meta Lead Ads submission into Hộp thư as a read-only `lead` conversation (#8175):
// - Deduplicates strictly by leadgenId (at-least-once safe, advisory-locked per org+leadgenId).
// - Marks `sender_unverified = true` so a lead form can never spoof a verified quote-acceptance citation.
// - Deterministically matches an existing contact (`party`) by normalized phone_key or email, or creates a new person
//   party (`source_trust: 'external'`), and links it to the thread. All deterministic, works with AI off.
// - Stores form answers as one inbound tainted message; zero answer text or PII reaches audit_event.
export const conversationLeadIngest = defineCommand({
  name: 'kernel.conversation.lead_ingest',
  input: zConversationLeadIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationLeadIngested> => {
    requireSystem(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.conversation.lead:${ctx.orgId}:${input.leadgenId}`}, 0))`.execute(ctx.trx);
    const connection = await connectionOf(ctx, input.connectionId, true);
    if (!connection || connection.status !== 'active' || connection.provider !== 'facebook_page') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh Facebook này không còn hoạt động');
    }
    const grantedScopes = new Set(connection.scopes.map((s) => s.toLowerCase()));
    // Reject Lead Ads ingestion when a Facebook Page opted out of inbox/lead scopes (#13678).
    // Empty scopes preserve backward compatibility with legacy test rows created without explicit scopes.
    if (grantedScopes.size > 0 && !grantedScopes.has('leads_retrieval')) {
      throw new DomainError('CHANNEL_SCOPE_MISSING', 409, 'Trang Facebook chưa cấp quyền nhận khách hàng tiềm năng (leads_retrieval)');
    }
    const threadId = `lead:${input.leadgenId}`;
    const messageId = `lead:${input.leadgenId}`;
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'lead_form_name'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', input.connectionId)
      .where('kind', '=', 'lead')
      .where('external_thread_id', '=', threadId)
      .executeTakeFirst();
    if (existing) {
      return {
        stored: 0,
        duplicates: 1,
        conversationId: existing.id,
        partyId: existing.party_id,
        partyCreated: false,
        formName: existing.lead_form_name,
      };
    }
    const dupMsg = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('conversation_id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', input.connectionId)
      .where('external_message_id', '=', messageId)
      .executeTakeFirst();
    if (dupMsg) {
      const conv = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'party_id', 'lead_form_name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', dupMsg.conversation_id)
        .executeTakeFirst();
      return {
        stored: 0,
        duplicates: 1,
        conversationId: conv?.id ?? dupMsg.conversation_id,
        partyId: conv?.party_id ?? null,
        partyCreated: false,
        formName: conv?.lead_form_name ?? null,
      };
    }

    const contact = extractLeadContact(input.fields);
    const pKey = contact.phone ? phoneKey(contact.phone) : null;
    const eKey = contact.email ? contact.email.trim().toLowerCase() : null;

    let partyId: string | null = null;
    let partyCreated = false;
    if (pKey) {
      const byPhone = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`ludy_kernel.phone_key(phone) = ${pKey}`)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (byPhone) partyId = byPhone.id;
    }
    if (!partyId && eKey) {
      const byEmail = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(email)) = ${eKey}`)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (byEmail) partyId = byEmail.id;
    }
    if (!partyId) {
      const partyName = (contact.name ?? contact.phone ?? contact.email ?? LEAD_CONTACT_DEFAULT_NAME).slice(0, 200);
      const createdParty = await createPartyAs(
        ctx,
        {
          kind: 'person',
          name: partyName,
          phone: contact.phone,
          email: contact.email,
          taxCode: null,
          address: null,
          jobTitle: null,
          website: null,
        },
        'external',
      );
      partyId = createdParty.partyId;
      partyCreated = true;
    }

    const accountScope = conversationAccountScope(connection.provider, connection);
    const displayName = contact.name ? contact.name.slice(0, 200) : null;
    await ctx.trx
      .insertInto('ludy_kernel.conversation_identity')
      .values({
        org_id: ctx.orgId,
        provider: connection.provider,
        account_scope: accountScope,
        external_user_id: threadId,
        display_name: displayName,
        party_id: partyId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({
          party_id: partyId,
          ...(displayName ? { display_name: displayName } : {}),
          updated_at: ctx.now,
        }),
      )
      .execute();
    const identity = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', connection.provider)
      .where('account_scope', '=', accountScope)
      .where('external_user_id', '=', threadId)
      .executeTakeFirstOrThrow();

    const sentAt = new Date(input.createdAt);
    const safeSentAt = Number.isFinite(sentAt.getTime()) ? sentAt : ctx.now;
    const formName = input.formName?.trim() ? input.formName.trim().slice(0, 300) : null;
    const adName = input.adName?.trim() ? input.adName.trim().slice(0, 300) : null;
    const formId = input.formId ?? null;
    const adId = input.adId ?? null;

    // Acquire the org-level routing advisory lock before inserting/locking the new lead conversation row.
    await lockOrgRoutingIfEnabled(ctx);
    const conversation = await ctx.trx
      .insertInto('ludy_kernel.conversation')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: input.connectionId,
        kind: 'lead',
        external_thread_id: threadId,
        external_post_id: null,
        identity_id: identity.id,
        party_id: partyId,
        subject: null,
        sender_unverified: true,
        referral_ad_id: adId,
        lead_form_name: formName,
        lead_ad_name: adName,
        lead_form_id: formId,
        status: 'new',
        last_seq: 1,
        last_inbound_at: safeSentAt,
        last_message_at: safeSentAt,
        reply_window_until: null,
        opened_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const leadBody = formatLeadBody(input.fields);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        channel_connection_id: input.connectionId,
        kind: 'lead',
        seq: 1,
        direction: 'in',
        external_message_id: messageId,
        sent_at: safeSentAt,
        received_at: ctx.now,
        author_kind: 'contact',
        body: leadBody,
        author_identity_id: identity.id,
        send_state: null,
        tainted: true,
        email_refs: [],
        sender_verified: null,
      })
      .execute();

    const routedLead = await autoAssignInboundConversation(ctx, {
      conversationId: conversation.id,
      channelProvider: connection.provider,
      channelConnectionId: input.connectionId,
      conversationKind: 'lead',
      inboundText: leadBody,
      currentAssigneeUserId: null,
      assignmentManual: false,
    });
    // lead_ingest is webhook-only (never historical backfill) and strictly deduplicated per leadgen_id,
    // so every newly created lead routes a notification even if Meta delayed webhook delivery past NEW_NOTICE_AGE_MS.
    await routeNewConversation(ctx, conversation.id, routedLead.assigneeUserId, 1);

    ctx.audit({
      connection_id: input.connectionId,
      conversation_id: conversation.id,
      party_id: partyId,
      party_created: partyCreated,
      stored: 1,
    });
    return {
      stored: 1,
      duplicates: 0,
      conversationId: conversation.id,
      partyId,
      partyCreated,
      formName,
    };
  },
});

// A customer mail the worker parsed (#2439): the same intake as a platform's notice, for the org's email connection, which is made if it is the
// first mail. The org is the worker's, found from the stored address. Idempotent: a redelivered Message-ID changes nothing.
export const conversationEmailIngest = defineCommand({
  name: 'kernel.conversation.email_ingest',
  input: zConversationEmailIngest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationIngested> => {
    requireSystem(ctx);
    const result = await ingestEvents(ctx, await emailConnectionId(ctx), input.events);
    // What the org used of its daily limit of customer mail: a mail kept counts, a redelivery counts nothing; the invoice reader's limit is its own.
    // Skipped when the worker already reserved the metric under a per-org lock via kernel.usage.reserve (#7271).
    if (result.stored > 0 && !input.conversationEmailReserved) {
      await ctx.trx.insertInto('ludy_kernel.org_usage').values({ org_id: ctx.orgId, metric: 'conversation_emails', amount: String(result.stored) }).execute();
    }
    // The bytes of the images a new mail reserved count against the org's day of attachment bytes (#2758): a published address must not fill the store.
    const imageBytes = result.stored > 0 ? input.events.reduce((sum, event) => sum + (event.mailImageBytes ?? 0), 0) : 0;
    if (imageBytes > 0 && !input.attachmentBytesReserved) {
      await ctx.trx.insertInto('ludy_kernel.org_usage').values({ org_id: ctx.orgId, metric: 'attachment_bytes', amount: String(imageBytes) }).execute();
    }
    return result;
  },
});

// The drafts in play of a thread go stale and drop their text: what they answered has changed or gone (CV8, #2310).
async function staleDrafts(ctx: CommandContext, conversationId: string | readonly string[]): Promise<void> {
  const ids = typeof conversationId === 'string' ? [conversationId] : [...conversationId];
  if (ids.length === 0) return;
  await ctx.trx
    .updateTable('ludy_kernel.conversation_draft')
    .set({ state: 'stale', body: null, decided_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', 'in', ids)
    .where('state', 'in', ['requested', 'live'])
    .execute();
}

// The pending rows of a message's images (CV5c, #2357), each with a blob key of its own reserved now. An image is named by the platform's address
// (`source_url`) or, where its bytes need the connection's token, by a provider-scoped reference (`source_ref`, #3131): one of the two, both personal data
// in the same life (cleared when the bytes are stored, deleted at six days).
async function addAttachments(ctx: CommandContext, messageId: string, connectionId: string, kind: ConversationKind, attachments: ReadonlyArray<ConversationEventAttachment>): Promise<void> {
  await ctx.trx
    .insertInto('ludy_kernel.conversation_attachment')
    .values(
      attachments.map((a, index) => ({
        org_id: ctx.orgId,
        message_id: messageId,
        channel_connection_id: connectionId,
        kind,
        media_kind: a.kind,
        file_name: a.fileName ?? null,
        duration_seconds: a.durationSeconds ?? null,
        source_url: 'url' in a ? a.url : null,
        source_ref: 'mediaRef' in a ? a.mediaRef : null,
        storage_key: conversationKey(ctx.orgId, newConversationBlobId()),
        created_at: new Date(ctx.now.getTime() + index),
      })),
    )
    .execute();
}

// Acquires customer advisory locks in deterministic lexicographical order in a single round-trip so batch ingest and erasure never deadlock.
// Scoped to (orgId, provider, key) without account_scope so erasing a legacy unscoped ('') identity still serializes with scoped ingests.
async function lockCustomerKeys(ctx: CommandContext, provider: string, keys: readonly string[]): Promise<void> {
  const sorted = [...new Set(keys)].sort();
  if (sorted.length === 0) return;
  const prefix = `crove.conversation.customer:${ctx.orgId}:${provider}:`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${prefix} || s.k, 0))
    FROM (
      SELECT t.k
      FROM pg_catalog.unnest(${sorted}::text[]) WITH ORDINALITY AS t(k, ord)
      ORDER BY t.ord
      OFFSET 0
    ) s`.execute(ctx.trx);
}

// Acquires identity-id advisory locks in deterministic sorted order before row locks so roles that cannot read conversation_identity via RLS
// (such as desk.agent in reply_privately) still serialize cleanly with conversationEraseContact.
async function lockIdentityIds(ctx: CommandContext, ids: readonly string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  if (sorted.length === 0) return;
  const prefix = `ludy.conversation.identity:${ctx.orgId}:`;
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${prefix} || s.id, 0))
    FROM (
      SELECT t.id
      FROM pg_catalog.unnest(${sorted}::text[]) WITH ORDINALITY AS t(id, ord)
      ORDER BY t.ord
      OFFSET 0
    ) s`.execute(ctx.trx);
}

// The thread an email joins (#2439): the one that holds a Message-ID the mail names in In-Reply-To or References, within this org and this
// channel only, so an id that points at another org's conversation finds nothing and opens a thread of its own. A mail that names none opens a
// thread whose id is its own Message-ID. The subject never joins threads: a wrong merge would show one customer another's mail.
// Threads nests replies to any depth, and a reply names its direct parent, not the top-level reply that opens the thread (#3133): when that parent is a
// message already stored on this connection (the profile's own answer, or a customer's reply that came first), the new reply joins its thread. A parent
// not stored (the top-level reply, or an ancestor outside what was read) leaves the event's own thread id.
async function nestedThreadId(ctx: CommandContext, connectionId: string, provider: string, event: ConversationEvent): Promise<string> {
  if (provider !== 'threads' || event.kind !== 'comment_thread' || event.threadId === event.messageId) return event.threadId;
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message as m')
    .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
    .select('c.external_thread_id')
    .where('m.org_id', '=', ctx.orgId)
    .where('m.channel_connection_id', '=', connectionId)
    .where('m.external_message_id', '=', event.threadId)
    .where('c.kind', '=', 'comment_thread')
    .executeTakeFirst();
  return row?.external_thread_id ?? event.threadId;
}

// What a merge did, for the audit row: ids and counts only, never a word of a message or a note.
interface ConversationMergeDone {
  sourceConversationId: string;
  targetConversationId: string;
  messageCount: number;
  noteCount: number;
}
// The merges one ingest made, so its single audit row names them (a notice can carry several events, and each may fold a thread).
const mergesOfIngest = new WeakMap<object, ConversationMergeDone[]>();

// Folds thread `sourceId` into thread `targetId` of the same connection and kind (#3139), under the threads' row locks, and removes the source. Nothing is
// lost and nothing is repeated:
// - messages keep their rows (so attachments, hides and drafts' basis stay attached) and take the seq numbers after the target's last, in their own order:
//   the (conversation, seq) key stays unique, and a member's read mark on the target keeps its meaning;
// - a member who had read the whole target gets a mark that covers as much of the source as they had read; one who had not keeps theirs, so the merged
//   messages show as unread for them (an unread mark is never invented away);
// - notes follow their thread; private-reply threads that pointed at the source point at the target; the thread's contact (identity) stays the target's,
//   and the assignee comes from the target, else from the source; the party (and party_linked_by) comes from the target, or from the source only when both
//   threads share the same non-null verified identity (cross-identity or unverified merges never inherit a customer link or escalate party_linked_by to 'person');
//   the status is the more urgent of the two (a resolved target is reopened only by a customer's message newer than its resolution); the target's draft goes stale,
//   since the thread has new messages the draft did not answer;
// - the source's own drafts (a decided draft holds lengths only) and its typing marks go with it; its contact identity stays, and stays the author of its messages
//   (the thread's own contact is the target's).
// A source that is already gone is not an error (a replay). Not for a pair of threads of other connections or kinds, and not for a thread with itself;
// `samePost` (the manual command) also asks both to be under the same post, which the intake leaves to the platform's own ids.
// Resolves the merged thread's customer link and provenance (#8309): the merged thread keeps target's identity,
// so source's customer link may be inherited (or promote a matching grant link to 'person') only when both
// threads share the same non-null verified identity. Every other cross-identity or unverified case fails closed.
function resolveMergedConversationParty(
  target: Pick<ConversationRow, 'identity_id' | 'sender_unverified' | 'party_id' | 'party_linked_by'>,
  source: Pick<ConversationRow, 'identity_id' | 'sender_unverified' | 'party_id' | 'party_linked_by'>,
): { partyId: string | null; partyLinkedBy: ConversationRow['party_linked_by'] } {
  const sameIdentity =
    target.identity_id !== null &&
    source.identity_id === target.identity_id &&
    !target.sender_unverified &&
    !source.sender_unverified;
  if (target.party_id !== null) {
    const promoted = sameIdentity && source.party_id === target.party_id && source.party_linked_by === 'person';
    return {
      partyId: target.party_id,
      partyLinkedBy: target.party_linked_by === 'person' || promoted ? 'person' : 'grant',
    };
  }
  if (!sameIdentity || source.party_id === null) {
    return { partyId: null, partyLinkedBy: null };
  }
  return {
    partyId: source.party_id,
    partyLinkedBy: source.party_linked_by === 'person' ? 'person' : 'grant',
  };
}

async function mergeConversationInto(ctx: CommandContext, sourceId: string, targetId: string, samePost = false): Promise<ConversationMergeDone | null> {
  if (sourceId === targetId) throw new DomainError('CONVERSATION_MERGE_INVALID', 400, 'Không gộp một hội thoại với chính nó');
  // Both rows in id order, so two merges of the same pair never wait for each other crosswise.
  const locked = (await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(CONVERSATION_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', [sourceId, targetId])
    .orderBy('id')
    .forUpdate()
    .execute()) as ConversationRow[];
  const target = locked.find((c) => c.id === targetId);
  if (!target) throw notFound();
  const source = locked.find((c) => c.id === sourceId);
  if (!source) return null;
  // Only public comment threads fold: a direct or email thread carries a subject, an intent and a reply window that a merge does not reconcile.
  if (source.kind !== 'comment_thread' || source.channel_connection_id !== target.channel_connection_id || source.kind !== target.kind) {
    throw new DomainError('CONVERSATION_MERGE_INVALID', 400, 'Chỉ gộp được hai chuỗi bình luận cùng kênh');
  }
  if (samePost && (source.external_post_id === null || source.external_post_id !== target.external_post_id)) {
    throw new DomainError('CONVERSATION_MERGE_INVALID', 400, 'Chỉ gộp được hai chuỗi bình luận dưới cùng một bài');
  }
  const offset = target.last_seq;

  const moved = await ctx.trx
    .updateTable('ludy_kernel.conversation_message')
    .set({ conversation_id: target.id, seq: sql<number>`seq + ${offset}` })
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', source.id)
    .returning('id')
    .execute();
  const notes = await ctx.trx
    .updateTable('ludy_kernel.conversation_note')
    .set({ conversation_id: target.id })
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', source.id)
    .returning('id')
    .execute();
  // A member who read the whole target now has read as many of the moved messages as they had read of the source.
  await sql`
    UPDATE ludy_kernel.conversation_read t
    SET last_read_seq = ${offset}::integer + LEAST(
          COALESCE((SELECT s.last_read_seq FROM ludy_kernel.conversation_read s
                    WHERE s.org_id = t.org_id AND s.conversation_id = ${source.id}::uuid AND s.user_id = t.user_id), 0),
          ${source.last_seq}::integer),
        updated_at = ${ctx.now}::timestamptz
    WHERE t.org_id = ${ctx.orgId}::uuid AND t.conversation_id = ${target.id}::uuid AND t.last_read_seq >= ${offset}::integer`.execute(ctx.trx);
  await ctx.trx.updateTable('ludy_kernel.conversation').set({ parent_conversation_id: target.id }).where('org_id', '=', ctx.orgId).where('parent_conversation_id', '=', source.id).executeTakeFirst();

  const newer = (a: Date | null, b: Date | null): Date | null => (a && b ? (a.getTime() >= b.getTime() ? a : b) : (a ?? b));
  const rank = { new: 2, pending: 1, resolved: 0 } as const;
  let status: ConversationStatus = rank[source.status] > rank[target.status] ? source.status : target.status;
  if (target.status === 'resolved' && status !== 'resolved') {
    // A resolved thread comes back only for a customer's message dated after it was resolved, as in the intake.
    const resolvedAt = target.resolved_at;
    const fresh = resolvedAt
      ? await ctx.trx
          .selectFrom('ludy_kernel.conversation_message')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('conversation_id', '=', target.id)
          .where('seq', '>', offset)
          .where('direction', '=', 'in')
          .where('sent_at', '>', resolvedAt)
          .limit(1)
          .executeTakeFirst()
      : undefined;
    if (!fresh) status = 'resolved';
  }
  const mergedParty = resolveMergedConversationParty(target, source);
  await ctx.trx
    .updateTable('ludy_kernel.conversation')
    .set({
      last_seq: offset + source.last_seq,
      last_message_at: newer(target.last_message_at, source.last_message_at),
      last_inbound_at: newer(target.last_inbound_at, source.last_inbound_at),
      party_id: mergedParty.partyId,
      party_linked_by: mergedParty.partyLinkedBy,
      assignee_user_id: target.assignee_user_id ?? source.assignee_user_id,
      assignment_manual: target.assignment_manual || source.assignment_manual,
      status,
      ...(status === 'resolved' ? {} : { resolved_at: null, resolved_by: null }),
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', target.id)
    .executeTakeFirst();
  await staleDrafts(ctx, [target.id, source.id]);

  // Repoint FAQ auto-reply hits and suggestion source links to the target thread before deleting source
  // so merged conversations preserve cooldown/24h caps and erasure linkage (#12306).
  await ctx.trx
    .updateTable('ludy_kernel.conversation_faq_hit')
    .set({ conversation_id: target.id })
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', source.id)
    .execute();
  await sql`
    UPDATE ludy_kernel.conversation_faq_suggestion
    SET source_conversation_ids = pg_catalog.array_replace(source_conversation_ids, ${source.id}::uuid, ${target.id}::uuid),
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND ${source.id}::uuid = ANY(source_conversation_ids)`.execute(ctx.trx);
  await sql`
    UPDATE ludy_kernel.conversation_comment_suggestion
    SET source_conversation_ids = pg_catalog.array_replace(source_conversation_ids, ${source.id}::uuid, ${target.id}::uuid),
        updated_at = ${ctx.now}
    WHERE org_id = ${ctx.orgId}::uuid
      AND ${source.id}::uuid = ANY(source_conversation_ids)`.execute(ctx.trx);
  await ctx.trx
    .updateTable('ludy_kernel.conversation_comment_log')
    .set({ dm_conversation_id: target.id, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('dm_conversation_id', '=', source.id)
    .execute();

  // Nothing may be left on the source: removing it would delete what stayed (the foreign keys cascade).
  const left = await ctx.trx.selectFrom('ludy_kernel.conversation_message').select('id').where('org_id', '=', ctx.orgId).where('conversation_id', '=', source.id).limit(1).executeTakeFirst();
  if (left) throw new DomainError('CONVERSATION_MERGE_INCOMPLETE', 409, 'Hội thoại gốc vẫn còn tin nhắn, không xóa được');
  await ctx.trx.deleteFrom('ludy_kernel.conversation').where('org_id', '=', ctx.orgId).where('id', '=', source.id).execute();
  return { sourceConversationId: source.id, targetConversationId: target.id, messageCount: moved.length, noteCount: notes.length };
}

// Threads (#3139): a reply names its direct parent, and a reply whose parent has not been stored opens a thread named by that parent's id. When the parent
// is stored later (a lost notice, or notices that arrive out of order), the thread it opened is folded into the one the parent joined.
async function foldThreadsOpenedByMessage(ctx: CommandContext, connectionId: string, provider: string, event: ConversationEvent, landedIn: string): Promise<boolean> {
  if (provider !== 'threads' || event.kind !== 'comment_thread') return false;
  const opened = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .where('kind', '=', 'comment_thread')
    .where('external_thread_id', '=', event.messageId)
    .where('id', '!=', landedIn)
    .executeTakeFirst();
  if (!opened) return false;
  const done = await mergeConversationInto(ctx, opened.id, landedIn);
  if (!done) return false;
  const list = mergesOfIngest.get(ctx) ?? [];
  list.push(done);
  mergesOfIngest.set(ctx, list);
  return true;
}

const SES_REWRITTEN_MESSAGE_ID = /^<([^<>\s@]+)@(?:[a-z0-9-]+\.)?amazonses\.com>$/i;

// Exported for the meetings module (#6102): a customer's reply to a follow-up mail names the SES form of our Message-ID in its References, and the follow-up's `mail_message` holds the provider's id.
export function sesProviderIdsFromRefs(refs: readonly string[]): string[] {
  const ids: string[] = [];
  for (const ref of refs) {
    const match = SES_REWRITTEN_MESSAGE_ID.exec(ref);
    if (match?.[1]) ids.push(match[1]);
  }
  return [...new Set(ids)];
}

interface ResolvedEmailThread {
  threadId: string;
  campaignId: string | null;
  campaignMailMessageId: string | null;
}

// Matches a verified inbound email reply's In-Reply-To / References against an outbound marketing campaign send
// addressed to the same sender (to_hash match), supporting both original MIME Message-IDs and SES-rewritten IDs (#9834).
async function matchCampaignReplyMail(
  ctx: CommandContext,
  event: ConversationEvent,
  refs: readonly string[],
): Promise<{ id: string; source_id: string; message_id_header: string } | null> {
  if (event.kind !== 'email' || event.direction !== 'in' || event.verified !== true || refs.length === 0) return null;
  const sender = event.contact.id.trim();
  if (!sender) return null;
  const lowerRefs = [...new Set(refs.map((r) => r.trim().toLowerCase()).filter(Boolean))];
  const sesIds = sesProviderIdsFromRefs(refs);
  if (lowerRefs.length === 0 && sesIds.length === 0) return null;
  const senderHash = await mailAddressHash(ctx, sender);
  if (lowerRefs.length > 0) {
    const { rows } = await sql<{ id: string; source_id: string; message_id_header: string }>`
      SELECT id, source_id, message_id_header
      FROM ludy_kernel.mail_message
      WHERE org_id = ${ctx.orgId}::uuid
        AND stream = 'marketing'
        AND source = 'email.campaign'
        AND source_id IS NOT NULL
        AND to_hash = ${senderHash}
        AND message_id_header IS NOT NULL
        AND pg_catalog.lower(message_id_header) = ANY(${lowerRefs}::text[])
      ORDER BY created_at DESC, id DESC
      LIMIT 1`.execute(ctx.trx);
    if (rows[0]) return rows[0];
  }
  if (sesIds.length > 0) {
    const { rows } = await sql<{ id: string; source_id: string; message_id_header: string }>`
      SELECT id, source_id, message_id_header
      FROM ludy_kernel.mail_message
      WHERE org_id = ${ctx.orgId}::uuid
        AND stream = 'marketing'
        AND source = 'email.campaign'
        AND source_id IS NOT NULL
        AND to_hash = ${senderHash}
        AND provider = 'ses'
        AND provider_message_id IS NOT NULL
        AND provider_message_id = ANY(${sesIds}::text[])
      ORDER BY created_at DESC, id DESC
      LIMIT 1`.execute(ctx.trx);
    if (rows[0]) return rows[0];
  }
  return null;
}

async function resolveEmailThread(ctx: CommandContext, connectionId: string, event: ConversationEvent): Promise<ResolvedEmailThread> {
  const refs = [...new Set(event.refs ?? [])];
  // A sender the receiving server did not vouch for may be anyone writing as the customer: the mail opens a thread of its own.
  if (refs.length === 0 || event.verified !== true) {
    return { threadId: event.messageId, campaignId: null, campaignMailMessageId: null };
  }
  const campaignMail = await matchCampaignReplyMail(ctx, event, refs);
  const campaignAttribution = campaignMail
    ? { campaignId: campaignMail.source_id, campaignMailMessageId: campaignMail.id }
    : { campaignId: null, campaignMailMessageId: null };
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message as m')
    .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
    .innerJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'))
    .select('c.external_thread_id')
    .where('m.org_id', '=', ctx.orgId)
    .where('m.channel_connection_id', '=', connectionId)
    .where('c.kind', '=', 'email')
    // Only the thread's own customer continues it: someone copied on the mail, or who learned a Message-ID, opens a conversation of their own and does not
    // put words in the customer's thread (the answer goes to the customer's address).
    .where('i.external_user_id', '=', event.contact.id)
    .where('m.external_message_id', 'in', refs)
    .orderBy('m.sent_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (row) return { threadId: row.external_thread_id, ...campaignAttribution };

  // Amazon SES replaces our outbound MIME Message-ID header with <providerMessageId@<region>.amazonses.com>;
  // if a client replies carrying only In-Reply-To without earlier References, map back via mail_message.provider_message_id.
  const sesIds = sesProviderIdsFromRefs(refs);
  if (sesIds.length > 0) {
    const sesRow = await ctx.trx
      .selectFrom('ludy_kernel.mail_message as mm')
      .innerJoin('ludy_kernel.conversation_message as m', (join) => join.onRef('m.org_id', '=', 'mm.org_id').onRef('m.id', '=', 'mm.source_id'))
      .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
      .innerJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'))
      .select('c.external_thread_id')
      .where('mm.org_id', '=', ctx.orgId)
      .where('mm.provider', '=', 'ses')
      .where('mm.source', '=', 'kernel.conversation.reply')
      .where('mm.provider_message_id', 'in', sesIds)
      .where('m.channel_connection_id', '=', connectionId)
      .where('c.kind', '=', 'email')
      .where('i.external_user_id', '=', event.contact.id)
      .orderBy('m.sent_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (sesRow) return { threadId: sesRow.external_thread_id, ...campaignAttribution };
  }

  // First or repeated direct reply to a campaign send: key the thread by that per-recipient campaign Message-ID so
  // multiple replies to the same campaign mail join one thread while different recipients never collide.
  if (campaignMail) {
    return {
      threadId: campaignMail.message_id_header,
      campaignId: campaignMail.source_id,
      campaignMailMessageId: campaignMail.id,
    };
  }
  return { threadId: event.messageId, campaignId: null, campaignMailMessageId: null };
}

// A mail's image whose bytes the worker has yet to write: its reserved row and blob key (#2758).
type MailImageSlot = { attachmentId: string; storageKey: string };

// The rows of a mail's images (#2758), reserved with no source address: the worker already holds the bytes, so nothing is fetched. Each has a blob
// key of its own, as for a platform's image, and the worker writes the bytes under it and records them (attachment_record).
async function reserveMailImages(
  ctx: CommandContext,
  messageId: string,
  connectionId: string,
  count: number,
  meta?: ConversationEvent['mailAttachments'],
): Promise<MailImageSlot[]> {
  const rows = await ctx.trx
    .insertInto('ludy_kernel.conversation_attachment')
    .values(
      // Each row is a millisecond after the one before it: the thread and a redelivery order the attachments by created_at, and ids made in one
      // millisecond are not in order.
      Array.from({ length: count }, (_, i) => ({
        org_id: ctx.orgId,
        message_id: messageId,
        channel_connection_id: connectionId,
        kind: 'email' as const,
        media_kind: meta?.[i]?.mediaKind ?? 'image',
        file_name: meta?.[i]?.fileName ?? null,
        duration_seconds: meta?.[i]?.durationSeconds ?? null,
        storage_key: conversationKey(ctx.orgId, newConversationBlobId()),
        created_at: new Date(ctx.now.getTime() + i),
      })),
    )
    .returning(['id', 'storage_key'])
    .execute();
  return rows.map((r) => ({ attachmentId: r.id, storageKey: r.storage_key }));
}

// A status `failed` for a message the org sent through this connection: a `sent` message becomes `failed` with the platform's code, so the person sees it did not
// arrive and may send it again (inside the window). Nothing else changes: a message already failed, one still being sent or left unclear (it holds no platform id
// of the attempt in flight: a retry and a person's "marked sent" clear the id of the attempt before, in reply_settle), and one the platform never named to us
// (written outside Ludy) are left alone, so a late or repeated status of an earlier attempt can neither undo a settled answer nor turn an unclear send back into
// one a button may send again.
// One exception to "left alone": a status for a platform id nobody holds yet while a reply of this connection is being sent and has no id (reply_record has not
// committed the answer's id) is "deferred": the worker keeps the notice and reads it again, by then the id is stored (#3148). Only a send that began in the last
// DELIVERY_FAILED_DEFER_MS counts, measured from when it began (a retry, or a reply that waited in the queue, counts), so a status for a message written outside
// Ludy is ignored at once and a lost send ends in the unclear state the stale sweep gives it. The probe is per connection: while any reply of the connection
// is in flight, an unrelated unmatched status is kept for up to the notice's five claims too, which costs a few reads and, at worst, the dropped-notice alert.
const DELIVERY_FAILED_DEFER_MS = 15 * 60_000;
async function applyDeliveryFailed(ctx: CommandContext, connectionId: string, event: ConversationEvent): Promise<'stored' | 'duplicates' | 'ignored' | 'deferred'> {
  // A reply of this connection whose send began (its external call started) in the last DELIVERY_FAILED_DEFER_MS and holds no platform id yet. Read before the
  // id lookup: a reply_record that commits between the two reads then shows up in the lookup, and one that has not committed shows up here.
  const { rows: probe } = await sql<{ found: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.conversation_message m
      WHERE m.org_id = ${ctx.orgId} AND m.channel_connection_id = ${connectionId} AND m.direction = 'out' AND m.author_kind = 'member'
        AND m.send_state = 'sending' AND m.external_message_id IS NULL
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.external_call c
          WHERE c.org_id = m.org_id AND c.key = 'conversation.reply:' || m.id::text || ':' || m.send_attempt::text
            AND c.state = 'started' AND c.started_at > ${new Date(ctx.now.getTime() - DELIVERY_FAILED_DEFER_MS).toISOString()}::timestamptz
        )
    ) AS found`.execute(ctx.trx);
  const inFlight = probe[0]?.found === true;
  // Primary lookup uses the unique B-tree index conversation_message_external_uq.
  let message = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(['id', 'direction', 'author_kind', 'send_state', 'external_message_ids'])
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .where('external_message_id', '=', event.messageId)
    .forUpdate()
    .executeTakeFirst();
  // Fallback for secondary parts of a multi-part outbound media reply using the partial GIN index (#13812).
  if (!message) {
    message = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'direction', 'author_kind', 'send_state', 'external_message_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where(sql<boolean>`pg_catalog.cardinality(external_message_ids) > 0 AND external_message_ids @> ARRAY[${event.messageId}]::text[]`)
      .forUpdate()
      .executeTakeFirst();
  }
  if (!message) return inFlight ? 'deferred' : 'ignored';
  if (message.direction !== 'out' || message.author_kind !== 'member') return 'ignored';
  if (message.send_state === 'failed') return 'duplicates';
  if (message.send_state !== 'sent') return 'ignored';
  const isMultiPart = message.external_message_ids.length > 1;
  await ctx.trx
    .updateTable('ludy_kernel.conversation_message')
    .set({ send_state: 'failed', send_error_code: isMultiPart ? 'WA_PARTIAL_MEDIA' : (event.deliveryFailed?.code ?? 'FAILED') })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', message.id)
    .execute();
  return 'stored';
}

const TOMBSTONE_KEY_RE = /^erased:k1:[0-9a-f]{64}$/;
const TOMBSTONE_KEY_SQL_RE = '^erased:k1:[0-9a-f]{64}$';

interface ObservedHideRow {
  id: string;
  hidden_at: Date | null;
  hide_request: 'hide' | 'unhide' | null;
  hide_attempt: number;
  hide_uncertain: boolean;
  hide_uncertain_at: Date | null;
  hide_uncertain_at_iso: string | null;
  hide_observed_at: Date | null;
  hide_observed_at_iso: string | null;
  hide_settled_at: Date | null;
  hide_settled_at_iso: string | null;
  hide_requested_at: Date | null;
  hide_requested_at_iso: string | null;
  hide_call_started_at: Date | null;
  hide_call_started_at_iso: string | null;
  hide_settled_call_started_at: Date | null;
  hide_settled_call_started_at_iso: string | null;
  hide_active_calls: string[];
  hide_overlap_attempt: number | null;
}

const OBSERVED_HIDE_COLUMNS = [
  'id',
  'hidden_at',
  'hide_request',
  'hide_attempt',
  'hide_uncertain',
  'hide_uncertain_at',
  'hide_observed_at',
  'hide_settled_at',
  'hide_requested_at',
  'hide_call_started_at',
  'hide_settled_call_started_at',
  'hide_active_calls',
  'hide_overlap_attempt',
] as const;

function utcIsoExpr(col: 'hide_observed_at' | 'hide_settled_at' | 'hide_uncertain_at' | 'hide_requested_at' | 'hide_call_started_at' | 'hide_settled_call_started_at') {
  return sql<string | null>`CASE WHEN ${sql.ref(col)} IS NOT NULL THEN pg_catalog.to_char(${sql.ref(col)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE NULL END`;
}

function dbClockNow() {
  return sql<Date>`pg_catalog.clock_timestamp()`;
}

async function dbClockNowTs(trx: CommandContext['trx']): Promise<TimestampValue> {
  const { rows } = await sql<{ now: string }>`SELECT pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`.execute(trx);
  const iso = rows[0]?.now ?? new Date().toISOString();
  return { iso, nanos: isoToEpochNanos(iso) ?? BigInt(Date.now()) * 1_000_000n };
}

const OBSERVED_HIDE_SELECT = [
  ...OBSERVED_HIDE_COLUMNS,
  utcIsoExpr('hide_observed_at').as('hide_observed_at_iso'),
  utcIsoExpr('hide_settled_at').as('hide_settled_at_iso'),
  utcIsoExpr('hide_uncertain_at').as('hide_uncertain_at_iso'),
  utcIsoExpr('hide_requested_at').as('hide_requested_at_iso'),
  utcIsoExpr('hide_call_started_at').as('hide_call_started_at_iso'),
  utcIsoExpr('hide_settled_call_started_at').as('hide_settled_call_started_at_iso'),
] as const;

const hideCallKey = (messageId: string, attempt: number, seq = 1): string =>
  seq <= 1 ? `conversation.hide:${messageId}:${attempt}` : `conversation.hide:${messageId}:${attempt}:${seq}`;

function callKeyAttempt(messageId: string, callKey: string): number | null {
  const prefix = `conversation.hide:${messageId}:`;
  if (!callKey.startsWith(prefix)) return null;
  const parts = callKey.slice(prefix.length).split(':');
  if (parts.length !== 1 && parts.length !== 2) return null;
  if (!parts.every((p) => /^\d+$/.test(p) && Number(p) >= 1)) return null;
  const attempt = Number(parts[0]);
  return Number.isSafeInteger(attempt) ? attempt : null;
}

// Reconciles the small set of tracked in-flight hide invocation keys against ludy_kernel.external_call via exact
// (org_id, key) lookups on external_call_key_uq, expiring dead 'started' calls past CONVERSATION_CALL_STALE_MS.
// Must run only while the message row is locked (or after locking it) to match hide_* lock order.
async function reconcileActiveHideCalls(
  ctx: CommandContext,
  tracked: readonly string[],
  excludeKey?: string,
  referenceMs?: number,
): Promise<{ remainingActive: string[]; hadOverlap: boolean; expiredUntilMs: number | null }> {
  const candidates = [...new Set(tracked)].filter((k) => k !== excludeKey && !k.startsWith('ambig:') && !k.startsWith('dir:'));
  if (candidates.length === 0) return { remainingActive: [], hadOverlap: false, expiredUntilMs: null };
  const calls = await ctx.trx
    .selectFrom('ludy_kernel.external_call')
    .select(['id', 'key', 'state', 'updated_at', 'error_code'])
    .where('org_id', '=', ctx.orgId)
    .where('key', 'in', candidates)
    .execute();
  const byKey = new Map(calls.map((c) => [c.key, c]));
  const staleCutoffMs = ctx.now.getTime() - CONVERSATION_CALL_STALE_MS;
  const refCutoffMs = Math.min(ctx.now.getTime(), referenceMs ?? ctx.now.getTime()) - CONVERSATION_CALL_STALE_MS;
  const remainingActive: string[] = [];
  const expiredIds: Array<{ id: string; errorCode: string | null }> = [];
  let activeAtReference = false;
  let maxActiveExpiredAtMs: number | null = null;
  for (const key of candidates) {
    const call = byKey.get(key);
    if (!call || call.state !== 'started') continue;
    const wasActiveAtRef = call.updated_at.getTime() > refCutoffMs;
    if (wasActiveAtRef) activeAtReference = true;
    if (call.updated_at.getTime() > staleCutoffMs) {
      remainingActive.push(key);
    } else {
      expiredIds.push({ id: call.id, errorCode: call.error_code });
      if (wasActiveAtRef) {
        const expiredAtMs = call.updated_at.getTime() + CONVERSATION_CALL_STALE_MS;
        if (maxActiveExpiredAtMs === null || expiredAtMs > maxActiveExpiredAtMs) {
          maxActiveExpiredAtMs = expiredAtMs;
        }
      }
    }
  }
  for (const expired of expiredIds) {
    await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set({
        state: 'failed',
        error_kind: 'unknown',
        error_code: expired.errorCode ?? 'WORKER_LOST',
        external_ref: 'worker_lost',
        finished_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', expired.id)
      .where('state', '=', 'started')
      .execute();
  }
  return {
    remainingActive,
    hadOverlap: remainingActive.length > 0 || activeAtReference,
    expiredUntilMs: maxActiveExpiredAtMs,
  };
}

function rowTsNanos(iso: string | null, date: Date | null): bigint | null {
  if (iso) {
    const parsed = isoToEpochNanos(iso);
    if (parsed !== null) return parsed;
  }
  return date ? BigInt(date.getTime()) * 1_000_000n : null;
}

async function syncObservedHideState(
  ctx: CommandContext,
  initialRow: ObservedHideRow,
  observedHidden: boolean,
  observedTs: TimestampValue | null,
  receivedTs: TimestampValue | null,
  observedInBatch: Set<string>,
): Promise<void> {
  const incomingTs = observedTs ?? receivedTs ?? (await dbClockNowTs(ctx.trx));
  const hasTimestamp = observedTs !== null || receivedTs !== null;

  const trySyncOnce = async (row: ObservedHideRow, isLocked: boolean): Promise<'done' | 'retry'> => {
    const hiddenChanged = observedHidden ? row.hidden_at === null : row.hidden_at !== null;
    const storedObservedNanos = rowTsNanos(row.hide_observed_at_iso, row.hide_observed_at);
    // Keep hide_settled_at (local DB commit time of hide_record('done')) for history syncs (observedTs), and keep
    // hide_settled_call_started_at as the webhook watermark once settled (hide_request === null), so pre-call webhook
    // notices processed after hide_record('done') cannot revert a just-completed hide/unhide even if later requests fail.
    const settledAtNanos = rowTsNanos(row.hide_settled_at_iso, row.hide_settled_at);
    const settledCallStartedNanos = rowTsNanos(row.hide_settled_call_started_at_iso, row.hide_settled_call_started_at);
    const settledNanos = observedTs !== null ? settledAtNanos : settledCallStartedNanos;
    const afterObserved =
      storedObservedNanos === null ||
      incomingTs.nanos > storedObservedNanos ||
      (observedInBatch.has(row.id) && incomingTs.nanos >= storedObservedNanos);
    const isNewerObservation = afterObserved && (settledNanos === null || incomingTs.nanos > settledNanos);

    const attemptUpdate = async (
      setHidden: boolean,
      extraSet: { hide_error_code?: null; hide_uncertain?: boolean; hide_uncertain_at?: Date | ReturnType<typeof dbClockNow> | null; hide_overlap_attempt?: null; hide_active_calls?: string[]; hide_contradicted?: boolean; hide_uncheckable?: boolean; hide_recheck_after?: Date | null },
      requirePending: ObservedHideRow['hide_request'],
      requireUncertain: boolean | null,
    ): Promise<'done' | 'retry'> => {
      let q = ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          // Preserve hidden_by when a pending 'hide' request exists so a concurrently arriving visible notice
          // does not erase the requester before hide_record('done') commits hidden_by.
          ...(setHidden ? { hidden_at: observedHidden ? ctx.now : null, ...(observedHidden || requirePending === 'hide' ? {} : { hidden_by: null, auto_hidden_reason: null }) } : {}),
          hide_observed_at: incomingTs.iso,
          ...extraSet,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .where('hide_attempt', '=', row.hide_attempt)
        .where((eb) =>
          row.hide_overlap_attempt === null
            ? eb('hide_overlap_attempt', 'is', null)
            : eb('hide_overlap_attempt', '=', row.hide_overlap_attempt),
        )
        .where((eb) =>
          row.hide_observed_at_iso === null
            ? eb('hide_observed_at', 'is', null)
            : eb('hide_observed_at', '=', sql<Date>`${row.hide_observed_at_iso}::timestamptz`),
        )
        .where((eb) =>
          row.hide_settled_at_iso === null
            ? eb('hide_settled_at', 'is', null)
            : eb('hide_settled_at', '=', sql<Date>`${row.hide_settled_at_iso}::timestamptz`),
        )
        .where((eb) =>
          row.hide_uncertain_at_iso === null
            ? eb('hide_uncertain_at', 'is', null)
            : eb('hide_uncertain_at', '=', sql<Date>`${row.hide_uncertain_at_iso}::timestamptz`),
        )
        .where((eb) =>
          row.hide_call_started_at_iso === null
            ? eb('hide_call_started_at', 'is', null)
            : eb('hide_call_started_at', '=', sql<Date>`${row.hide_call_started_at_iso}::timestamptz`),
        )
        .where((eb) =>
          row.hide_settled_call_started_at_iso === null
            ? eb('hide_settled_call_started_at', 'is', null)
            : eb('hide_settled_call_started_at', '=', sql<Date>`${row.hide_settled_call_started_at_iso}::timestamptz`),
        )
        .where(sql<boolean>`hide_active_calls = ${row.hide_active_calls}::text[]`);
      q = requirePending === null ? q.where('hide_request', 'is', null) : q.where('hide_request', '=', requirePending);
      if (requireUncertain !== null) q = q.where('hide_uncertain', '=', requireUncertain);
      const res = await q.executeTakeFirst();
      if (res.numUpdatedRows === 0n) return 'retry';
      observedInBatch.add(row.id);
      return 'done';
    };

    const inSettledWindow =
      observedTs === null &&
      hiddenChanged &&
      settledCallStartedNanos !== null &&
      settledAtNanos !== null &&
      incomingTs.nanos > settledCallStartedNanos &&
      incomingTs.nanos <= settledAtNanos;
    const settledWindowFields = inSettledWindow
      ? {
          hide_uncertain: true,
          hide_uncertain_at: sql<Date>`GREATEST(pg_catalog.clock_timestamp(), ${incomingTs.iso}::timestamptz)`,
        }
      : {};

    if (row.hide_request !== null) {
      // Record an observed platform state change (or advance hide_observed_at on a timestamped observation) without
      // cancelling the pending hide/unhide request, ignoring snapshots that predate the request or a newer observation.
      const requestedAtNanos = rowTsNanos(row.hide_requested_at_iso, row.hide_requested_at) ?? 0n;
      if (isNewerObservation && (observedTs === null || observedTs.nanos > requestedAtNanos) && (hiddenChanged || hasTimestamp)) {
        const wantHidden = row.hide_request === 'hide';
        const callInFlight = row.hide_active_calls.some((k) => callKeyAttempt(row.id, k) === row.hide_attempt);
        const callStartedNanos = rowTsNanos(row.hide_call_started_at_iso, row.hide_call_started_at);
        const compareTs = observedTs ?? receivedTs;
        const duringCall = callInFlight && callStartedNanos !== null && (compareTs !== null ? compareTs.nanos > callStartedNanos : true);
        const nextContradicted = duringCall ? observedHidden !== wantHidden : undefined;
        return attemptUpdate(
          hiddenChanged,
          {
            ...(nextContradicted !== undefined ? { hide_contradicted: nextContradicted } : {}),
            ...settledWindowFields,
          },
          row.hide_request,
          null,
        );
      }
      return 'done';
    }

    if (!row.hide_uncertain) {
      // Advance hide_observed_at on newer timestamped observations (history sync or webhook notice), even when
      // hidden_at already matches, so a delayed older history sync cannot overwrite current state. If a
      // contradicting webhook arrived between the completed call's start and settlement, flag hide_uncertain.
      if (isNewerObservation && (hiddenChanged || hasTimestamp)) {
        return attemptUpdate(
          hiddenChanged,
          inSettledWindow
            ? { hide_error_code: null, ...settledWindowFields }
            : hiddenChanged
              ? { hide_error_code: null }
              : {},
          null,
          false,
        );
      }
      return 'done';
    }

    const uncertainSinceNanos = rowTsNanos(row.hide_uncertain_at_iso, row.hide_uncertain_at);
    if (observedTs !== null) {
      // A fresh history sync strictly newer than both hide_uncertain_at and hide_observed_at confirms the
      // platform's actual state and clears hide_uncertain, unless an active hide call is still in flight.
      if (uncertainSinceNanos !== null && observedTs.nanos > uncertainSinceNanos && isNewerObservation) {
        // Lock conversation_message before reconciling/expiring external_call rows to keep strict lock order.
        if (row.hide_active_calls.length > 0 && !isLocked) return 'retry';
        const { remainingActive, hadOverlap, expiredUntilMs } = await reconcileActiveHideCalls(
          ctx,
          row.hide_active_calls,
          undefined,
          Number(observedTs.nanos / 1_000_000n),
        );
        const raiseUncertainAt =
          hadOverlap && expiredUntilMs !== null && (uncertainSinceNanos === null || BigInt(expiredUntilMs) * 1_000_000n > uncertainSinceNanos)
            ? { hide_uncertain_at: new Date(expiredUntilMs) }
            : {};
        return attemptUpdate(
          true,
          hadOverlap
            ? { hide_active_calls: remainingActive, ...raiseUncertainAt }
            : { hide_error_code: null, hide_uncertain: false, hide_uncertain_at: null, hide_overlap_attempt: null, hide_active_calls: [], hide_uncheckable: false, hide_recheck_after: null },
          null,
          true,
        );
      }
      return 'done';
    }

    // A webhook notice newer than hide_uncertain_at advances hide_observed_at (and updates hidden_at if it changed)
    // without clearing hide_uncertain (only an authoritative history sync with observedAt clears uncertainty).
    if (receivedTs !== null && isNewerObservation && (uncertainSinceNanos === null || receivedTs.nanos > uncertainSinceNanos)) {
      return attemptUpdate(hiddenChanged, {}, null, true);
    }
    return 'done';
  };

  if ((await trySyncOnce(initialRow, false)) === 'retry') {
    const locked = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(OBSERVED_HIDE_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', initialRow.id)
      .forUpdate()
      .executeTakeFirst();
    if (locked) await trySyncOnce(locked, true);
  }
}

interface BundleScrubQueue {
  removedMessageIds: string[];
  removedConversationIds: string[];
  editedMessageIds: string[];
  editedConversationIds: string[];
  supersededMessageIds: string[];
  supersededCutoffByConv: Map<string, Date | null>;
}

async function ingestEvent(
  ctx: CommandContext,
  connectionId: string,
  provider: string,
  accountScope: string,
  windowHours: number | null,
  original: ConversationEvent,
  reserved: MailImageSlot[],
  awayCandidates: ConversationAwayReplyEnqueue[],
  faqCandidates: ConversationFaqReplyEnqueue[],
  commentAutoCandidates: ConversationCommentAutoCandidate[],
  tombstoneKeyByContact: ReadonlyMap<string, string>,
  priorExistingMsgIds: ReadonlySet<string>,
  observedTs: TimestampValue | null = null,
  receivedTs: TimestampValue | null = null,
  observedInBatch: Set<string> = new Set(),
  bundleScrubQueue?: BundleScrubQueue,
): Promise<'stored' | 'duplicates' | 'ignored' | 'deferred'> {
  // The platform says a message of ours did not reach the customer (WhatsApp's status `failed`, #3131): it only marks the stored outbound message with that
  // platform id, and never makes a message, a thread or an identity.
  if (original.deliveryFailed) return original.direction === 'out' ? applyDeliveryFailed(ctx, connectionId, original) : 'ignored';
  // Keys matching the k1 tombstone format are reserved for local customer-erasure tombstones: never create or update an identity or message from them,
  // though a platform removal notice for an already-stored message still scrubs its body and attachments.
  const isTombstoneContactKey = TOMBSTONE_KEY_RE.test(original.contact.id);
  if (isTombstoneContactKey && !original.removed) return 'ignored';
  let resolvedEmail: ResolvedEmailThread | null = original.kind === 'email' ? await resolveEmailThread(ctx, connectionId, original) : null;
  let event: ConversationEvent =
    resolvedEmail !== null
      ? { ...original, threadId: resolvedEmail.threadId }
      : { ...original, threadId: await nestedThreadId(ctx, connectionId, provider, original) };
  const normalizedAt = normalizeIsoUtc(original.at);
  const sentAtSql = sql<Date>`${normalizedAt}::timestamptz`;
  const existingSelect = [
    ...OBSERVED_HIDE_SELECT,
    'conversation_id',
    'kind',
    'body',
    'direction',
    'sent_at',
    'platform_removed_at',
    'author_identity_id',
    'sender_verified',
    sql<string | null>`(SELECT i.external_user_id FROM ludy_kernel.conversation_identity i WHERE i.org_id = ludy_kernel.conversation_message.org_id AND i.id = ludy_kernel.conversation_message.author_identity_id)`.as('author_external_user_id'),
    sql<string>`pg_catalog.to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US+00:00') || CASE WHEN sent_at < '0001-01-01 00:00:00+00'::timestamptz THEN ' BC' ELSE '' END`.as('sent_at_iso'),
    sql<boolean>`COALESCE((SELECT i.erased_at IS NOT NULL AND (${normalizedAt}::timestamptz <= i.erased_at OR ludy_kernel.conversation_message.sent_at <= i.erased_at) FROM ludy_kernel.conversation_identity i WHERE i.org_id = ludy_kernel.conversation_message.org_id AND i.id = ludy_kernel.conversation_message.author_identity_id), false)`.as('author_erased_blocked'),
  ] as const;
  let existing = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(existingSelect)
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .where('external_message_id', '=', event.messageId)
    .forUpdate()
    .executeTakeFirst();
  // Separate indexed fallback for secondary parts of multi-part outbound replies (#13812, #13889):
  // removals load and lock the full row so body and attachments are scrubbed (including Telegram
  // deleted_business_messages where direction is 'in'), while non-removed outbound echoes dedupe fast.
  if (!existing && event.removed) {
    existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(existingSelect)
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where(sql<boolean>`pg_catalog.cardinality(external_message_ids) > 0 AND external_message_ids @> ARRAY[${event.messageId}]::text[]`)
      .forUpdate()
      .executeTakeFirst();
  } else if (!existing && event.direction === 'out') {
    const secondary = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where(sql<boolean>`pg_catalog.cardinality(external_message_ids) > 0 AND external_message_ids @> ARRAY[${event.messageId}]::text[]`)
      .executeTakeFirst();
    if (secondary) return 'duplicates';
  }
  if (existing) {
    // The platform says it was removed: the body goes (plan section 10), once, even if the author or k1 tombstone carries erased_at.
    if (event.removed && !existing.platform_removed_at) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({ body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      // The images go with the body (their blobs are queued for deletion by the delete trigger).
      await ctx.trx.deleteFrom('ludy_kernel.conversation_attachment').where('org_id', '=', ctx.orgId).where('message_id', '=', existing.id).execute();
      // A draft Vy wrote from what the person has now removed goes stale with its text.
      await staleDrafts(ctx, existing.conversation_id);
      await scrubFaqSuggestionsForConversations(ctx, [existing.conversation_id]);
      await scrubCommentSuggestionsForConversations(ctx, [existing.conversation_id]);
      if (bundleScrubQueue) {
        bundleScrubQueue.removedMessageIds.push(existing.id);
        bundleScrubQueue.removedConversationIds.push(existing.conversation_id);
      } else {
        await scrubRemovedInboundBundles(ctx, {
          messageIds: [existing.id],
          conversationIds: [existing.conversation_id],
        });
      }
    } else if (!event.removed && !existing.platform_removed_at) {
      const willEdit = Boolean(event.edited && existing.direction === 'in' && event.text !== '' && event.text !== existing.body);
      const willSyncHide = Boolean(event.hidden !== undefined && existing.direction === 'in');
      const willAttach = Boolean(existing.direction === 'in' && event.attachments && event.attachments.length > 0);
      const willMailImageSlots = Boolean(event.kind === 'email' && event.mailImages && existing.direction === 'in');
      const maybeReemitCommentCandidate = async (): Promise<void> => {
        if (
          existing.kind !== 'comment_thread' ||
          existing.direction !== 'in' ||
          (provider !== 'facebook_page' && provider !== 'instagram') ||
          event.messageId === '' ||
          event.fromBot === true ||
          event.hiddenOnly === true ||
          event.moderation === true ||
          observedTs !== null ||
          isTombstoneContactKey ||
          existing.author_erased_blocked ||
          (existing.author_external_user_id !== null && TOMBSTONE_KEY_RE.test(existing.author_external_user_id))
        ) {
          return;
        }
        const commentSetting = await ctx.trx
          .selectFrom('ludy_kernel.conversation_setting')
          .select(['comment_auto_hide_phone_enabled', 'comment_auto_dm_enabled'])
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (!commentSetting?.comment_auto_hide_phone_enabled && !commentSetting?.comment_auto_dm_enabled) return;
        const logged = await ctx.trx
          .selectFrom('ludy_kernel.conversation_comment_log')
          .select('action_kind')
          .where('org_id', '=', ctx.orgId)
          .where('comment_external_id', '=', event.messageId)
          .execute();
        const loggedKinds = new Set(logged.map((r) => r.action_kind));
        // Preserve edited semantics on redelivery (and if a late `add` arrives after an edit changed the stored body)
        // so edited comments remain strictly hide-only and never trigger keyword DMs.
        const isEdited = event.edited === true || event.text !== existing.body;
        const needsHide = commentSetting.comment_auto_hide_phone_enabled && !loggedKinds.has('auto_hide');
        const needsDm = commentSetting.comment_auto_dm_enabled && !isEdited && !loggedKinds.has('private_reply');
        if (!needsHide && !needsDm) return;
        commentAutoCandidates.push({
          conversationId: existing.conversation_id,
          inboundMessageId: existing.id,
          connectionId,
          provider,
          commentExternalId: event.messageId,
          identityId: existing.author_identity_id,
          externalUserId: event.contact.id || existing.author_external_user_id || null,
          messageSentAt: existing.sent_at.toISOString(),
          fromBot: false,
          isHistorySync: false,
          removed: false,
          edited: isEdited,
          hiddenOnly: false,
          ...(isEdited ? {} : { expectedBodySha256: createHash('sha256').update(existing.body).digest('hex') }),
        });
      };
      // Fast path for unchanged duplicate redeliveries: zero extra queries inside the channel lock (except FB/IG comments missing an enabled automation log row after a transient retry).
      if (!willEdit && !willSyncHide && !willAttach && !willMailImageSlots) {
        await maybeReemitCommentCandidate();
        return 'duplicates';
      }
      if (isTombstoneContactKey) return 'duplicates';
      // An already-tombstoned k1 author cannot have edits/attachments/mail slots applied even if erased_at was cleared or missing.
      if (existing.author_external_user_id && TOMBSTONE_KEY_RE.test(existing.author_external_user_id)) return 'ignored';
      if (existing.author_erased_blocked) return 'ignored';
      const checkKeys = [original.contact.id];
      const rawTomb = tombstoneKeyByContact.get(original.contact.id);
      if (rawTomb) checkKeys.push(rawTomb);
      const authorExtId = existing.author_external_user_id;
      const missingHashTargets: string[] = [];
      if (!rawTomb) missingHashTargets.push(original.contact.id);
      if (authorExtId && authorExtId !== original.contact.id && !TOMBSTONE_KEY_RE.test(authorExtId)) {
        const authorTomb = tombstoneKeyByContact.get(authorExtId);
        if (authorTomb) checkKeys.push(authorTomb);
        else missingHashTargets.push(authorExtId);
      }
      if (missingHashTargets.length > 0) {
        const hashes = await sql<{ h: string }>`
          SELECT 'erased:' || ludy_kernel.conversation_identity_hash(${provider}, t.u) AS h
          FROM pg_catalog.unnest(${missingHashTargets}::text[]) AS t(u)`.execute(ctx.trx);
        for (const r of hashes.rows) checkKeys.push(r.h);
      }
      if (authorExtId) checkKeys.push(authorExtId);
      // Check both the incoming contact id and the stored author's external_user_id / k1 tombstone (covers platform edits that omit from.id
      // and late edits whose webhook delivery time is after erased_at even though m.sent_at preceded erasure) at full timestamptz precision.
      // Include legacy unscoped ('') tombstones created before account_scope rollout so pre-migration erasures still block replays.
      const tombstoneScopes = accountScope === '' ? [''] : [accountScope, ''];
      const blocked = await ctx.trx
        .selectFrom('ludy_kernel.conversation_identity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', provider)
        .where('account_scope', 'in', tombstoneScopes)
        .where('external_user_id', 'in', [...new Set(checkKeys)])
        .where('erased_at', 'is not', null)
        .where(sql<boolean>`(${normalizedAt}::timestamptz <= erased_at OR ${existing.sent_at_iso}::timestamptz <= erased_at)`)
        .limit(1)
        .executeTakeFirst();
      if (blocked) return 'ignored';
      if (willEdit) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({ body: event.text })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        await staleDrafts(ctx, existing.conversation_id);
        await scrubFaqSuggestionsForConversations(ctx, [existing.conversation_id]);
        await scrubCommentSuggestionsForConversations(ctx, [existing.conversation_id]);
        if (bundleScrubQueue) {
          bundleScrubQueue.editedMessageIds.push(existing.id);
          bundleScrubQueue.editedConversationIds.push(existing.conversation_id);
        } else {
          await scrubRemovedInboundBundles(ctx, {
            messageIds: [existing.id],
            conversationIds: [existing.conversation_id],
            mode: 'edited',
          });
        }
        // Re-evaluate edited FB/IG comments for anti-sniping phone auto-hide only (`edited: true` keeps keyword DM blocked).
        if (
          existing.kind === 'comment_thread' &&
          existing.direction === 'in' &&
          (provider === 'facebook_page' || provider === 'instagram') &&
          event.messageId !== ''
        ) {
          commentAutoCandidates.push({
            conversationId: existing.conversation_id,
            inboundMessageId: existing.id,
            connectionId,
            provider,
            commentExternalId: event.messageId,
            identityId: existing.author_identity_id,
            externalUserId: event.contact.id || existing.author_external_user_id || null,
            messageSentAt: existing.sent_at.toISOString(),
            fromBot: event.fromBot === true,
            isHistorySync: observedTs !== null,
            removed: false,
            edited: true,
            hiddenOnly: event.hiddenOnly === true,
          });
        }
      } else {
        await maybeReemitCommentCandidate();
      }
      if (willSyncHide && event.hidden !== undefined) {
        await syncObservedHideState(ctx, existing, event.hidden, observedTs, receivedTs, observedInBatch);
      }
      if (willAttach && event.attachments) {
        // The message was stored before its notice brought the images (the history read stores the text alone): the images are added once, when
        // the message has none, so a redelivery does not add them again.
        const has = await ctx.trx.selectFrom('ludy_kernel.conversation_attachment').select('id').where('org_id', '=', ctx.orgId).where('message_id', '=', existing.id).limit(1).executeTakeFirst();
        if (!has) await addAttachments(ctx, existing.id, connectionId, event.kind, event.attachments);
      }
    }
    if (isTombstoneContactKey) return 'duplicates';
    // A redelivery of a mail whose worker died before it wrote every image: the rows it reserved are handed out again, so the images are not lost.
    // Only from the sender of the stored message, with the same standing: someone copied on the mail, or who learned its Message-ID, must not fill or
    // take the slots of a customer's message with their own images.
    const sameSender =
      event.kind === 'email' &&
      existing.author_identity_id !== null &&
      existing.sender_verified === (event.verified === true) &&
      (await ctx.trx.selectFrom('ludy_kernel.conversation_identity').select('id').where('org_id', '=', ctx.orgId).where('id', '=', existing.author_identity_id).where('external_user_id', '=', event.contact.id).executeTakeFirst()) !== undefined;
    if (sameSender && event.mailImages && existing.direction === 'in' && !existing.platform_removed_at) {
      const waiting = await ctx.trx
        .selectFrom('ludy_kernel.conversation_attachment')
        .select(['id', 'storage_key'])
        .where('org_id', '=', ctx.orgId)
        .where('message_id', '=', existing.id)
        .where('state', '=', 'pending')
        .where('source_url', 'is', null)
        .where('source_ref', 'is', null)
        .orderBy('created_at')
        .orderBy('id')
        .limit(CONVERSATION_ATTACHMENTS_MAX)
        .execute();
      for (const w of waiting) reserved.push({ attachmentId: w.id, storageKey: w.storage_key });
    }
    return 'duplicates';
  }
  if (isTombstoneContactKey) return 'ignored';
  // If this message existed in needRows at batch start (for example an edit with fallback contact commenter:<threadId>) and was erased
  // before lockCustomerKeys acquired the lock, never fall through to creating a new thread or message under the fallback contact id.
  if (priorExistingMsgIds.has(event.messageId)) return 'ignored';
  if (event.hiddenOnly) return 'ignored';
  // An edit of a Telegram message the core does not hold stores nothing: it would be a message the org never took in (one that came before its account was
  // allowed, or that was purged with its thread), brought back by a replayed or late edit that carries the first date of the message.
  if (event.edited && provider === 'telegram') return 'ignored';
  const tombstoneKey = tombstoneKeyByContact.get(original.contact.id);
  // If a message appeared unchanged before the batch lock step and disappeared mid-batch, retry the transaction with full batch locks
  // instead of acquiring a new customer advisory lock while holding other customers' locks.
  if (!tombstoneKey) {
    throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
  }
  // The thread is found again under the lock: a mail of this customer that was in flight at the same time (the first mail, as this one answers it) has
  // committed by now, and the first lookup may have missed it.
  if (original.kind === 'email') {
    resolvedEmail = await resolveEmailThread(ctx, connectionId, original);
    event = { ...original, threadId: resolvedEmail.threadId };
  } else {
    event = { ...original, threadId: await nestedThreadId(ctx, connectionId, provider, original) };
  }
  // A customer erased at the org's request: nothing of theirs dated at or before the erasure comes back (a replayed body, a redelivery,
  // a removal notice). Compare directly in PostgreSQL timestamptz via conversation_identity_external_scope_uq to preserve sub-millisecond precision.
  // Include legacy unscoped ('') tombstones created before account_scope rollout so pre-migration erasures still block replays.
  const tombstoneScopes = accountScope === '' ? [''] : [accountScope, ''];
  const tomb = await ctx.trx
    .selectFrom('ludy_kernel.conversation_identity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('provider', '=', provider)
    .where('account_scope', 'in', tombstoneScopes)
    .where('external_user_id', 'in', [tombstoneKey, event.contact.id])
    .where('erased_at', 'is not', null)
    .where(sql<boolean>`${normalizedAt}::timestamptz <= erased_at`)
    .limit(1)
    .executeTakeFirst();
  if (tomb) return 'ignored';
  if (event.existingOnly) {
    const existingThread = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('kind', '=', event.kind)
      .where('external_thread_id', '=', event.threadId)
      .forUpdate()
      .executeTakeFirst();
    if (!existingThread) return 'ignored';
  }

  // A removal of a message never seen: a blank tombstone takes the message's id, so the add that arrives later (the platform does not
  // order its notices) finds it and never stores the body.
  if (event.removed) {
    const findThread = async () =>
      (await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(CONVERSATION_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', connectionId)
        .where('kind', '=', event.kind)
        .where('external_thread_id', '=', event.threadId)
        .forUpdate()
        .executeTakeFirst()) as ConversationRow | undefined;
    const who = await ctx.trx
      .insertInto('ludy_kernel.conversation_identity')
      .values({ org_id: ctx.orgId, provider, account_scope: accountScope, external_user_id: event.contact.id, display_name: event.contact.name ?? null, created_at: ctx.now, updated_at: ctx.now })
      .onConflict((oc) => oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({ updated_at: ctx.now }))
      .returning(['id'])
      .executeTakeFirstOrThrow();
    let thread = await findThread();
    if (!thread) {
      // No thread yet: it is made, already resolved (a thread of one removed message needs no answer), so the add that arrives later
      // finds the tombstone and the body is never stored. A later real message reopens it as usual.
      await ctx.trx
        .insertInto('ludy_kernel.conversation')
        .values({
          org_id: ctx.orgId,
          channel_connection_id: connectionId,
          kind: event.kind,
          external_thread_id: event.threadId,
          external_post_id: event.postId ?? null,
          identity_id: who.id,
          status: 'resolved',
          resolved_at: ctx.now,
          opened_at: ctx.now,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id', 'kind', 'external_thread_id']).doNothing())
        .execute();
      thread = await findThread();
    }
    if (!thread) return 'ignored';
    const next = thread.last_seq + 1;
    await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: thread.id,
        channel_connection_id: connectionId,
        kind: event.kind,
        seq: next,
        direction: event.direction,
        external_message_id: event.messageId,
        sent_at: sentAtSql,
        received_at: ctx.now,
        author_kind: event.direction === 'in' ? 'contact' : 'system',
        body: '',
        send_state: event.direction === 'in' ? null : 'sent',
        tainted: event.direction === 'in',
        platform_removed_at: ctx.now,
        author_identity_id: event.direction === 'in' ? who.id : null,
      })
      .execute();
    await ctx.trx.updateTable('ludy_kernel.conversation').set({ last_seq: next, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', thread.id).execute();
    return 'stored';
  }

  // Nobody vouched for who wrote it: an email the receiving server did not vouch for, and every bio page inquiry (#8160), whose phone number and name
  // are whatever the visitor typed. Such a thread takes no party from the identity's other threads and is marked, so a person links it by hand.
  const unverifiedSender =
    (event.kind === 'email' && event.verified !== true) ||
    provider === BIO_INQUIRY_PROVIDER ||
    provider === WEB_INQUIRY_PROVIDER ||
    provider === WEB_CHAT_PROVIDER;
  const identity = await ctx.trx
    .insertInto('ludy_kernel.conversation_identity')
    .values({ org_id: ctx.orgId, provider, account_scope: accountScope, external_user_id: event.contact.id, display_name: event.contact.name ?? null, created_at: ctx.now, updated_at: ctx.now })
    .onConflict((oc) =>
      oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({
        // A name an unverified sender wrote does not replace the one the customer's verified mail gave: the name belongs to the address, which the sender may be forging.
        // A bio page visitor's typed name is the same (#8160): the phone number is typed too, so the name stays on the thread only.
        // An existing row that still carries erased_at must also keep display_name intact for the tombstone guard.
        display_name:
          unverifiedSender
            ? sql<string | null>`ludy_kernel.conversation_identity.display_name`
            : sql<string | null>`CASE WHEN ludy_kernel.conversation_identity.erased_at IS NOT NULL THEN ludy_kernel.conversation_identity.display_name ELSE COALESCE(excluded.display_name, ludy_kernel.conversation_identity.display_name) END`,
        updated_at: ctx.now,
      }),
    )
    .returning(['id'])
    .executeTakeFirstOrThrow();

  const sentAt = new Date(event.at);
  // Before opening a new direct thread on an outbound echo, check whether this echo is the platform's confirmation of an in-flight
  // one-shot private reply (`external_thread_id LIKE 'private:%'`) for this exact customer (`identity_id = identity.id`) whose Graph
  // answer did not reach us. Scoping by `identity_id` prevents an outbound echo to another customer with the same body from settling
  // this private reply and dropping the other customer's echo.
  if (event.direction === 'out' && event.kind === 'direct') {
    const privateConvs = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('kind', '=', 'direct')
      .where('identity_id', '=', identity.id)
      .where('external_thread_id', 'like', 'private:%')
      .execute();
    if (privateConvs.length > 0) {
      const privateOurs = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select(['id', 'send_attempt'])
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', 'in', privateConvs.map((pc) => pc.id))
        .where('direction', '=', 'out')
        .where('send_state', 'in', ['sending', 'unknown'])
        .where('body', '=', event.text)
        .where('external_message_id', 'is', null)
        // Multi-part outbound media replies must wait for reply_record so a text echo cannot mask a partial media failure (#13812).
        .where(sql<boolean>`pg_catalog.cardinality(attachments) = 0`)
        .where('received_at', '<=', new Date(sentAt.getTime() + 5 * 60_000))
        .where('received_at', '>=', new Date(sentAt.getTime() - 24 * HOUR_MS))
        .orderBy('received_at')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst();
      if (privateOurs) {
        const againPrivate = await ctx.trx
          .selectFrom('ludy_kernel.conversation_message')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('channel_connection_id', '=', connectionId)
          .where('external_message_id', '=', event.messageId)
          .executeTakeFirst();
        if (againPrivate) return 'duplicates';
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({ external_message_id: event.messageId, send_state: 'sent', send_error_code: null, sent_at: sentAtSql })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', privateOurs.id)
          .execute();
        await ctx.trx
          .updateTable('ludy_kernel.external_call')
          .set({ state: 'succeeded', finished_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('key', '=', replyCallKey(privateOurs.id, privateOurs.send_attempt))
          .where('state', 'in', ['started', 'ambiguous'])
          .execute();
        await recordReviewAskSentIfNeeded(ctx, privateOurs.id);
        return 'stored';
      }
    }
  }

  // Link a customer's Messenger/Instagram DM answer (and subsequent messages) to their existing private-reply conversation
  // when no separate PSID/IGSID thread exists yet, keeping parent_conversation_id, assignee, and reply history intact.
  if (
    event.kind === 'direct' &&
    !event.threadId.startsWith('private:') &&
    (provider === 'facebook_page' || provider === 'instagram' || provider === 'sandbox')
  ) {
    const existingDirect = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('kind', '=', 'direct')
      .where('external_thread_id', '=', event.threadId)
      .executeTakeFirst();
    if (!existingDirect) {
      const privateThread = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('external_thread_id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', connectionId)
        .where('kind', '=', 'direct')
        .where('identity_id', '=', identity.id)
        .where('external_thread_id', 'like', 'private:%')
        .orderBy(sql`last_message_at DESC NULLS LAST`)
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (privateThread) {
        event = { ...event, threadId: privateThread.external_thread_id };
      }
    }
  }

  // The thread, made on first sight. A person's link of this customer's other threads of the same kind (never of the other kind: a
  // private message's contact is not shown on a public comment) brings its party to the new thread.
  const linked = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(['party_id', 'party_linked_by'])
    .where('org_id', '=', ctx.orgId)
    .where('identity_id', '=', identity.id)
    .where('kind', '=', event.kind)
    .where('party_id', 'is not', null)
    .orderBy('updated_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  const referralAdId = event.direction === 'in' && event.kind === 'direct' ? (event.referralAdId ?? null) : null;
  const marketplaceOrderNo = provider === 'tiktok_shop' && event.kind === 'direct' ? (event.marketplaceOrderNo ?? null) : null;
  const matchedCampaignId = !unverifiedSender && event.kind === 'email' ? (resolvedEmail?.campaignId ?? null) : null;
  const matchedCampaignMailMessageId = matchedCampaignId !== null ? (resolvedEmail?.campaignMailMessageId ?? null) : null;
  await ctx.trx
    .insertInto('ludy_kernel.conversation')
    .values({
      org_id: ctx.orgId,
      channel_connection_id: connectionId,
      kind: event.kind,
      external_thread_id: event.threadId,
      external_post_id: event.postId ?? null,
      identity_id: identity.id,
      party_id: unverifiedSender ? null : (linked?.party_id ?? null),
      // An inherited link keeps who made it (#8188): a link a connected app made does not become a person's by passing to a new thread.
      party_linked_by: unverifiedSender ? null : (linked?.party_linked_by ?? null),
      subject: event.kind === 'email' ? (event.subject ?? null) : null,
      sender_unverified: unverifiedSender,
      referral_ad_id: referralAdId,
      marketplace_order_no: marketplaceOrderNo,
      campaign_id: matchedCampaignId,
      campaign_mail_message_id: matchedCampaignMailMessageId,
      status: 'new',
      opened_at: ctx.now,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id', 'kind', 'external_thread_id']).doNothing())
    .execute();
  const conversation = (await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .select(CONVERSATION_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .where('kind', '=', event.kind)
    .where('external_thread_id', '=', event.threadId)
    .forUpdate()
    .executeTakeFirstOrThrow()) as ConversationRow;

  // The same message may have been stored by a notice redelivered at the same time, between the first check and this lock.
  const again = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('channel_connection_id', '=', connectionId)
    .where('external_message_id', '=', event.messageId)
    .executeTakeFirst();
  if (again) return 'duplicates';
  if (event.direction === 'out') {
    const againSecondary = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where(sql<boolean>`pg_catalog.cardinality(external_message_ids) > 0 AND external_message_ids @> ARRAY[${event.messageId}]::text[]`)
      .executeTakeFirst();
    if (againSecondary) return 'duplicates';
  }

  // Backfill first-touch Meta ad referral on an existing thread only when none was recorded yet (never overwrite existing attribution).
  if (referralAdId !== null && conversation.referral_ad_id === null) {
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({ referral_ad_id: referralAdId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .where('referral_ad_id', 'is', null)
      .execute();
    conversation.referral_ad_id = referralAdId;
  }
  // Link a TikTok Shop thread read-only to the order it concerns when the platform provides an order reference (#8186).
  if (marketplaceOrderNo !== null && conversation.marketplace_order_no === null) {
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({ marketplace_order_no: marketplaceOrderNo, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .where('marketplace_order_no', 'is', null)
      .execute();
    conversation.marketplace_order_no = marketplaceOrderNo;
  }
  // Backfill first-touch email campaign attribution on an existing verified thread only when none was recorded yet (#9834).
  if (matchedCampaignId !== null && conversation.campaign_id === null) {
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({ campaign_id: matchedCampaignId, campaign_mail_message_id: matchedCampaignMailMessageId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .where('campaign_id', 'is', null)
      .execute();
    conversation.campaign_id = matchedCampaignId;
    conversation.campaign_mail_message_id = matchedCampaignMailMessageId;
  }

  // The org's own message seen from the platform's inbox: a reply of ours still being sent takes the platform's id, else it
  // is a message written outside Ludy.
  if (event.direction === 'out') {
    const ours = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'send_attempt'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', conversation.id)
      .where('direction', '=', 'out')
      .where('send_state', 'in', ['sending', 'unknown'])
      .where('body', '=', event.text)
      .where('external_message_id', 'is', null)
      // Multi-part outbound media replies must wait for reply_record so a text echo cannot mask a partial media failure (#13812).
      .where(sql<boolean>`pg_catalog.cardinality(attachments) = 0`)
      // An echo belongs to the reply it follows: not one stored after the platform dated the echo (clock skew aside), nor one
      // queued more than a day before it.
      .where('received_at', '<=', new Date(sentAt.getTime() + 5 * 60_000))
      .where('received_at', '>=', new Date(sentAt.getTime() - 24 * HOUR_MS))
      .orderBy('seq')
      .limit(1)
      .executeTakeFirst();
    if (ours) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({ external_message_id: event.messageId, send_state: 'sent', send_error_code: null, sent_at: sentAtSql })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', ours.id)
        .execute();
      // The platform has the message, so the call that may or may not have gone through did: nothing is left unfinished or ambiguous.
      await ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ state: 'succeeded', finished_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', replyCallKey(ours.id, ours.send_attempt))
        .where('state', 'in', ['started', 'ambiguous'])
        .execute();
      await recordReviewAskSentIfNeeded(ctx, ours.id);
      return 'stored';
    }
    // Defer unmatched outbound echoes while a multi-part outbound media reply on this conversation is actively sending,
    // so echoes arriving before reply_record commits never create phantom rows (#13812).
    const { rows: mediaInFlight } = await sql<{ found: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ${conversation.id}::uuid
          AND m.direction = 'out'
          AND m.send_state = 'sending'
          AND pg_catalog.cardinality(m.attachments) > 0
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.external_call c
            WHERE c.org_id = m.org_id
              AND c.key = 'conversation.reply:' || m.id::text || ':' || m.send_attempt::text
              AND c.state = 'started'
              AND c.started_at > ${new Date(ctx.now.getTime() - DELIVERY_FAILED_DEFER_MS).toISOString()}::timestamptz
          )
      ) AS found`.execute(ctx.trx);
    if (mediaInFlight[0]?.found) return 'deferred';
  }

  const seq = conversation.last_seq + 1;
  const stored = await ctx.trx
    .insertInto('ludy_kernel.conversation_message')
    .values({
      org_id: ctx.orgId,
      conversation_id: conversation.id,
      channel_connection_id: connectionId,
      kind: event.kind,
      seq,
      direction: event.direction,
      external_message_id: event.messageId,
      sent_at: sentAtSql,
      received_at: ctx.now,
      author_kind: event.direction === 'in' ? 'contact' : 'system',
      body: event.text,
      author_identity_id: event.direction === 'in' ? identity.id : null,
      send_state: event.direction === 'in' ? null : 'sent',
      ...(event.direction === 'in' && event.hidden !== undefined
        ? { ...(event.hidden ? { hidden_at: ctx.now } : {}), hide_observed_at: observedTs?.iso ?? receivedTs?.iso ?? dbClockNow() }
        : {}),
      // A customer's text is tainted external text; the org's own message seen as an echo is its own.
      tainted: event.direction === 'in',
      email_refs: event.kind === 'email' ? [...new Set(event.refs ?? [])] : [],
      sender_verified: event.kind === 'email' ? event.verified === true : (event.verified === false ? false : null),
      from_bot: event.direction === 'in' && event.fromBot === true,
      is_history_sync: event.direction === 'in' && observedTs !== null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (event.direction === 'in' && event.hidden !== undefined) observedInBatch.add(stored.id);
  // A mail the receiving server vouched for proves its sender controls the address: the thread's mark goes.
  if (event.kind === 'email' && event.direction === 'in' && event.verified === true && conversation.sender_unverified) {
    await ctx.trx.updateTable('ludy_kernel.conversation').set({ sender_unverified: false }).where('org_id', '=', ctx.orgId).where('id', '=', conversation.id).execute();
  }
  // The images a customer's message carries (CV5c, #2357): a pending row each, with the platform's address (personal data, cleared when the
  // bytes are stored, at six days at the latest) and a blob key of its own reserved now, so the row always names its blob. The relay hands
  // them to the worker. The message keeps the placeholder text it was stored with until then, and for good when the fetch cannot be made.
  if (event.direction === 'in' && event.attachments && event.attachments.length > 0) await addAttachments(ctx, stored.id, connectionId, event.kind, event.attachments);
  // A mail's attachments (#2758, #9833): one reserved row each, for the worker to write its bytes under; the thread shows each once it is stored.
  if (event.kind === 'email' && event.direction === 'in' && event.mailImages) {
    reserved.push(...(await reserveMailImages(ctx, stored.id, connectionId, event.mailImages, event.mailAttachments)));
  }
  // A draft answers the message that was last when it was asked for: a newer message of the thread (a customer's, or the org's own written in the platform's
  // inbox, which answers it) makes it stale, its text dropped (a new draft may be made).
  await staleDrafts(ctx, conversation.id);

  const inbound = event.direction === 'in';
  // An email's activity is dated by its arrival: the sender's clock may be years off (a thread whose last message looks that old would fall to the retention
  // purge as it arrives and sort behind every other), and a mail that comes late is news now. Its own Date header is kept as the message's sent_at, and is
  // what the erasure tombstone compares.
  const activityAt = event.kind === 'email' && event.direction === 'in' ? ctx.now : sentAt;
  const newest = conversation.last_message_at && conversation.last_message_at.getTime() > activityAt.getTime() ? conversation.last_message_at : activityAt;
  const lastInbound = inbound && (!conversation.last_inbound_at || conversation.last_inbound_at.getTime() < activityAt.getTime()) ? activityAt : conversation.last_inbound_at;
  // A customer's new message reopens the thread as new; the org's own message from the platform's inbox answers it.
  // A customer message the platform dated before the thread was resolved does not reopen it.
  // An email is delivered once, as it arrives, so it never predates the resolution: its Date header is the sender's clock, and a mail that arrives after a
  // person resolved the thread reopens it whatever the header says.
  const predatesResolution = inbound && event.kind !== 'email' && conversation.status === 'resolved' && conversation.resolved_at !== null && sentAt.getTime() <= conversation.resolved_at.getTime();
  const status = inbound ? (predatesResolution ? 'resolved' : 'new') : conversation.status === 'new' ? 'pending' : conversation.status;
  const replyWindowUntil = lastInbound && windowHours !== null && event.kind === 'direct' ? new Date(lastInbound.getTime() + windowHours * HOUR_MS) : conversation.reply_window_until;
  await ctx.trx
    .updateTable('ludy_kernel.conversation')
    .set({
      last_seq: seq,
      last_message_at: newest,
      last_inbound_at: lastInbound,
      // Only direct-message threads have a platform reply window (24h/7d on Messenger, 48h on Zalo OA); public comment threads do not.
      reply_window_until: replyWindowUntil,
      status,
      // A thread that stays resolved (the org's own message seen from the platform) keeps who resolved it and when.
      ...(status === 'resolved' ? {} : { resolved_at: null, resolved_by: null }),
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', conversation.id)
    .execute();
  if (inbound && event.kind === 'direct' && status === 'new') {
    const candidateBase: ConversationAwayReplyEnqueue = {
      conversationId: conversation.id,
      connectionId,
      provider,
      conversationKind: event.kind,
      direction: event.direction,
      fromBot: event.fromBot === true,
      isHistorySync: observedTs !== null,
      messageSentAt: sentAt.toISOString(),
      removed: event.removed === true,
      edited: event.edited === true,
      hiddenOnly: event.hiddenOnly === true,
      predatesResolution,
    };
    awayCandidates.push(candidateBase);
    faqCandidates.push({
      ...candidateBase,
      inboundMessageId: stored.id,
    });
  }
  if (
    inbound &&
    event.kind === 'comment_thread' &&
    (provider === 'facebook_page' || provider === 'instagram') &&
    event.messageId !== '' &&
    !event.moderation
  ) {
    commentAutoCandidates.push({
      conversationId: conversation.id,
      inboundMessageId: stored.id,
      connectionId,
      provider,
      commentExternalId: event.messageId,
      identityId: identity.id,
      externalUserId: event.contact.id || null,
      messageSentAt: sentAt.toISOString(),
      fromBot: event.fromBot === true,
      isHistorySync: observedTs !== null,
      removed: event.removed === true,
      edited: event.edited === true,
      hiddenOnly: event.hiddenOnly === true,
      ...(event.edited === true ? {} : { expectedBodySha256: createHash('sha256').update(event.text).digest('hex') }),
    });
  }
  const folded = await foldThreadsOpenedByMessage(ctx, connectionId, provider, event, conversation.id);
  let effectiveAssignee = conversation.assignee_user_id;
  let effectiveAssignmentManual = conversation.assignment_manual;
  if (folded) {
    const refreshed = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['assignee_user_id', 'assignment_manual'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .executeTakeFirst();
    if (refreshed) {
      effectiveAssignee = refreshed.assignee_user_id;
      effectiveAssignmentManual = refreshed.assignment_manual;
    }
  }
  let autoAssignedNow = false;
  const isFreshInboundForRouting =
    event.kind === 'email' || sentAt.getTime() > ctx.now.getTime() - NEW_NOTICE_AGE_MS;
  if (
    inbound &&
    status === 'new' &&
    !predatesResolution &&
    !event.removed &&
    !event.edited &&
    !event.hiddenOnly &&
    effectiveAssignee === null &&
    !effectiveAssignmentManual &&
    isFreshInboundForRouting
  ) {
    const routed = await autoAssignInboundConversation(ctx, {
      conversationId: conversation.id,
      channelProvider: provider,
      channelConnectionId: connectionId,
      conversationKind: event.kind,
      inboundText: event.text ?? '',
      currentAssigneeUserId: effectiveAssignee,
      assignmentManual: effectiveAssignmentManual,
    });
    if (routed.assigned && routed.assigneeUserId !== null) {
      effectiveAssignee = routed.assigneeUserId;
      autoAssignedNow = true;
    }
  }
  // A thread that is New now and was not before (a first message, a customer writing again after it was answered or resolved,
  // or a previously unassigned thread that just matched a routing rule) is told to the members who can answer it (CV3, #12124).
  // Not for a message the platform dated more than a day ago: an old thread brought in by a history read or a reconcile is not news, and a burst of
  // them would be a notice for each reader.
  if (inbound && status === 'new' && (conversation.status !== 'new' || conversation.last_seq === 0 || autoAssignedNow) && (event.kind === 'email' || sentAt.getTime() > ctx.now.getTime() - NEW_NOTICE_AGE_MS)) {
    await routeNewConversation(ctx, conversation.id, effectiveAssignee, seq);
  }
  if (
    inbound &&
    !event.removed &&
    !event.edited &&
    !predatesResolution &&
    (event.kind === 'email' || event.kind === 'direct')
  ) {
    const verifiedInbound = event.kind === 'email' ? event.verified === true : !unverifiedSender && event.verified !== false;
    const isAutoReply = event.isAutoReply === true || hasAutoReplyHeaders(event.autoReplyHeaders);
    if (bundleScrubQueue && !event.hidden && !event.fromBot && !isAutoReply && verifiedInbound) {
      bundleScrubQueue.supersededMessageIds.push(stored.id);
      const prevCutoff = bundleScrubQueue.supersededCutoffByConv.get(conversation.id);
      if (observedTs === null) {
        bundleScrubQueue.supersededCutoffByConv.set(conversation.id, null);
      } else if (prevCutoff !== null && (prevCutoff === undefined || activityAt.getTime() > prevCutoff.getTime())) {
        bundleScrubQueue.supersededCutoffByConv.set(conversation.id, activityAt);
      }
    }
    const resolvedPartyId = (event.kind === 'email' ? event.verified !== true : unverifiedSender) ? null : (conversation.party_id ?? linked?.party_id ?? null);
    await ctx.emit('kernel.conversation.inbound_recorded', {
      conversationId: conversation.id,
      messageId: stored.id,
      kind: event.kind,
      provider,
      partyId: resolvedPartyId,
      occurredAt: activityAt.toISOString(),
      isAutoReply,
      fromBot: event.fromBot === true,
      senderVerified: event.kind === 'email' ? event.verified === true : !unverifiedSender && resolvedPartyId !== null,
      isHistorySync: observedTs !== null,
    });
    if (
      event.kind === 'email' &&
      event.verified === true &&
      conversation.campaign_id !== null &&
      conversation.campaign_mail_message_id !== null
    ) {
      await ctx.emit('kernel.conversation.campaign_reply_recorded', {
        conversationId: conversation.id,
        messageId: stored.id,
        campaignId: conversation.campaign_id,
        campaignMailMessageId: conversation.campaign_mail_message_id,
      });
    }
  }
  return 'stored';
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------

interface SummaryRow {
  id: string;
  kind: string;
  status: string;
  channel_connection_id: string;
  provider: string;
  channel_name: string;
  external_post_id: string | null;
  identity_id: string | null;
  identity_name: string | null;
  identity_avatar_data_url: string | null;
  identity_avatar_version: Date | null;
  external_user_id: string | null;
  party_id: string | null;
  party_linked_by: string | null;
  party_name: string | null;
  assignee_user_id: string | null;
  last_seq: number;
  last_message_at: Date | null;
  last_inbound_at: Date | null;
  reply_window_until: Date | null;
  preview: string | null;
  read_seq: number | null;
  // The other members typing a reply now (CV3): markers not expired, never the viewer's own.
  composing: string[] | null;
  // The intent a person applied (CV3, #2306), or null.
  intent: string | null;
  // An email thread's subject (#2439), or null.
  subject: string | null;
  sender_unverified: boolean | null;
  lead_form_name: string | null;
  lead_ad_name: string | null;
  lead_form_id: string | null;
  marketplace_order_no: string | null;
  campaign_id: string | null;
  campaign_mail_message_id: string | null;
}

// The summary columns of a thread with its channel, customer, party, last message and the viewer's read mark. Row-level
// security decides which threads exist for the viewer. `includeAvatar` embeds the inline raster data URL only for single-thread
// detail (`conversation.get`); list queries return the tiny `identity_avatar_version` token instead and let the UI cache
// avatars via `kernel.conversation.avatars` (#11991).
const summarySelect = (orgId: string, viewer: string | null, includeAvatar = false) => sql`
  SELECT c.id, c.kind, c.status, c.channel_connection_id, ch.provider, ch.display_name AS channel_name, c.external_post_id,
         c.identity_id, i.display_name AS identity_name,
         ${includeAvatar ? sql`CASE WHEN i.erased_at IS NULL AND p.erased_at IS NULL AND ip.erased_at IS NULL THEN i.avatar_data_url ELSE NULL END` : sql`NULL::text`} AS identity_avatar_data_url,
         CASE WHEN i.erased_at IS NULL AND p.erased_at IS NULL AND ip.erased_at IS NULL AND i.avatar_data_url IS NOT NULL THEN i.avatar_synced_at ELSE NULL END AS identity_avatar_version,
         i.external_user_id, c.party_id, c.party_linked_by, p.name AS party_name,
         c.assignee_user_id, c.last_seq, c.last_message_at, c.last_inbound_at, c.reply_window_until, c.intent, c.subject, c.sender_unverified,
         c.lead_form_name, c.lead_ad_name, c.lead_form_id, c.marketplace_order_no, c.campaign_id, c.campaign_mail_message_id,
         (SELECT m.body FROM ludy_kernel.conversation_message m
          WHERE m.org_id = c.org_id AND m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS preview,
         r.last_read_seq AS read_seq,
         (SELECT pg_catalog.array_agg(x.user_id ORDER BY x.updated_at, x.user_id) FROM ludy_kernel.conversation_composing x
          WHERE x.org_id = c.org_id AND x.conversation_id = c.id AND x.expires_at > now() AND x.user_id IS DISTINCT FROM ${viewer}::uuid) AS composing
  FROM ludy_kernel.conversation c
  JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
  LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
  LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
  LEFT JOIN ludy_kernel.party ip ON ip.org_id = i.org_id AND ip.id = i.party_id
  LEFT JOIN ludy_kernel.conversation_read r ON r.org_id = c.org_id AND r.conversation_id = c.id AND r.user_id = ${viewer}::uuid
  WHERE c.org_id = ${orgId}::uuid`;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

async function campaignNamesOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  campaignIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ctx.installed('email') || campaignIds.length === 0) return out;
  const unique = [...new Set(campaignIds)];
  const { rows } = await sql<{ id: string; name: string }>`
    SELECT id, name
    FROM ludy_email.campaign
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ANY(${unique}::uuid[])`.execute(ctx.trx);
  for (const r of rows) out.set(r.id, r.name);
  return out;
}

function toSummary(row: SummaryRow, campaignNames?: ReadonlyMap<string, string>): ConversationSummary {
  const tail = row.external_user_id ? row.external_user_id.slice(-4) : '';
  return {
    id: row.id,
    kind: row.kind as ConversationSummary['kind'],
    status: row.status as ConversationSummary['status'],
    channel: { connectionId: row.channel_connection_id, provider: row.provider, displayName: row.channel_name },
    postId: row.external_post_id,
    contact: { identityId: row.identity_id, displayName: row.identity_name, avatarDataUrl: row.identity_avatar_data_url ?? null, avatarVersion: iso(row.identity_avatar_version), idTail: tail, partyId: row.party_id, partyName: row.party_name, ...(row.party_id !== null ? { partyLinkedBy: row.party_linked_by === 'person' ? ('person' as const) : ('grant' as const) } : {}), ...(row.kind === 'email' ? { address: row.external_user_id } : {}) },
    assigneeUserId: row.assignee_user_id,
    lastSeq: row.last_seq,
    lastMessageAt: iso(row.last_message_at),
    lastInboundAt: iso(row.last_inbound_at),
    replyWindowUntil: iso(row.reply_window_until),
    preview: previewOf(row.preview ?? ''),
    unread: row.last_seq > (row.read_seq ?? 0),
    composing: row.composing ?? [],
    intent: row.intent as ConversationIntent | null,
    subject: row.subject,
    ...(row.kind === 'email' || row.sender_unverified === true ? { senderUnverified: row.sender_unverified === true } : {}),
    ...(row.kind === 'lead' ? { lead: { formName: row.lead_form_name, adName: row.lead_ad_name, formId: row.lead_form_id } } : {}),
    ...(row.marketplace_order_no !== null ? { marketplaceOrderNo: row.marketplace_order_no } : {}),
    ...(row.campaign_id !== null
      ? {
          campaign: {
            id: row.campaign_id,
            name: campaignNames?.get(row.campaign_id) ?? null,
            mailMessageId: row.campaign_mail_message_id,
          },
        }
      : {}),
  };
}

const viewerOf = (ctx: Pick<QueryContext, 'actor'>): string | null => (ctx.actor.type === 'user' ? ctx.actor.userId : null);

export const conversationList = defineQuery({
  name: 'kernel.conversation.list',
  input: zConversationList,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationListed> => {
    const me = viewerOf(ctx);
    const where = [sql`TRUE`];
    if (input.status) where.push(sql`c.status = ${input.status}`);
    if (input.kind) where.push(sql`c.kind = ${input.kind}`);
    if (input.connectionId) where.push(sql`c.channel_connection_id = ${input.connectionId}::uuid`);
    if (input.externalPostId) where.push(sql`c.kind = 'comment_thread' AND c.external_post_id = ${input.externalPostId}`);
    if (input.assignee === 'me') where.push(sql`c.assignee_user_id = ${me}::uuid`);
    if (input.assignee === 'none') where.push(sql`c.assignee_user_id IS NULL`);
    if (input.intent === 'none') where.push(sql`c.intent IS NULL`);
    else if (input.intent) where.push(sql`c.intent = ${input.intent}`);
    let searchPartial = false;
    if (input.q) {
      // The customer's name, the contact's name, or any message of the thread, ignoring case, Vietnamese marks and punctuation (search_fold, as the
      // contacts' search does). Text that folds to nothing (only punctuation) is no search: every thread stays. The folded text is matched with LIKE's own
      // characters escaped, so a fold that keeps one cannot widen the match.
      const needle = sql`'%' || replace(replace(replace(ludy_kernel.search_fold(${input.q}), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%'`;
      // The messages are looked through once, under the caller's own row security (a member sees no thread or message the policy hides from them, so no private message leads to a thread
      // they may not read). Row security filters each row inside a scan and a LIMIT counts the rows it lets through, so a bound on messages alone would not bound the work of a member who may read
      // little. The bound is on threads first: the newest CONVERSATION_SEARCH_THREADS threads active in the last CONVERSATION_SEARCH_DAYS days the caller may read (conversation_recent_idx), then in each
      // the newest CONVERSATION_SEARCH_PER_THREAD messages (conversation_message_recent_idx, in its own order), so at most THREADS x PER_THREAD messages are folded. The channel, kind and posts the list
      // is narrowed to narrow the threads; the fold is above the LIMITs so it is never pushed below them (#8202).
      const threadWhere = [sql`c.org_id = ${ctx.orgId}::uuid`, sql`c.last_message_at >= now() - make_interval(days => ${CONVERSATION_SEARCH_DAYS})`, sql`ludy_kernel.search_fold(${input.q}) <> ''`];
      if (input.kind) threadWhere.push(sql`c.kind = ${input.kind}`);
      if (input.connectionId) threadWhere.push(sql`c.channel_connection_id = ${input.connectionId}::uuid`);
      if (input.externalPostId) threadWhere.push(sql`c.kind = 'comment_thread' AND c.external_post_id = ${input.externalPostId}`);
      if (input.posts) {
        const pairs = input.posts.map((p) => sql`(c.channel_connection_id = ${p.connectionId}::uuid AND c.external_post_id = ${p.externalPostId})`);
        threadWhere.push(sql`(${sql.join(pairs, sql` OR `)})`);
      }
      const found = await sql<{ ids: string[]; searched: boolean }>`
        WITH rc AS MATERIALIZED (
          SELECT c.id FROM ludy_kernel.conversation c
          WHERE ${sql.join(threadWhere, sql` AND `)}
          ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC LIMIT ${input.olderPage === undefined ? CONVERSATION_SEARCH_THREADS : CONVERSATION_SEARCH_OLDER_THREADS}
        ), w AS MATERIALIZED (
          SELECT m.conversation_id, m.body FROM rc
          CROSS JOIN LATERAL (
            SELECT sm.conversation_id, sm.body FROM ludy_kernel.conversation_message sm
            WHERE sm.org_id = ${ctx.orgId}::uuid AND sm.conversation_id = rc.id
            ORDER BY sm.sent_at DESC, sm.seq DESC, sm.id DESC LIMIT ${CONVERSATION_SEARCH_PER_THREAD} OFFSET ${CONVERSATION_SEARCH_PER_THREAD * (input.olderPage ?? 0)}
          ) m
        )
        SELECT ludy_kernel.search_fold(${input.q}) <> '' AS searched,
               ARRAY(SELECT DISTINCT w.conversation_id FROM w WHERE ludy_kernel.search_fold(w.body) LIKE ${needle} ESCAPE '\\') AS ids`.execute(ctx.trx);
      const hit = found.rows[0];
      // Older messages than the days (or past the window) are not looked through, so every search of messages says so.
      searchPartial = hit?.searched === true;
      const ids = hit?.ids ?? [];
      // An older press (olderPage) lists only the threads its slice of messages matches: the names and the newest messages were the first read's.
      if (input.olderPage !== undefined) where.push(sql`c.id = ANY(${ids}::uuid[])`);
      else
        where.push(sql`(ludy_kernel.search_fold(${input.q}) = '' OR ludy_kernel.search_fold(COALESCE(i.display_name, '')) LIKE ${needle} ESCAPE '\\'
          OR ludy_kernel.search_fold(COALESCE(p.name, '')) LIKE ${needle} ESCAPE '\\'
          OR c.id = ANY(${ids}::uuid[]))`);
    }
    if (input.posts) {
      const pairs = input.posts.map((p) => sql`(c.channel_connection_id = ${p.connectionId}::uuid AND c.external_post_id = ${p.externalPostId})`);
      where.push(sql`(${sql.join(pairs, sql` OR `)})`);
    }
    // Newest first, threads with no message last: the key is (last_message_at, id) descending with nulls last. A cursor on a dated thread is read in two steps, each of which
    // can seek into conversation_recent_idx (an OR with IS NULL could not, #5188): the dated threads past the cursor by a row comparison, then, only if the page is not full yet,
    // the threads with no message.
    const page = (extra: ReturnType<typeof sql>, take: number) =>
      sql<SummaryRow>`${summarySelect(ctx.orgId, me)} AND ${sql.join([...where, extra], sql` AND `)}
        ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC LIMIT ${take}`.execute(ctx.trx);
    const take = input.limit + 1;
    let rows: SummaryRow[];
    if (!input.before) {
      rows = (await page(sql`TRUE`, take)).rows;
    } else if (input.before.at === null) {
      rows = (await page(sql`(c.last_message_at IS NULL AND c.id < ${input.before.id}::uuid)`, take)).rows;
    } else {
      rows = (await page(sql`((c.last_message_at, c.id) < (${input.before.at}::timestamptz, ${input.before.id}::uuid))`, take)).rows;
      if (rows.length < take) rows = [...rows, ...(await page(sql`c.last_message_at IS NULL`, take - rows.length)).rows];
    }
    const more = rows.length > input.limit;
    const pageRows = rows.slice(0, input.limit);
    const campaignNames = await campaignNamesOf(
      ctx,
      pageRows.map((r) => r.campaign_id).filter((id): id is string => id !== null),
    );
    return { conversations: pageRows.map((r) => toSummary(r, campaignNames)), more, ...(searchPartial ? { searchPartial } : {}) };
  },
});

// Batch-reads cached customer avatars for visible Inbox rows (#11991) without inflating every `conversation.list` poll.
// Enforces RLS by requiring at least one caller-readable conversation or message referencing each identity, and suppresses
// avatars for erased identities or identities linked to an erased party.
export const conversationAvatars = defineQuery({
  name: 'kernel.conversation.avatars',
  input: zConversationAvatars,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationAvatarsResult> => {
    const uniqueIds = [...new Set(input.identityIds)];
    const { rows } = await sql<{ id: string; avatar_data_url: string }>`
      SELECT i.id, i.avatar_data_url
        FROM ludy_kernel.conversation_identity i
        LEFT JOIN ludy_kernel.party ip ON ip.org_id = i.org_id AND ip.id = i.party_id
       WHERE i.org_id = ${ctx.orgId}::uuid
         AND i.id = ANY(${uniqueIds}::uuid[])
         AND i.erased_at IS NULL
         AND ip.erased_at IS NULL
         AND i.avatar_data_url IS NOT NULL
         AND (
           EXISTS (
             SELECT 1 FROM ludy_kernel.conversation c
              LEFT JOIN ludy_kernel.party cp ON cp.org_id = c.org_id AND cp.id = c.party_id
              WHERE c.org_id = i.org_id
                AND c.identity_id = i.id
                AND cp.erased_at IS NULL
           )
           OR EXISTS (
             SELECT 1 FROM ludy_kernel.conversation_message m
              WHERE m.org_id = i.org_id
                AND m.author_identity_id = i.id
           )
         )
         AND NOT EXISTS (
           SELECT 1 FROM ludy_kernel.conversation ce
            JOIN ludy_kernel.party ep ON ep.org_id = ce.org_id AND ep.id = ce.party_id
            WHERE ce.org_id = i.org_id
              AND ce.identity_id = i.id
              AND ep.erased_at IS NOT NULL
         )`.execute(ctx.trx);
    const avatars: Record<string, string> = {};
    for (const r of rows) avatars[r.id] = r.avatar_data_url;
    return { avatars };
  },
});

export const conversationCounts = defineQuery({
  name: 'kernel.conversation.counts',
  input: zConversationCounts,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationCounted> => {
    const me = viewerOf(ctx);
    const filters = [sql`c.org_id = ${ctx.orgId}::uuid`];
    if (input.kind) filters.push(sql`c.kind = ${input.kind}`);
    if (input.connectionId) filters.push(sql`c.channel_connection_id = ${input.connectionId}::uuid`);
    if (input.externalPostId) filters.push(sql`c.kind = 'comment_thread' AND c.external_post_id = ${input.externalPostId}`);
    if (input.posts) {
      const pairs = input.posts.map((p) => sql`(c.channel_connection_id = ${p.connectionId}::uuid AND c.external_post_id = ${p.externalPostId})`);
      filters.push(sql`(${sql.join(pairs, sql` OR `)})`);
    }
    const { rows } = await sql<{ status: string; n: string; unread: string }>`
      SELECT c.status, count(*)::text AS n, count(*) FILTER (WHERE c.last_seq > COALESCE(r.last_read_seq, 0))::text AS unread
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_read r ON r.org_id = c.org_id AND r.conversation_id = c.id AND r.user_id = ${me}::uuid
      WHERE ${sql.join(filters, sql` AND `)} GROUP BY c.status`.execute(ctx.trx);
    const counted: ConversationCounted = { new: 0, pending: 0, resolved: 0, unread: 0 };
    for (const row of rows) {
      if (row.status === 'new' || row.status === 'pending' || row.status === 'resolved') counted[row.status] = Number(row.n);
      counted.unread += Number(row.unread);
    }
    return zConversationCounted.parse(counted);
  },
});

// Grouped facet counts for the 3-column Customer Inbox (#12162) in a single SQL query:
// - ludy_kernel.conversation is filtered by tenant RLS and ludy_kernel.conversation_access(kind, channel_connection_id, false).
// - ludy_kernel.channel_connection is filtered by tenant RLS and explicit ludy_kernel.conversation_access(..., ch.id, false)
//   so a member never sees counts or metadata for private channels outside their channel_access or direct-only channels
//   when lacking kernel.conversation.direct.read.
export const conversationInboxFacets = defineQuery({
  name: 'kernel.conversation.inbox_facets',
  input: zConversationInboxFacetsInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationInboxFacets> => {
    const me = viewerOf(ctx);
    const conversationProviders = Object.keys(CONVERSATION_PROVIDER_RULES);
    const summaryFilters = [sql`true`];
    if (input.kind) summaryFilters.push(sql`kind = ${input.kind}`);
    if (input.connectionId) summaryFilters.push(sql`channel_connection_id = ${input.connectionId}::uuid`);
    if (input.externalPostId) summaryFilters.push(sql`kind = 'comment_thread' AND external_post_id = ${input.externalPostId}`);
    const channelFilterParts = [sql`true`];
    if (input.kind) channelFilterParts.push(sql`vc.kind = ${input.kind}`);
    if (input.externalPostId) channelFilterParts.push(sql`vc.kind = 'comment_thread' AND vc.external_post_id = ${input.externalPostId}`);
    const channelFilters = sql.join(channelFilterParts, sql` AND `);
    const assigneeScope = input.status ? sql`status = ${input.status}` : sql`is_open`;
    const { rows } = await sql<{
      assignee_me: number;
      assignee_unassigned: number;
      status_new: number;
      status_pending: number;
      status_resolved: number;
      kind_comment_thread: number;
      kind_direct: number;
      kind_email: number;
      kind_lead: number;
      by_channel: unknown;
    }>`
      WITH visible_channels AS (
        SELECT ch.id, ch.provider, ch.display_name
        FROM ludy_kernel.channel_connection ch
        WHERE ch.org_id = ${ctx.orgId}::uuid
          AND ch.status <> 'revoked'
          AND ch.provider = ANY(${conversationProviders}::text[])
          AND CASE
            WHEN ch.provider IN ('zalo_oa', 'whatsapp', 'telegram', 'tiktok_shop', 'bio_inquiry', 'web_inquiry', 'web_chat')
              THEN ludy_kernel.conversation_access('direct', ch.id, false)
            WHEN ch.provider = 'email'
              THEN ludy_kernel.conversation_access('email', ch.id, false)
            ELSE ludy_kernel.conversation_access('comment_thread', ch.id, false)
              OR ludy_kernel.conversation_access('direct', ch.id, false)
          END
      ),
      visible_conv AS (
        SELECT
          c.channel_connection_id,
          c.status,
          c.kind,
          c.external_post_id,
          c.assignee_user_id,
          (c.status <> 'resolved') AS is_open,
          (c.last_seq > COALESCE(r.last_read_seq, 0)) AS is_unread
        FROM ludy_kernel.conversation c
        LEFT JOIN ludy_kernel.conversation_read r
          ON r.org_id = c.org_id
          AND r.conversation_id = c.id
          AND r.user_id = ${me}::uuid
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND ludy_kernel.conversation_access(c.kind, c.channel_connection_id, false)
      ),
      summary AS (
        SELECT
          count(*) FILTER (WHERE ${assigneeScope} AND assignee_user_id = ${me}::uuid)::int AS assignee_me,
          count(*) FILTER (WHERE ${assigneeScope} AND assignee_user_id IS NULL)::int AS assignee_unassigned,
          count(*) FILTER (WHERE status = 'new')::int AS status_new,
          count(*) FILTER (WHERE status = 'pending')::int AS status_pending,
          count(*) FILTER (WHERE status = 'resolved')::int AS status_resolved,
          count(*) FILTER (WHERE kind = 'comment_thread')::int AS kind_comment_thread,
          count(*) FILTER (WHERE kind = 'direct')::int AS kind_direct,
          count(*) FILTER (WHERE kind = 'email')::int AS kind_email,
          count(*) FILTER (WHERE kind = 'lead')::int AS kind_lead
        FROM visible_conv
        WHERE ${sql.join(summaryFilters, sql` AND `)}
      ),
      channel_agg AS (
        SELECT
          vc.channel_connection_id AS id,
          count(*) FILTER (WHERE vc.is_open)::int AS open_count,
          count(*) FILTER (WHERE vc.is_open AND vc.is_unread)::int AS unread_count
        FROM visible_conv vc
        WHERE ${channelFilters}
        GROUP BY vc.channel_connection_id
      )
      SELECT
        s.assignee_me,
        s.assignee_unassigned,
        s.status_new,
        s.status_pending,
        s.status_resolved,
        s.kind_comment_thread,
        s.kind_direct,
        s.kind_email,
        s.kind_lead,
        COALESCE(
          (
            SELECT jsonb_agg(
              jsonb_build_object(
                'connectionId', ch.id,
                'provider', ch.provider,
                'displayName', ch.display_name,
                'openCount', COALESCE(ca.open_count, 0),
                'unreadCount', COALESCE(ca.unread_count, 0)
              )
              ORDER BY ch.display_name ASC, ch.id ASC
            )
            FROM visible_channels ch
            LEFT JOIN channel_agg ca ON ca.id = ch.id
          ),
          '[]'::jsonb
        ) AS by_channel
      FROM summary s`.execute(ctx.trx);
    const row = rows[0];
    const byChannelRaw = Array.isArray(row?.by_channel) ? row.by_channel : [];
    return zConversationInboxFacets.parse({
      byAssignee: {
        me: Number(row?.assignee_me ?? 0),
        unassigned: Number(row?.assignee_unassigned ?? 0),
      },
      byStatus: {
        new: Number(row?.status_new ?? 0),
        pending: Number(row?.status_pending ?? 0),
        resolved: Number(row?.status_resolved ?? 0),
      },
      byKind: {
        comment_thread: Number(row?.kind_comment_thread ?? 0),
        direct: Number(row?.kind_direct ?? 0),
        email: Number(row?.kind_email ?? 0),
        lead: Number(row?.kind_lead ?? 0),
      },
      byChannel: byChannelRaw,
    });
  },
});

// The comment threads still New under each of a screen's posts (#3298, plan docs/plan/conversations.md section 11), one grouped count for the page of the post list or
// the calendar. Read by the thread's own rule (the database's policy shows a member only the threads of the channels they may use), so a post's number is the caller's
// own; only a post with at least one is listed, and nothing but ids and a number leaves.
export const conversationPostCounts = defineQuery({
  name: 'kernel.conversation.post_counts',
  input: zConversationPostCounts,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationPostCounted> => {
    const pairs = [...new Map(input.posts.map((p) => [`${p.connectionId}\n${p.externalPostId}`, p])).values()];
    const pairValues = sql.join(pairs.map((p) => sql`(${p.connectionId}::uuid, ${p.externalPostId})`), sql`, `);
    if (!input.includeTotal) {
      const { rows } = await sql<{ connection_id: string; external_post_id: string; n: string }>`
        SELECT c.channel_connection_id AS connection_id, c.external_post_id, count(*)::text AS n
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.kind = 'comment_thread' AND c.status = 'new'
          AND (c.channel_connection_id, c.external_post_id) IN (${pairValues})
        GROUP BY c.channel_connection_id, c.external_post_id`.execute(ctx.trx);
      return zConversationPostCounted.parse({ counts: rows.map((r) => ({ connectionId: r.connection_id, externalPostId: r.external_post_id, unanswered: Number(r.n) })) });
    }
    const { rows } = await sql<{ connection_id: string; external_post_id: string; unanswered: string; pending: string; resolved: string; total: string }>`
      SELECT
        c.channel_connection_id AS connection_id,
        c.external_post_id,
        count(*) FILTER (WHERE c.status = 'new')::text AS unanswered,
        count(*) FILTER (WHERE c.status = 'pending')::text AS pending,
        count(*) FILTER (WHERE c.status = 'resolved')::text AS resolved,
        count(*)::text AS total
      FROM ludy_kernel.conversation c
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.kind = 'comment_thread'
        AND (c.channel_connection_id, c.external_post_id) IN (${pairValues})
      GROUP BY c.channel_connection_id, c.external_post_id`.execute(ctx.trx);
    const counts: Array<{ connectionId: string; externalPostId: string; unanswered: number }> = [];
    const totals: Array<{ connectionId: string; externalPostId: string; total: number; pending: number; resolved: number }> = [];
    for (const r of rows) {
      const unanswered = Number(r.unanswered);
      const total = Number(r.total);
      if (unanswered > 0) counts.push({ connectionId: r.connection_id, externalPostId: r.external_post_id, unanswered });
      if (total > 0) {
        totals.push({
          connectionId: r.connection_id,
          externalPostId: r.external_post_id,
          total,
          pending: Number(r.pending),
          resolved: Number(r.resolved),
        });
      }
    }
    return zConversationPostCounted.parse({ counts, totals });
  },
});

const EMPTY_SAVED_REPLY_CONTEXT: ConversationSavedReplyContext = {
  companyName: null,
  nextBookingAt: null,
  openDealTitle: null,
};

// Loads non-erased company, earliest upcoming confirmed verified booking (scoped to member hosts matching CRM bookings),
// and latest open CRM deal for the thread's linked canonical contact (#9086). Never throws when CRM is off or unlinked.
async function loadSavedReplyContext(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role' | 'installed' | 'appEnabled'>,
  partyId: string | null,
  me: string | null,
  portalGate?: { kind: ConversationKind; partyLinkedBy: string | null; senderUnverified: boolean },
): Promise<ConversationSavedReplyContext> {
  if (!partyId) return { ...EMPTY_SAVED_REPLY_CONTEXT };
  const partyRes = await sql<{
    canonical_id: string;
    erased_at: Date | null;
    company_name: string | null;
    company_erased_at: Date | null;
  }>`
    WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
      SELECT p.id, p.duplicate_of, 1
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${partyId}::uuid
      UNION ALL
      SELECT p.id, p.duplicate_of, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
    ),
    canonical AS (
      SELECT id FROM party_chain WHERE duplicate_of IS NULL ORDER BY depth DESC LIMIT 1
    )
    SELECT
      p.id AS canonical_id,
      p.erased_at,
      CASE WHEN p.kind = 'organization' THEN p.name ELSE comp.name END AS company_name,
      CASE WHEN p.kind = 'organization' THEN p.erased_at ELSE comp.erased_at END AS company_erased_at
    FROM canonical c
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = c.id
    LEFT JOIN ludy_kernel.party comp0 ON comp0.org_id = ${ctx.orgId}::uuid AND comp0.id = p.company_id
    LEFT JOIN ludy_kernel.party comp ON comp.org_id = ${ctx.orgId}::uuid AND comp.id = COALESCE(comp0.duplicate_of, comp0.id)
    LIMIT 1`.execute(ctx.trx);
  const partyRow = partyRes.rows[0];
  if (!partyRow || partyRow.erased_at !== null) return { ...EMPTY_SAVED_REPLY_CONTEXT };
  const companyName = partyRow.company_erased_at === null ? (partyRow.company_name ?? null) : null;
  const crmOn = ctx.installed('crm') && (ctx.appEnabled ? await ctx.appEnabled('crm') : true);
  if (!crmOn) {
    return {
      companyName,
      nextBookingAt: null,
      openDealTitle: null,
    };
  }

  const canonicalId = partyRow.canonical_id;
  const dealPromise = sql<{ title: string }>`
    SELECT d.title
    FROM ludy_crm.deal d
    JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
    JOIN ludy_kernel.party dp ON dp.org_id = d.org_id AND dp.id = d.party_id
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND (dp.id = ${canonicalId}::uuid OR dp.duplicate_of = ${canonicalId}::uuid)
      AND dp.erased_at IS NULL
      AND s.kind = 'open'
      AND d.closed_at IS NULL
    ORDER BY d.updated_at DESC, d.id DESC
    LIMIT 1`.execute(ctx.trx);

  const canReadBookings = ctx.role !== 'viewer' && !(ctx.role === 'member' && me === null);
  const restrictMemberBooking = ctx.role === 'member';
  const bookingPromise = canReadBookings
    ? sql<{ starts_at: Date | string }>`
        SELECT b.starts_at
        FROM ludy_crm.booking b
        LEFT JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
        LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
        JOIN ludy_kernel.party bp ON bp.org_id = b.org_id AND bp.id = b.party_id
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND (bp.id = ${canonicalId}::uuid OR bp.duplicate_of = ${canonicalId}::uuid)
          AND bp.erased_at IS NULL
          AND b.status = 'confirmed'
          AND b.party_unverified = false
          AND b.starts_at > now()
          AND (
            ${!restrictMemberBooking}
            OR e.host_user_id = ${me}::uuid
            OR ev.user_id = ${me}::uuid
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.calendar_event h
              WHERE h.org_id = b.org_id AND h.id = ANY(b.hold_event_ids) AND h.user_id = ${me}::uuid
            )
          )
        ORDER BY b.starts_at ASC, b.id ASC
        LIMIT 1`.execute(ctx.trx)
    : Promise.resolve({ rows: [] as Array<{ starts_at: Date | string }> });

  const allowPortalLink =
    portalGate !== undefined &&
    (portalGate.kind === 'direct' || portalGate.kind === 'email') &&
    portalGate.partyLinkedBy === 'person' &&
    !portalGate.senderUnverified;
  const portalLinkPromise = allowPortalLink
    ? sql<{ id: string }>`
        WITH RECURSIVE cluster(id, depth) AS (
          SELECT p.id, 1
          FROM ludy_kernel.party p
          WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonicalId}::uuid AND p.erased_at IS NULL
          UNION
          SELECT p.id, c.depth + 1
          FROM cluster c
          JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
          WHERE c.depth < 10 AND p.erased_at IS NULL
        )
        SELECT cpl.id
        FROM ludy_crm.customer_portal_link cpl
        WHERE cpl.org_id = ${ctx.orgId}::uuid
          AND cpl.party_id IN (SELECT id FROM cluster)
          AND cpl.revoked_at IS NULL
          AND (cpl.expires_at IS NULL OR cpl.expires_at > now())
        ORDER BY cpl.created_at DESC, cpl.id DESC
        LIMIT 1`.execute(ctx.trx)
    : Promise.resolve({ rows: [] as Array<{ id: string }> });

  const [dealRes, bookingRes, portalLinkRes] = await Promise.all([dealPromise, bookingPromise, portalLinkPromise]);
  const openDealTitle = dealRes.rows[0]?.title ?? null;
  const bookingStart = bookingRes.rows[0]?.starts_at;
  const nextBookingAt = bookingStart !== undefined && bookingStart !== null ? new Date(bookingStart).toISOString() : null;
  const activePortalLinkId = portalLinkRes.rows[0]?.id ?? null;
  return activePortalLinkId !== null
    ? {
        companyName,
        nextBookingAt,
        openDealTitle,
        hasActivePortalLink: true,
        activePortalLinkId,
      }
    : {
        companyName,
        nextBookingAt,
        openDealTitle,
      };
}

// Loads optional original post excerpt and safe https: permalink for a comment_thread (#13677).
// Strictly scoped by org_id + channel_connection_id + external_post_id; falls back safely for facebook_page when no canonical permalink is stored.
async function loadConversationPostContext(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  args: {
    kind: string;
    provider: string;
    channelConnectionId: string;
    postId: string | null;
  },
): Promise<ConversationPostContext | null> {
  if (args.kind !== 'comment_thread' || !args.postId) return null;
  const postId = args.postId.trim();
  if (postId === '') return null;

  let excerpt: string | undefined;
  let storedPermalink: string | null = null;

  if (ctx.installed('social')) {
    const variantRes = await sql<{ excerpt: string | null; external_url: string | null }>`
      SELECT
        pg_catalog.left(
          CASE
            WHEN v.content_frozen THEN COALESCE(NULLIF(pg_catalog.btrim(v.body, E' \t\r\n'), ''), NULLIF(pg_catalog.btrim(v.title, E' \t\r\n'), ''))
            ELSE COALESCE(NULLIF(pg_catalog.btrim(v.body, E' \t\r\n'), ''), NULLIF(pg_catalog.btrim(p.body, E' \t\r\n'), ''), NULLIF(pg_catalog.btrim(v.title, E' \t\r\n'), ''), NULLIF(pg_catalog.btrim(p.title, E' \t\r\n'), ''))
          END,
          2000
        ) AS excerpt,
        v.external_url
      FROM ludy_social.post_variant v
      JOIN ludy_social.post p ON p.org_id = v.org_id AND p.id = v.post_id
      WHERE v.org_id = ${ctx.orgId}::uuid
        AND v.channel_connection_id = ${args.channelConnectionId}::uuid
        AND v.external_post_id = ${postId}
      ORDER BY (v.status = 'published') DESC, v.published_at DESC NULLS LAST, v.updated_at DESC, v.id DESC
      LIMIT 1`.execute(ctx.trx);
    const variant = variantRes.rows[0];
    if (variant) {
      excerpt = clipConversationPostExcerpt(variant.excerpt);
      storedPermalink = safeConversationPostPermalink(variant.external_url);
    }

    if (!excerpt || !storedPermalink) {
      const externalRes = await sql<{ excerpt: string | null; permalink: string | null }>`
        SELECT
          pg_catalog.left(pg_catalog.btrim(e.excerpt, E' \t\r\n'), 2000) AS excerpt,
          e.permalink
        FROM ludy_social.external_post e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.channel_connection_id = ${args.channelConnectionId}::uuid
          AND e.external_post_id = ${postId}
        LIMIT 1`.execute(ctx.trx);
      const ext = externalRes.rows[0];
      if (ext) {
        if (!excerpt) excerpt = clipConversationPostExcerpt(ext.excerpt);
        if (!storedPermalink) storedPermalink = safeConversationPostPermalink(ext.permalink);
      }
    }
  }

  const permalink = resolveConversationPostPermalink({
    provider: args.provider,
    postId,
    storedPermalink,
  });

  if (!excerpt && !permalink) return null;
  return {
    ...(excerpt ? { excerpt } : {}),
    ...(permalink ? { permalink } : {}),
  };
}

export const conversationGet = defineQuery({
  name: 'kernel.conversation.get',
  input: zConversationGet,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationDetail> => {
    const me = viewerOf(ctx);
    const includeAvatar = input.afterSeq === undefined;
    const { rows } = await sql<SummaryRow>`${summarySelect(ctx.orgId, me, includeAvatar)} AND c.id = ${input.conversationId}::uuid`.execute(ctx.trx);
    const row = rows[0];
    if (!row) throw notFound();
    let messageQuery = ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'seq', 'direction', 'author_kind', 'author_user_id', 'author_identity_id', 'external_message_id', 'body', 'attachments', 'sent_at', 'send_state', 'send_error_code', 'hidden_at', 'auto_hidden_reason', 'hide_request', 'hide_error_code', 'hide_uncertain', 'hide_rejected', 'platform_removed_at', 'is_auto_reply', 'auto_reply_kind', 'auto_reply_rule_id', 'template_kind'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', input.conversationId);
    if (input.afterSeq !== undefined) {
      messageQuery = messageQuery.where('seq', '>', input.afterSeq);
    }
    const messages = await messageQuery
      .orderBy('seq', 'desc')
      .limit(CONVERSATION_MESSAGES_MAX)
      .execute();
    const privateReplies = new Map<string, string>();
    if (row.kind === 'comment_thread' && messages.length > 0) {
      const children = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'external_thread_id'])
        .where('org_id', '=', ctx.orgId)
        .where('parent_conversation_id', '=', input.conversationId)
        .where('kind', '=', 'direct')
        .execute();
      for (const child of children) {
        if (child.external_thread_id.startsWith('private:')) {
          privateReplies.set(child.external_thread_id.slice('private:'.length), child.id);
        }
      }
    }
    // Who wrote each customer message: in a comment thread the replies are other people's, not the thread's contact.
    const authorIds = [...new Set(messages.map((m) => m.author_identity_id).filter((id): id is string => id !== null))];
    const authors = new Map<string, { name: string | null; tail: string; avatarDataUrl: string | null }>();
    if (authorIds.length > 0) {
      const { rows: found } = await sql<{
        id: string;
        display_name: string | null;
        external_user_id: string;
        avatar_data_url: string | null;
      }>`
        SELECT i.id, i.display_name, i.external_user_id,
               CASE WHEN i.erased_at IS NULL AND p.erased_at IS NULL THEN i.avatar_data_url ELSE NULL END AS avatar_data_url
          FROM ludy_kernel.conversation_identity i
          LEFT JOIN ludy_kernel.party p ON p.org_id = i.org_id AND p.id = i.party_id
         WHERE i.org_id = ${ctx.orgId}::uuid
           AND i.id = ANY(${authorIds}::uuid[])`.execute(ctx.trx);
      for (const a of found) authors.set(a.id, { name: a.display_name, tail: a.external_user_id.slice(-4), avatarDataUrl: a.avatar_data_url ?? null });
    }
    // The stored and refused attachments of these messages, as the reader's own rule shows them (row-level security: an attachment is read
    // by those who read its message, and by nobody else, whatever route they ask by). Attachments linked to an erased person party or
    // erased conversation identity are never returned.
    const images = new Map<string, ConversationAttachmentView[]>();
    let partyOrIdentityErased = false;
    if (messages.length > 0) {
      if (row.party_id || row.identity_id) {
        const { rows: erasedCheck } = await sql<{ erased: boolean }>`
          SELECT (
            EXISTS (
              SELECT 1 FROM ludy_kernel.party p
               WHERE p.org_id = ${ctx.orgId}::uuid
                 AND p.id = ${row.party_id ?? null}::uuid
                 AND p.erased_at IS NOT NULL
            )
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.conversation_identity i
               LEFT JOIN ludy_kernel.party ip ON ip.org_id = i.org_id AND ip.id = i.party_id
               WHERE i.org_id = ${ctx.orgId}::uuid
                 AND i.id = ${row.identity_id ?? null}::uuid
                 AND (i.erased_at IS NOT NULL OR ip.erased_at IS NOT NULL)
            )
          ) AS erased`.execute(ctx.trx);
        partyOrIdentityErased = erasedCheck[0]?.erased === true;
      }
      if (!partyOrIdentityErased) {
        // Also exclude attachments authored by a commenter whose identity or linked party is erased (comment_thread).
        const erasedAuthorIdentities = new Set<string>();
        const authorIds = [...new Set(messages.map((m) => m.author_identity_id).filter((id): id is string => id !== null))];
        if (authorIds.length > 0) {
          const { rows: erasedAuthors } = await sql<{ id: string }>`
            SELECT i.id
              FROM ludy_kernel.conversation_identity i
              LEFT JOIN ludy_kernel.party p ON p.org_id = i.org_id AND p.id = i.party_id
             WHERE i.org_id = ${ctx.orgId}::uuid
               AND i.id = ANY(${authorIds}::uuid[])
               AND (i.erased_at IS NOT NULL OR p.erased_at IS NOT NULL)`.execute(ctx.trx);
          for (const ea of erasedAuthors) erasedAuthorIdentities.add(ea.id);
        }
        const visibleMessageIds = messages
          .filter((m) => m.author_identity_id === null || !erasedAuthorIdentities.has(m.author_identity_id))
          .map((m) => m.id);
        if (visibleMessageIds.length > 0) {
          const found = await ctx.trx
            .selectFrom('ludy_kernel.conversation_attachment')
            .select([
              'id',
              'message_id',
              'media_kind',
              'state',
              'content_type',
              'file_name',
              'size_bytes',
              'width',
              'height',
              'duration_seconds',
              'failure_code',
              'ai_state',
              'ai_note',
              'ai_tainted',
              'ai_error_code',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('state', 'in', ['stored', 'failed'])
            .where('message_id', 'in', visibleMessageIds)
            .orderBy('created_at')
            .orderBy('id')
            .execute();
          for (const a of found) {
            const list = images.get(a.message_id) ?? [];
            list.push({
              id: a.id,
              mediaKind: a.media_kind as ConversationAttachmentKind,
              state: a.state as 'stored' | 'failed',
              contentType: (a.content_type as ConversationAttachmentType | null) ?? null,
              fileName: a.file_name,
              sizeBytes: a.size_bytes,
              width: a.width,
              height: a.height,
              durationSeconds: a.duration_seconds,
              failureCode: a.failure_code,
              aiState: a.ai_state as ConversationAttachmentAiState,
              aiNote: a.ai_note,
              aiTainted: a.ai_tainted,
              aiErrorCode: a.ai_error_code,
            });
            images.set(a.message_id, list);
          }
        }
      }
    }
    const notes = await ctx.trx
      .selectFrom('ludy_kernel.conversation_note')
      .select(['id', 'author_user_id', 'body', 'created_at', 'actor_origin', 'tainted', 'mentioned_user_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', input.conversationId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const parent = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['parent_conversation_id', 'external_thread_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    let parentId: string | null = null;
    if (parent?.parent_conversation_id) {
      // The parent only when the reader may see it (row-level security).
      const seen = await ctx.trx.selectFrom('ludy_kernel.conversation').select('id').where('org_id', '=', ctx.orgId).where('id', '=', parent.parent_conversation_id).executeTakeFirst();
      parentId = seen?.id ?? null;
    }
    const campaignNames = row.campaign_id ? await campaignNamesOf(ctx, [row.campaign_id]) : undefined;
    const conversation = toSummary(row, campaignNames);
    const connection = await connectionOf(ctx, row.channel_connection_id);
    const rules = connection ? conversationRules(connection.provider) : null;
    // Hide is the provider's rule, and for YouTube (#3808) a grant that holds the comment scope.
    const hideAllowed = Boolean(rules?.canHide) && (connection?.provider !== 'youtube' || connection.scopes.includes(YOUTUBE_COMMENT_SCOPE));
    let reason: ConversationDetail['reply']['reason'] = null;
    const webChatWidgetActive =
      connection?.provider === WEB_CHAT_PROVIDER
        ? Boolean(
            (
              await ctx.trx
                .selectFrom('ludy_kernel.web_chat_widget')
                .select('enabled')
                .where('org_id', '=', ctx.orgId)
                .orderBy('created_at')
                .orderBy('id')
                .limit(1)
                .executeTakeFirst()
            )?.enabled,
          )
        : true;
    if (!connection || connection.status !== 'active' || !webChatWidgetActive) reason = 'channel_inactive';
    else if (
      row.kind === 'lead' ||
      !rules ||
      !rules.kinds.includes(row.kind as ConversationKind) ||
      connection.provider === BIO_INQUIRY_PROVIDER ||
      connection.provider === WEB_INQUIRY_PROVIDER ||
      (connection.provider === 'tiktok_shop' && !connection.scopes.includes(TIKTOK_SHOP_CS_WRITE_SCOPE)) ||
      (parent?.external_thread_id?.startsWith('private:') && row.last_inbound_at === null)
    )
      reason = 'not_supported';
    else if (isReplyWindowClosed(connection.provider, row.kind as ConversationKind, parent?.external_thread_id ?? '', row.reply_window_until, row.last_inbound_at, Date.now())) reason = 'window_closed';
    else reason = (await businessReplyBlock(ctx, row.channel_connection_id, connection.provider, parent?.external_thread_id ?? '', row.reply_window_until, Date.now())) ?? null;
    let gap: ConversationDetail['gap'] = null;
    const lastAt = row.last_message_at;
    if (connection && lastAt) {
      const g = await ctx.trx.selectFrom('ludy_kernel.channel_connection').select(['gap_from', 'gap_to']).where('org_id', '=', ctx.orgId).where('id', '=', row.channel_connection_id).executeTakeFirst();
      if (g?.gap_from && g.gap_to && lastAt.getTime() >= g.gap_from.getTime()) gap = { from: g.gap_from.toISOString(), to: g.gap_to.toISOString() };
    }
    // Vy's draft in play for the last customer message, and the saved replies that answer its words (offered beside it, at most three).
    const draftRow = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select(['id', 'state', 'source', 'body'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', input.conversationId)
      .where('state', 'in', ['requested', 'live'])
      .executeTakeFirst();
    // When polling incrementally with afterSeq and no newer non-auto message arrived in the delta, seek the single latest non-auto message off conversation_message_seq_uq so saved-reply suggestions stay accurate (#8202).
    const lastNonAuto =
      [...messages].find((m) => !m.is_auto_reply) ??
      (input.afterSeq !== undefined
        ? await ctx.trx
            .selectFrom('ludy_kernel.conversation_message')
            .select(['direction', 'platform_removed_at', 'body'])
            .where('org_id', '=', ctx.orgId)
            .where('conversation_id', '=', input.conversationId)
            .where('is_auto_reply', '=', false)
            .orderBy('seq', 'desc')
            .limit(1)
            .executeTakeFirst()
        : undefined);
    const suggestions =
      lastNonAuto && lastNonAuto.direction === 'in' && lastNonAuto.platform_removed_at === null && lastNonAuto.body.trim() !== ''
        ? matchSavedReplies(lastNonAuto.body, await savedRepliesOf(ctx), 3)
        : [];
    // The customer's other threads that this reader may read (row-level security), for the contact panel: what they are, where they stand, and what tells
    // them apart (#3722): the email subject, the first words of the last message and the reader's unread mark, read by the list's own rule in the same
    // statement (at most CONVERSATION_OTHERS_MAX rows, each a seek on the thread's last message and the reader's read mark). The message is read under
    // its own row-level security like the list's preview, and only its head leaves the database: the preview is far shorter than that.
    const otherRows = row.identity_id
      ? await ctx.trx
          .selectFrom('ludy_kernel.conversation as o')
          .innerJoin('ludy_kernel.channel_connection as oc', (j) => j.onRef('oc.org_id', '=', 'o.org_id').onRef('oc.id', '=', 'o.channel_connection_id'))
          .select(['o.id', 'o.kind', 'o.status', 'o.channel_connection_id', 'oc.provider', 'oc.display_name', 'o.last_message_at', 'o.subject', 'o.last_seq'])
          .select([
            sql<string | null>`(SELECT pg_catalog.left(m.body, ${OTHER_PREVIEW_READ_CHARS}) FROM ludy_kernel.conversation_message m
              WHERE m.org_id = o.org_id AND m.conversation_id = o.id ORDER BY m.seq DESC LIMIT 1)`.as('preview'),
            sql<number | null>`(SELECT r.last_read_seq FROM ludy_kernel.conversation_read r
              WHERE r.org_id = o.org_id AND r.conversation_id = o.id AND r.user_id = ${me}::uuid)`.as('read_seq'),
          ])
          .where('o.org_id', '=', ctx.orgId)
          .where('o.identity_id', '=', row.identity_id)
          .where('o.id', '<>', input.conversationId)
          .orderBy(sql`o.last_message_at DESC NULLS LAST`)
          .orderBy('o.id', 'desc')
          .limit(CONVERSATION_OTHERS_MAX)
          .execute()
      : [];
    const shareInfoAllowed = Boolean(
      connection &&
        connection.status === 'active' &&
        connection.provider === 'zalo_oa' &&
        row.kind === 'direct' &&
        reason === null &&
        row.reply_window_until !== null &&
        row.reply_window_until.getTime() > Date.now(),
    );
    const consentRow = await ctx.trx
      .selectFrom('ludy_kernel.contact_share_consent')
      .select(['id', 'source', 'shared_at', 'purpose_text', 'shared_fields', 'pending_phone', 'pending_phone_status'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', input.conversationId)
      .orderBy('shared_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    const shareConsent: ConversationDetail['shareConsent'] = consentRow
      ? {
          id: consentRow.id,
          source: 'zalo_share_info',
          sharedAt: consentRow.shared_at.toISOString(),
          purposeText: consentRow.purpose_text,
          sharedFields: consentRow.shared_fields.filter((f): f is 'name' | 'phone' | 'address' => f === 'name' || f === 'phone' || f === 'address'),
          pendingPhone: consentRow.pending_phone,
          pendingPhoneStatus: consentRow.pending_phone_status as 'none' | 'pending' | 'accepted' | 'dismissed',
        }
      : null;
    const savedReplyContext = await loadSavedReplyContext(ctx, row.party_id, me, {
      kind: row.kind as ConversationKind,
      partyLinkedBy: row.party_linked_by,
      senderUnverified: row.sender_unverified === true,
    });
    let suppressionProposal: ConversationDetail['suppressionProposal'] = null;
    if (row.kind === 'email' && row.campaign_id !== null) {
      const prop = await sql<{ id: string; status: string; detector: string | null }>`
        SELECT id, status, payload ->> 'detector' AS detector
        FROM ludy_kernel.proposal
        WHERE org_id = ${ctx.orgId}::uuid
          AND command = 'email.reply.suppress_approved'
          AND payload ->> 'conversationId' = ${input.conversationId}
        ORDER BY created_at DESC, id DESC
        LIMIT 1`.execute(ctx.trx);
      const p = prop.rows[0];
      if (p) {
        suppressionProposal = {
          id: p.id,
          status: p.status as NonNullable<ConversationDetail['suppressionProposal']>['status'],
          detector: p.detector === 'ai' ? 'ai' : p.detector === 'keyword' ? 'keyword' : null,
        };
      }
    }
    // Deduplicated avatars for additional comment-thread authors (the primary thread contact's avatar lives once on conversation.contact.avatarDataUrl).
    const authorAvatars: Record<string, string> = {};
    for (const [id, info] of authors) {
      if (id !== row.identity_id && info.avatarDataUrl !== null && (row.kind === 'comment_thread' || !partyOrIdentityErased)) {
        authorAvatars[id] = info.avatarDataUrl;
      }
    }
    const postContext = await loadConversationPostContext(ctx, {
      kind: row.kind,
      provider: row.provider,
      channelConnectionId: row.channel_connection_id,
      postId: row.external_post_id,
    });
    return {
      conversation,
      ...(postContext !== null ? { postContext } : {}),
      ...(Object.keys(authorAvatars).length > 0 ? { authorAvatars } : {}),
      ...(suppressionProposal !== null ? { suppressionProposal } : {}),
      others: otherRows.map((o) => ({
        id: o.id,
        kind: o.kind as ConversationKind,
        status: o.status as ConversationSummary['status'],
        channel: { connectionId: o.channel_connection_id, provider: o.provider, displayName: o.display_name },
        lastMessageAt: iso(o.last_message_at),
        subject: o.kind === 'email' ? o.subject : null,
        preview: previewOf(o.preview ?? '', CONVERSATION_OTHER_PREVIEW_CHARS),
        unread: o.last_seq > (o.read_seq ?? 0),
      })),
      draft: draftRow ? { id: draftRow.id, state: draftRow.state as 'requested' | 'live', source: draftRow.source, body: draftRow.state === 'live' ? draftRow.body : null, tainted: true as const } : null,
      suggestions,
      // Oldest first on screen.
      messages: messages
        .reverse()
        .map((m) => ({
          id: m.id,
          seq: m.seq,
          direction: m.direction as 'in' | 'out',
          authorKind: m.author_kind as 'contact' | 'member' | 'system',
          authorUserId: m.author_user_id,
          authorIdentityId: m.author_identity_id,
          authorName: m.author_identity_id ? (authors.get(m.author_identity_id)?.name ?? null) : null,
          authorTail: m.author_identity_id ? (authors.get(m.author_identity_id)?.tail ?? null) : null,
          body: m.body,
          attachments: images.get(m.id) ?? [],
          sentAt: m.sent_at.toISOString(),
          sendState: m.send_state as ConversationDetail['messages'][number]['sendState'],
          sendErrorCode: m.send_error_code,
          hidden: m.hidden_at !== null,
          ...(m.auto_hidden_reason === 'vn_phone' ? { autoHiddenReason: 'vn_phone' as const } : {}),
          hideRequest: m.hide_request as ConversationDetail['messages'][number]['hideRequest'],
          hideErrorCode: m.hide_error_code,
          ...(m.hide_uncertain ? { hideUncertain: true } : {}),
          ...(m.hide_uncertain && m.hide_request === null && m.hide_error_code !== null && m.hide_rejected ? { hideRejected: true } : {}),
          removed: m.platform_removed_at !== null,
          templateKind: m.template_kind === 'zalo_share_info' ? ('zalo_share_info' as const) : null,
          ...(m.is_auto_reply
            ? {
                isAutoReply: true,
                autoReplyKind:
                  m.auto_reply_kind === 'faq'
                    ? ('faq' as const)
                    : m.auto_reply_kind === 'comment_keyword'
                      ? ('comment_keyword' as const)
                      : ('away' as const),
                autoReplyRuleId: m.auto_reply_rule_id ?? null,
              }
            : {}),
          privateReplyConversationId: m.external_message_id ? (privateReplies.get(m.external_message_id) ?? null) : null,
        })),
      notes: notes.map((n) => ({
        id: n.id,
        authorUserId: n.author_user_id,
        body: n.body,
        createdAt: n.created_at.toISOString(),
        actorOrigin: n.actor_origin as 'ui' | 'mcp',
        tainted: n.tainted,
        ...(n.mentioned_user_ids && n.mentioned_user_ids.length > 0 ? { mentionedUserIds: n.mentioned_user_ids } : {}),
      })),
      parentId,
      reply: { allowed: reason === null, reason },
      hideAllowed,
      shareInfoAllowed,
      shareConsent,
      savedReplyContext,
      // A gap the history read could not fill, shown on the threads that were alive after it began.
      gap,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Replying
// ---------------------------------------------------------------------------------------------------------------------

// Marks a thread read by its viewer up to a seq (never backwards, never past the last message).
async function markRead(ctx: CommandContext, conversationId: string, userId: string, seq: number): Promise<void> {
  await ctx.trx
    .insertInto('ludy_kernel.conversation_read')
    .values({ org_id: ctx.orgId, conversation_id: conversationId, user_id: userId, last_read_seq: seq, updated_at: ctx.now })
    .onConflict((oc) =>
      oc.columns(['org_id', 'conversation_id', 'user_id']).doUpdateSet({
        last_read_seq: sql<number>`GREATEST(ludy_kernel.conversation_read.last_read_seq, excluded.last_read_seq)`,
        updated_at: ctx.now,
      }),
    )
    .execute();
}

// A reply that still holds the contact-name placeholder `{tên}` is refused before anything is read or written (#3102): the box fills it when a saved reply
// is picked, so a body that still has it means the fill was skipped, and the braces must never reach a customer. The error names no text.
const refuseUnfilledPlaceholder = (body: string): void => {
  if (hasNamePlaceholder(body)) throw new DomainError('REPLY_PLACEHOLDER', 422, 'Câu trả lời còn chỗ trống {tên} chưa điền, hãy sửa lại trước khi gửi');
};

async function draftContactName(ctx: CommandContext, conversation: Pick<ConversationRow, 'party_id' | 'identity_id'>): Promise<string | null> {
  const party = conversation.party_id
    ? await ctx.trx.selectFrom('ludy_kernel.party').select('name').where('org_id', '=', ctx.orgId).where('id', '=', conversation.party_id).executeTakeFirst()
    : undefined;
  const identity =
    !party?.name?.trim() && conversation.identity_id
      ? await ctx.trx.selectFrom('ludy_kernel.conversation_identity').select('display_name').where('org_id', '=', ctx.orgId).where('id', '=', conversation.identity_id).executeTakeFirst()
      : undefined;
  return contactNameOf({ partyName: party?.name ?? null, displayName: identity?.display_name ?? null });
}

// Re-checks opt-out, Messenger 24-hour window, 180-day cooldown, and in-flight review asks inside the send/retry
// transaction before queueing any reply carrying one of the org's active Google review links (#8180).
async function assertReviewAskAllowedBeforeSend(
  ctx: CommandContext,
  conversation: { kind: string; last_inbound_at: Date | null; party_id: string | null; identity_id: string | null },
  connection: { provider: string },
  body: string | null,
  excludeMessageId?: string,
): Promise<void> {
  if (!body || !hasGoogleReviewLinkMarker(body)) return;
  const allowedPlaceIds = await activeGooglePlaceIds(ctx);
  if (!containsGoogleReviewLink(body, allowedPlaceIds)) return;

  // Meta's extended 7-day HUMAN_AGENT tag is only for customer-initiated support replies, never proactive review asks.
  if (
    connection.provider === 'facebook_page' &&
    conversation.kind === 'direct' &&
    (conversation.last_inbound_at === null || ctx.now.getTime() - conversation.last_inbound_at.getTime() > 24 * HOUR_MS)
  ) {
    throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá 24 giờ cho phép gửi lời mời đánh giá qua Messenger');
  }

  // Even for an unlinked email thread, check marketing/all suppression on the recipient identity address.
  if (conversation.kind === 'email' && conversation.identity_id) {
    const directSuppressed = await sql<{ ok: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM ludy_kernel.conversation_identity ci
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND ci.external_user_id IS NOT NULL
         AND pg_catalog.btrim(ci.external_user_id) <> ''
         AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
        WHERE ci.org_id = ${ctx.orgId}::uuid
          AND ci.id = ${conversation.identity_id}::uuid
          AND ci.provider = 'email'
          AND ci.erased_at IS NULL
      ) AS ok`.execute(ctx.trx);
    if (directSuppressed.rows[0]?.ok) {
      throw new DomainError('REVIEW_ASK_OPTED_OUT', 409, 'Khách hàng này đã từ chối nhận tin mời đánh giá');
    }
  }

  const canonicalId = await resolveCanonicalPartyForConversation(ctx, conversation);
  if (!canonicalId) return;

  await lockCanonicalPartyReviewAsk(ctx, canonicalId);

  const suppressed = await sql<{ ok: boolean }>`
    WITH party_members AS (
      SELECT p.id AS member_party_id, p.email AS member_email
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (COALESCE(p.duplicate_of, p.id) = ${canonicalId}::uuid OR p.company_id = ${canonicalId}::uuid)
    )
    SELECT (
      EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND pm.member_email IS NOT NULL
         AND pg_catalog.btrim(pm.member_email) <> ''
         AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
      )
      OR EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = ${ctx.orgId}::uuid
         AND cp.party_id = pm.member_party_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND pg_catalog.btrim(cp.value_norm) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
      )
      OR EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = ${ctx.orgId}::uuid
         AND ci.party_id = pm.member_party_id
         AND ci.provider = 'email'
         AND ci.erased_at IS NULL
         AND ci.external_user_id IS NOT NULL
         AND pg_catalog.btrim(ci.external_user_id) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
      )
      OR EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.conversation c
          ON c.org_id = ${ctx.orgId}::uuid
         AND c.party_id = pm.member_party_id
        JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = ${ctx.orgId}::uuid
         AND ci.id = c.identity_id
         AND ci.provider = 'email'
         AND ci.erased_at IS NULL
         AND ci.external_user_id IS NOT NULL
         AND pg_catalog.btrim(ci.external_user_id) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
      )
    ) AS ok`.execute(ctx.trx);
  if (suppressed.rows[0]?.ok) {
    throw new DomainError('REVIEW_ASK_OPTED_OUT', 409, 'Khách hàng này đã từ chối nhận tin mời đánh giá');
  }
  const unsubscribed = await unsubscribedEmailPartyIds(ctx, [canonicalId]);
  if (unsubscribed.has(canonicalId)) {
    throw new DomainError('REVIEW_ASK_OPTED_OUT', 409, 'Khách hàng này đã từ chối nhận tin mời đánh giá');
  }

  const cooldownCutoff = new Date(ctx.now.getTime() - REVIEW_ASK_COOLDOWN_DAYS * 24 * HOUR_MS);
  const askedRecently = await sql<{ ok: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.party p
      JOIN ludy_kernel.activity a
        ON a.org_id = ${ctx.orgId}::uuid
       AND a.record_type = 'kernel.party'
       AND a.record_id = p.id
       AND a.kind = ${REVIEW_ASK_ACTIVITY_KIND}
       AND a.occurred_at >= ${cooldownCutoff}::timestamptz
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (COALESCE(p.duplicate_of, p.id) = ${canonicalId}::uuid OR p.company_id = ${canonicalId}::uuid)
    ) AS ok`.execute(ctx.trx);
  if (askedRecently.rows[0]?.ok) {
    throw new DomainError('REVIEW_ASK_ALREADY_SENT', 409, 'Khách hàng này đã được mời đánh giá trong 180 ngày gần đây');
  }

  // Prevent concurrent approvals across two threads of the same canonical customer from both queueing an ask.
  const inFlight = await sql<{ body: string | null }>`
    SELECT m.body
    FROM ludy_kernel.party p
    JOIN ludy_kernel.conversation c
      ON c.org_id = ${ctx.orgId}::uuid
     AND c.party_id = p.id
    JOIN ludy_kernel.conversation_message m
      ON m.org_id = c.org_id
     AND m.conversation_id = c.id
     AND m.direction = 'out'
     AND m.send_state IN ('queued', 'sending', 'unknown')
     AND m.body ILIKE ${GOOGLE_REVIEW_LINK_SQL_PATTERN}
     AND (${excludeMessageId ?? null}::uuid IS NULL OR m.id <> ${excludeMessageId ?? null}::uuid)
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.erased_at IS NULL
      AND (COALESCE(p.duplicate_of, p.id) = ${canonicalId}::uuid OR p.company_id = ${canonicalId}::uuid)
    LIMIT 20`.execute(ctx.trx);
  if (inFlight.rows.some((r) => typeof r.body === 'string' && containsGoogleReviewLink(r.body, allowedPlaceIds))) {
    throw new DomainError('REVIEW_ASK_ALREADY_SENT', 409, 'Khách hàng này đã có lời mời đánh giá đang được gửi');
  }
}

export function conversationReplyCommand(options: ConversationQuotaOptions = {}): CommandDef<any, any> {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.reply',
    input: zConversationReply,
    // Visible to the customer, through a platform call the worker makes after this commits (an effect outside Ludy).
    risk: 'R2',
    sideEffect: 'external',
    access: WRITERS,
    target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
    handler: async (ctx, input): Promise<{ messageId: string; seq: number }> => {
      const me = requireUser(ctx);
      refuseUnfilledPlaceholder(input.body);
      if (await isYoutubeConversation(ctx, input.conversationId)) await lockYoutubeOrgQuota(ctx);
      const conversation = await lockConversation(ctx, input.conversationId);
      await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
      const connection = await connectionOf(ctx, conversation.channel_connection_id);
      if (!connection || connection.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
      if (connection.provider === WEB_CHAT_PROVIDER) {
        const widgetRow = await ctx.trx
          .selectFrom('ludy_kernel.web_chat_widget')
          .select('enabled')
          .where('org_id', '=', ctx.orgId)
          .orderBy('created_at')
          .orderBy('id')
          .limit(1)
          .executeTakeFirst();
        if (!widgetRow?.enabled) {
          throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Khung chat trực tuyến website đang tắt, hãy bật lại trước khi trả lời');
        }
      }
      const rules = conversationRules(connection.provider);
      if (conversation.kind === 'comment_thread' && /\/-\/customer#[A-Za-z0-9_-]{16,}/i.test(input.body)) {
        throw new DomainError('VALIDATION', 422, 'Không thể gửi liên kết cổng khách hàng riêng tư vào bình luận công khai');
      }
      if (conversation.kind === 'lead' || !rules || !rules.kinds.includes(conversation.kind) || connection.provider === BIO_INQUIRY_PROVIDER || connection.provider === WEB_INQUIRY_PROVIDER || (conversation.external_thread_id.startsWith('private:') && conversation.last_inbound_at === null)) {
        throw new DomainError('REPLY_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ trả lời tại đây');
      }
      if (connection.provider === 'tiktok_shop' && !connection.scopes.includes(TIKTOK_SHOP_CS_WRITE_SCOPE)) {
        throw new DomainError('TIKTOK_SHOP_WRITE_SCOPE_MISSING', 409, 'Kết nối TikTok Shop này chưa có quyền trả lời tin nhắn khách hàng; hãy cấp quyền lại');
      }
      const requestedAttachmentIds = input.attachmentIds ?? [];
      if (requestedAttachmentIds.length > 0) {
        const mediaRules = conversationOutboundMediaRules(connection.provider, conversation.kind);
        if (!mediaRules.supported) {
          throw new DomainError('ATTACHMENTS_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ gửi ảnh, PDF hoặc video');
        }
        // Pre-check metadata without FOR UPDATE (ludy_tenant has no UPDATE grant on conversation_outbound_staging).
        // Locking, expiry, ownership, and atomic promotion happen inside conversation_outbound_attachment_attach().
        const stagedRows = await sql<{ id: string; media_kind: string; content_type: string; size_bytes: number }>`
          SELECT s.id, s.media_kind, s.content_type, s.size_bytes
          FROM ludy_kernel.conversation_outbound_staging s
          WHERE s.org_id = ${ctx.orgId}::uuid
            AND s.conversation_id = ${conversation.id}::uuid
            AND s.channel_connection_id = ${conversation.channel_connection_id}::uuid
            AND s.kind = ${conversation.kind}
            AND s.uploaded_by = ${me}::uuid
            AND s.id = ANY(${requestedAttachmentIds}::uuid[])
            AND s.claimed_message_id IS NULL
            AND s.expires_at > ${ctx.now}`.execute(ctx.trx);
        if (stagedRows.rows.length !== requestedAttachmentIds.length) {
          throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm hoặc tệp đã hết hạn');
        }
        for (const row of stagedRows.rows) {
          const mediaKind = row.media_kind as ConversationOutboundMediaKind;
          if (!mediaRules.kinds.includes(mediaKind)) {
            throw new DomainError('ATTACHMENT_KIND_NOT_SUPPORTED', 422, 'Kênh này không hỗ trợ loại tệp đã chọn', { mediaKind });
          }
          if (mediaRules.allowedTypes && !mediaRules.allowedTypes[mediaKind].includes(row.content_type as ConversationOutboundType)) {
            throw new DomainError('INVALID_ATTACHMENT_TYPE', 422, 'Kênh này không hỗ trợ định dạng tệp đã chọn', { contentType: row.content_type });
          }
          const maxBytes = mediaRules.maxBytes[mediaKind];
          if (row.size_bytes > maxBytes) {
            throw new DomainError('ATTACHMENT_TOO_LARGE', 413, 'Tệp đính kèm vượt quá giới hạn dung lượng của kênh này', { maxBytes: String(maxBytes) });
          }
        }
      }
      const replyMax =
        connection.provider === 'facebook_page' && conversation.kind === 'direct'
          ? CONVERSATION_FACEBOOK_DIRECT_MAX
          : connection.provider === 'instagram' && conversation.kind === 'direct'
            ? CONVERSATION_INSTAGRAM_DIRECT_MAX
            : rules.replyMax;
      if (input.body.length > replyMax) throw new DomainError('REPLY_TOO_LONG', 422, `Câu trả lời dài tối đa ${replyMax} ký tự`, { max: String(replyMax) });
      if (isReplyWindowClosed(connection.provider, conversation.kind, conversation.external_thread_id, conversation.reply_window_until, conversation.last_inbound_at, ctx.now.getTime())) {
        throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá thời gian nền tảng cho phép trả lời cuộc trò chuyện này');
      }
      const businessBlock = await businessReplyBlock(ctx, conversation.channel_connection_id, connection.provider, conversation.external_thread_id, conversation.reply_window_until, ctx.now.getTime());
      if (businessBlock) throw businessBlockError(businessBlock);
      if (connection.provider === 'youtube') await refuseWhileYoutubeQuotaSpent(ctx, ctx.now, 'reply', orgBudget);
    // The guarantee against two people answering one customer: a message newer than the one the sender saw.
    if (input.lastSeenSeq !== conversation.last_seq) {
      throw new DomainError('CONVERSATION_MOVED', 409, 'Hội thoại vừa có tin mới, hãy đọc lại trước khi trả lời', { lastSeq: String(conversation.last_seq) });
    }
    await assertReviewAskAllowedBeforeSend(ctx, conversation, connection, input.body);
    // Lock any open drafts of this thread BEFORE inserting the reply message (conversation -> conversation_draft -> new message)
    // so reply_assist_mode, edit_band, and bounded handling timing are recorded atomically without any extra message UPDATE.
    const open = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select(['id', 'state', 'body', 'created_at', 'written_at'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', conversation.id)
      .where('state', 'in', ['requested', 'live'])
      .forUpdate()
      .execute();
    const usedLiveDraft = open.find((d) => d.id === input.draftId && d.state === 'live' && d.body !== null) ?? null;
    const matchedSavedReply =
      !usedLiveDraft && input.savedReplyId
        ? await ctx.trx.selectFrom('ludy_kernel.saved_reply').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.savedReplyId).executeTakeFirst()
        : undefined;
    const replyAssistMode: ConversationReplyAssistMode = usedLiveDraft ? 'ai_draft' : matchedSavedReply ? 'saved_reply' : 'manual';
    const fallbackDraftElapsed = usedLiveDraft
      ? Math.max(0, Math.min(CONVERSATION_REPLY_ELAPSED_MS_MAX, ctx.now.getTime() - (usedLiveDraft.written_at ?? usedLiveDraft.created_at).getTime()))
      : undefined;
    const replyTiming = clampReplyTiming({
      activeMs: input.activeMs,
      elapsedMs: input.elapsedMs ?? fallbackDraftElapsed,
    });
    let editBand: ConversationDraftEditBand | null = null;
    for (const d of open) {
      if (usedLiveDraft && d.id === usedLiveDraft.id && d.body !== null) {
        const contactName = hasNamePlaceholder(d.body) ? await draftContactName(ctx, conversation) : null;
        const size = draftEditSize(d.body, input.body, contactName);
        editBand = classifyDraftEditBand(size, d.body.length, input.body.length);
        await ctx.trx
          .updateTable('ludy_kernel.conversation_draft')
          .set({
            state: 'used',
            body: null,
            draft_length: d.body.length,
            final_length: input.body.length,
            edit_size: size,
            edit_band: editBand,
            active_ms: replyTiming.activeMs,
            elapsed_ms: replyTiming.elapsedMs,
            decided_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', d.id)
          .execute();
      } else {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_draft')
          .set({ state: 'discarded', discard_reason: d.state === 'live' ? 'manual_reply' : null, body: null, decided_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', d.id)
          .execute();
      }
    }
    const isWebChat = connection.provider === WEB_CHAT_PROVIDER;
    const seq = conversation.last_seq + 1;
    const message = await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        channel_connection_id: conversation.channel_connection_id,
        kind: conversation.kind,
        seq,
        direction: 'out',
        sent_at: ctx.now,
        received_at: ctx.now,
        author_kind: 'member',
        author_user_id: me,
        body: input.body,
        send_state: isWebChat ? 'sent' : 'queued',
        send_attempt: 1,
        tainted: false,
        reply_assist_mode: replyAssistMode,
        reply_draft_id: usedLiveDraft ? usedLiveDraft.id : null,
        reply_active_ms: replyTiming.activeMs,
        reply_elapsed_ms: replyTiming.elapsedMs,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (requestedAttachmentIds.length > 0) {
      try {
        await sql`
          SELECT * FROM ludy_kernel.conversation_outbound_attachment_attach(
            ${conversation.id}::uuid,
            ${message.id}::uuid,
            ${requestedAttachmentIds}::uuid[]
          )`.execute(ctx.trx);
      } catch (error) {
        const pgCode = (error as { code?: string } | null)?.code;
        if (pgCode === 'P0002') throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm hoặc tệp đã hết hạn');
        if (pgCode === '42501') throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gửi tệp đính kèm trong hội thoại này');
        if (pgCode === '22023') throw new DomainError('VALIDATION', 422, 'Danh sách tệp đính kèm không hợp lệ');
        throw error;
      }
    }
    const isMcpWrite = await inMcpEngageWrite(ctx);
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        last_seq: seq,
        last_message_at: ctx.now,
        status: 'pending',
        resolved_at: null,
        resolved_by: null,
        // Answering a thread nobody holds takes it; one held by another stays theirs.
        assignee_user_id: conversation.assignee_user_id ?? me,
        ...(isMcpWrite ? {} : { assignment_manual: true }),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();
    await markRead(ctx, conversation.id, me, seq);
    // The replier is no longer typing: their "is replying" marker goes with the send.
    await ctx.trx.deleteFrom('ludy_kernel.conversation_composing').where('org_id', '=', ctx.orgId).where('conversation_id', '=', conversation.id).where('user_id', '=', me).execute();
    if (input.savedReplyId) {
      await ctx.trx.updateTable('ludy_kernel.saved_reply').set({ use_count: sql<number>`use_count + 1` }).where('org_id', '=', ctx.orgId).where('id', '=', input.savedReplyId).execute();
    }
    if (conversation.kind === 'email') await queueEmailReply(ctx, conversation, message.id, input.body);
    else if (isWebChat) await recordReviewAskSentIfNeeded(ctx, message.id);
    else await ctx.emit(REPLY_QUEUED, { conversationId: conversation.id, messageId: message.id, connectionId: conversation.channel_connection_id });
    ctx.audit({
      conversation_id: conversation.id,
      message_id: message.id,
      length: input.body.length,
      ...(requestedAttachmentIds.length > 0 ? { attachment_count: requestedAttachmentIds.length } : {}),
      assist_mode: replyAssistMode,
      ...(usedLiveDraft ? { draft_id: usedLiveDraft.id, edit_band: editBand } : {}),
    });
    return { messageId: message.id, seq };
    },
  });
}
export const conversationReply: CommandDef<any, any> = conversationReplyCommand();

// Sends a one-shot private reply in Messenger or Instagram to a customer's comment (CV4, #2308, plan section 7): opens a `direct`
// conversation linked to the comment thread (`parent_conversation_id`) with `external_thread_id = 'private:' + comment.external_message_id`
// and `reply_window_until = comment.sent_at + 7d`, queues the message, and emits `REPLY_QUEUED`. When the customer answers in Messenger
// or Instagram and no separate PSID/IGSID thread exists yet, their answer links into this private-reply conversation so the comment link,
// assignee, and reply history stay intact.
export const conversationReplyPrivately = defineCommand({
  name: 'kernel.conversation.reply_privately',
  input: zConversationPrivateReply,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
  handler: async (ctx, input): Promise<ConversationPrivateReplied> => {
    const me = requireUser(ctx);
    refuseUnfilledPlaceholder(input.body);
    const initial = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message as m')
      .innerJoin('ludy_kernel.conversation as c', (join) => join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'))
      .select(['m.conversation_id', 'm.author_identity_id', 'c.identity_id as parent_identity_id'])
      .where('m.org_id', '=', ctx.orgId)
      .where('m.id', '=', input.messageId)
      .executeTakeFirst();
    if (!initial) throw messageNotFound();
    // Acquire the identity-id advisory lock before locking conversation/identity rows so roles that cannot read conversation_identity
    // via RLS (such as desk.agent) serialize cleanly with conversationEraseContact before any row lock or FK KEY SHARE check.
    const identityPeekId = initial.author_identity_id ?? initial.parent_identity_id;
    if (identityPeekId) await lockIdentityIds(ctx, [identityPeekId]);
    // Lock the parent conversation before locking the comment row to match conversationEraseContact's lock order and avoid 40P01 deadlocks.
    const parentConv = await lockConversation(ctx, initial.conversation_id);
    const comment = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'conversation_id', 'channel_connection_id', 'kind', 'direction', 'external_message_id', 'author_identity_id', 'sent_at', 'platform_removed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('conversation_id', '=', parentConv.id)
      .forUpdate()
      .executeTakeFirst();
    if (!comment) throw messageNotFound();
    if ((comment.author_identity_id ?? parentConv.identity_id) !== identityPeekId) {
      throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
    }
    if (comment.kind !== 'comment_thread' || comment.direction !== 'in' || comment.platform_removed_at !== null || !comment.external_message_id) {
      throw new DomainError('REPLY_NOT_SUPPORTED', 409, 'Chỉ có thể trả lời riêng cho bình luận của khách hàng');
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status', 'scopes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', comment.channel_connection_id)
      .executeTakeFirst();
    if (!connection || connection.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    }
    if (connection.provider !== 'facebook_page' && connection.provider !== 'instagram' && connection.provider !== 'sandbox') {
      throw new DomainError('REPLY_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ trả lời riêng cho bình luận');
    }
    if (connection.provider === 'facebook_page' && !connection.scopes.includes('pages_messaging')) {
      throw new DomainError('CHANNEL_SCOPE_MISSING', 409, 'Trang Facebook chưa cấp quyền nhắn tin Messenger (pages_messaging), hãy kết nối lại kênh');
    }
    if (connection.provider === 'instagram' && !connection.scopes.includes('instagram_manage_messages')) {
      throw new DomainError('CHANNEL_SCOPE_MISSING', 409, 'Tài khoản Instagram chưa cấp quyền nhắn tin (instagram_manage_messages), hãy kết nối lại kênh');
    }
    if (connection.provider === 'instagram' && input.body.length > CONVERSATION_INSTAGRAM_DIRECT_MAX) {
      throw new DomainError('REPLY_TOO_LONG', 422, `Câu trả lời dài tối đa ${CONVERSATION_INSTAGRAM_DIRECT_MAX} ký tự`, { max: String(CONVERSATION_INSTAGRAM_DIRECT_MAX) });
    }
    if (ctx.now.getTime() - comment.sent_at.getTime() > 7 * 24 * HOUR_MS) {
      throw new DomainError('PRIVATE_REPLY_WINDOW_CLOSED', 409, 'Đã quá 7 ngày kể từ khi khách bình luận, Meta không còn cho phép trả lời riêng');
    }
    const access = await sql<{ ok: boolean }>`SELECT ludy_kernel.conversation_access('direct', ${connection.id}::uuid, true) AS ok`.execute(ctx.trx);
    if (!access.rows[0]?.ok) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền gửi tin nhắn riêng trên kênh này');
    }
    const identityId = comment.author_identity_id ?? parentConv.identity_id;
    if (!identityId) {
      throw new DomainError('NO_RECIPIENT', 409, 'Bình luận này không có thông tin người gửi để trả lời riêng');
    }
    const linked = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['party_id', 'party_linked_by'])
      .where('org_id', '=', ctx.orgId)
      .where('identity_id', '=', identityId)
      .where('kind', '=', 'direct')
      .where('party_id', 'is not', null)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const externalThreadId = `private:${comment.external_message_id}`;
    const privateReplyDeadline = new Date(comment.sent_at.getTime() + 7 * 24 * HOUR_MS);
    await ctx.trx
      .insertInto('ludy_kernel.conversation')
      .values({
        org_id: ctx.orgId,
        channel_connection_id: connection.id,
        kind: 'direct',
        external_thread_id: externalThreadId,
        external_post_id: parentConv.external_post_id,
        parent_conversation_id: parentConv.id,
        identity_id: identityId,
        party_id: linked?.party_id ?? null,
        party_linked_by: linked?.party_linked_by ?? null,
        reply_window_until: privateReplyDeadline,
        status: 'pending',
        assignee_user_id: me,
        assignment_manual: true,
        opened_at: ctx.now,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id', 'kind', 'external_thread_id']).doNothing())
      .execute();
    const directConv = (await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(CONVERSATION_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connection.id)
      .where('kind', '=', 'direct')
      .where('external_thread_id', '=', externalThreadId)
      .forUpdate()
      .executeTakeFirstOrThrow()) as ConversationRow;
    const existingMsg = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', directConv.id)
      .where('direction', '=', 'out')
      .where('send_state', 'in', ['queued', 'sending', 'sent', 'unknown'])
      .limit(1)
      .executeTakeFirst();
    if (existingMsg) {
      throw new DomainError('PRIVATE_REPLY_ALREADY_SENT', 409, 'Bình luận này đã được gửi tin nhắn trả lời riêng');
    }
    const seq = directConv.last_seq + 1;
    const message = await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: directConv.id,
        channel_connection_id: connection.id,
        kind: 'direct',
        seq,
        direction: 'out',
        sent_at: ctx.now,
        received_at: ctx.now,
        author_kind: 'member',
        author_user_id: me,
        body: input.body,
        send_state: 'queued',
        send_attempt: 1,
        tainted: false,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        last_seq: seq,
        last_message_at: ctx.now,
        reply_window_until: directConv.reply_window_until ?? privateReplyDeadline,
        status: 'pending',
        resolved_at: null,
        resolved_by: null,
        assignee_user_id: directConv.assignee_user_id ?? me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', directConv.id)
      .execute();
    await markRead(ctx, directConv.id, me, seq);
    await ctx.emit(REPLY_QUEUED, { conversationId: directConv.id, messageId: message.id, connectionId: connection.id });
    ctx.audit({
      conversation_id: directConv.id,
      parent_conversation_id: parentConv.id,
      comment_message_id: comment.id,
      message_id: message.id,
      length: input.body.length,
    });
    return { conversationId: directConv.id, messageId: message.id, seq };
  },
});

// An email reply (#2439) is a mail of the kernel pipeline (ADR-0034), queued in the transaction that wrote the message: the mail queue renders
// it from the template, sends it once, and records the outcome, which settles the message (settleEmailReply in mail.ts). The mail's own
// Message-ID becomes the message's external id, so the customer's next reply, which names it, finds this thread. In-Reply-To names the customer's
// last mail and References the chain it carried, so the customer's client threads the answer.
export { EMAIL_REPLY_SOURCE };
export const EMAIL_REPLY_TEMPLATE = 'kernel.conversation_reply';
async function queueEmailReply(ctx: CommandContext, conversation: ConversationRow, messageId: string, body: string): Promise<void> {
  const to = conversation.identity_id
    ? await ctx.trx.selectFrom('ludy_kernel.conversation_identity').select('external_user_id').where('org_id', '=', ctx.orgId).where('id', '=', conversation.identity_id).executeTakeFirst()
    : undefined;
  if (!to) throw new DomainError('NO_RECIPIENT', 409, 'Hội thoại này chưa có địa chỉ người nhận');
  const last = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(['external_message_id', 'email_refs'])
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', conversation.id)
    .where('direction', '=', 'in')
    .where('external_message_id', 'is not', null)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  const refs = last?.external_message_id ? [...new Set([...last.email_refs, last.external_message_id])].slice(-EMAIL_REFS_MAX) : [];
  const meta = await ctx.trx
    .selectFrom('ludy_kernel.conversation')
    .innerJoin('ludy_kernel.tenant', 'ludy_kernel.tenant.org_id', 'ludy_kernel.conversation.org_id')
    .select(['ludy_kernel.conversation.subject as subject', 'ludy_kernel.tenant.name as org_name'])
    .where('ludy_kernel.conversation.org_id', '=', ctx.orgId)
    .where('ludy_kernel.conversation.id', '=', conversation.id)
    .executeTakeFirstOrThrow();
  const subject = meta.subject ? (/^\s*re:/i.test(meta.subject) ? meta.subject : `Re: ${meta.subject}`) : `Trả lời từ ${meta.org_name}`;
  const mail = await createMailMessage(ctx, {
    stream: 'transactional',
    source: EMAIL_REPLY_SOURCE,
    sourceId: messageId,
    templateKey: EMAIL_REPLY_TEMPLATE,
    to: to.external_user_id,
    subject: subject.slice(0, 300),
    payload: { org: meta.org_name, text: body, inReplyTo: last?.external_message_id ?? null, references: refs },
    status: 'queued',
  });
  await ctx.trx
    .updateTable('ludy_kernel.conversation_message')
    .set({ external_message_id: mail.messageIdHeader, ...(mail.status === 'suppressed' ? { send_state: 'failed', send_error_code: 'SUPPRESSED' } : {}) })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', messageId)
    .execute();
}

export interface ReplyWorkAttachment {
  id: string;
  mediaKind: ConversationOutboundMediaKind;
  contentType: ConversationOutboundType;
  fileName: string | null;
  sizeBytes: number;
  sha256: string;
  generation: string;
  storageKey: string;
}

export interface ReplyWork {
  action: 'none' | 'call';
  reason?: 'in_flight' | 'settled' | 'channel_inactive' | 'quota_blocked' | 'quota_org_budget';
  messageId?: string;
  callKey?: string;
  provider?: string;
  connectionId?: string;
  connectionVersion?: string;
  kind?: Exclude<ConversationKind, 'email' | 'lead'>;
  threadId?: string;
  postId?: string | null;
  contactId?: string;
  lastInboundAt?: string | null;
  text?: string;
  attachments?: ReplyWorkAttachment[];
  isAutoReply?: boolean;
  shareInfoCard?: { title: string; subtitle: string };
}

const replyCallKey = (messageId: string, attempt: number): string => `conversation.reply:${messageId}:${attempt}`;

// A call a worker began and never finished is a person's to settle after this long: the message says so (unknown).
async function staleCall(ctx: CommandContext, key: string): Promise<boolean> {
  const call = await ctx.trx
    .selectFrom('ludy_kernel.external_call')
    .select(['state', 'started_at'])
    .where('org_id', '=', ctx.orgId)
    .where('key', '=', key)
    .executeTakeFirst();
  return !call || (call.state === 'started' && ctx.now.getTime() - call.started_at.getTime() > CONVERSATION_CALL_STALE_MS);
}

// Decides whether the worker sends a reply now, and records the call as started first (committed before the platform is
// called). A message already being sent, or settled, is not sent again.
export function conversationReplyBeginCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.reply_begin',
    input: z.strictObject({ messageId: zId }),
    // Commits the call as started; the worker then makes it, an effect outside Ludy.
    risk: 'R2',
    sideEffect: 'external',
    access: 'system',
    target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
    handler: async (ctx, input): Promise<ReplyWork> => {
      requireSystem(ctx);
      const message = await lockMessage(ctx, input.messageId);
      if (message.direction !== 'out') return { action: 'none', reason: 'settled' };
      // Email replies go through the mail queue and lead threads are read-only: there is no platform reply call here.
      if (message.kind === 'email' || message.kind === 'lead') return { action: 'none', reason: 'settled' };
      if (message.send_state === 'sending') {
        if (await staleCall(ctx, replyCallKey(message.id, message.send_attempt))) {
          await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'unknown', send_error_code: 'WORKER_LOST' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
          await ctx.trx
            .updateTable('ludy_kernel.external_call')
            .set({ state: 'ambiguous', error_kind: 'unknown', error_code: 'WORKER_LOST', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('key', '=', replyCallKey(message.id, message.send_attempt))
            .where('state', '=', 'started')
            .execute();
          return { action: 'none', reason: 'settled' };
        }
        return { action: 'none', reason: 'in_flight' };
      }
      if (message.send_state !== 'queued') return { action: 'none', reason: 'settled' };
      const updateCommentKeywordLog = async (status: 'failed' | 'skipped', reasonCode: string): Promise<void> => {
        if (!message.is_auto_reply || message.auto_reply_kind !== 'comment_keyword') return;
        await ctx.trx
          .updateTable('ludy_kernel.conversation_comment_log')
          .set({ status, reason_code: reasonCode, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('action_kind', '=', 'private_reply')
          .where('dm_message_id', '=', message.id)
          .execute();
      };
      const connection = await connectionOf(ctx, message.channel_connection_id);
      if (!connection || connection.status !== 'active' || !conversationRules(connection.provider)) {
        await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'CHANNEL_NOT_ACTIVE' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
        await updateCommentKeywordLog('failed', 'CHANNEL_NOT_ACTIVE');
        return { action: 'none', reason: 'channel_inactive' };
      }
      // Fail fast without calling YouTube when Google's quota was already exhausted by an earlier reply/poll,
      // or when the org's daily fair-share budget can no longer fit this reply (#3149).
      if (connection.provider === 'youtube') {
        const org = await youtubeOrgQuota(ctx, ctx.now);
        const check = youtubeOrgBudgetAllowed(org, ctx.now, YOUTUBE_REPLY_UNITS, orgBudget);
        if (!check.allowed) {
          await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'YOUTUBE_QUOTA' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
          return { action: 'none', reason: check.reason === 'blocked' ? 'quota_blocked' : 'quota_org_budget' };
        }
      }
    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .innerJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'ludy_kernel.conversation.org_id').onRef('i.id', '=', 'ludy_kernel.conversation.identity_id'))
      .select([
        'ludy_kernel.conversation.external_thread_id as thread',
        'ludy_kernel.conversation.external_post_id as post',
        'ludy_kernel.conversation.last_inbound_at as lastInboundAt',
        'ludy_kernel.conversation.identity_id as identityId',
        'i.external_user_id as contact',
        'i.party_id as partyId',
        'i.erased_at as contactErasedAt',
      ])
      .where('ludy_kernel.conversation.org_id', '=', ctx.orgId)
      .where('ludy_kernel.conversation.id', '=', message.conversation_id)
      .executeTakeFirst();
    if (!conversation) {
      await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'NO_CONTACT' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
      await updateCommentKeywordLog('failed', 'NO_CONTACT');
      return { action: 'none', reason: 'settled' };
    }
    // An account stopped (or disconnected, or without the right to reply) after the reply was queued: nothing is sent through it.
    const threadRow = await ctx.trx.selectFrom('ludy_kernel.conversation').select('reply_window_until').where('org_id', '=', ctx.orgId).where('id', '=', message.conversation_id).executeTakeFirst();
    const businessBlock = await businessReplyBlock(ctx, message.channel_connection_id, connection.provider, conversation.thread, threadRow?.reply_window_until ?? null, ctx.now.getTime());
    if (businessBlock && businessBlock !== 'window_closed') {
      const errCode = businessBlockError(businessBlock).code;
      await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: errCode }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
      await updateCommentKeywordLog('failed', errCode);
      return { action: 'none', reason: 'settled' };
    }
    // Automated replies on Meta channels:
    // - Away/FAQ replies on Messenger MUST stay within Meta's 24h standard window and NEVER use HUMAN_AGENT (#6830).
    // - Comment-to-DM private replies (`auto_reply_kind === 'comment_keyword'`) use Meta's 7-day private-reply
    //   window (`private:<commentId>`, `reply_window_until`) and recheck enabled setting, contact erasure,
    //   synthetic `commenter:` recipient, and keyed-hash opt-out right before send (#12845).
    if (message.is_auto_reply && (connection.provider === 'facebook_page' || connection.provider === 'instagram')) {
      if (message.auto_reply_kind === 'comment_keyword') {
        const windowEndMs = threadRow?.reply_window_until ? threadRow.reply_window_until.getTime() : Number.NaN;
        if (!conversation.thread.startsWith('private:') || !Number.isFinite(windowEndMs) || windowEndMs <= ctx.now.getTime()) {
          await ctx.trx
            .updateTable('ludy_kernel.conversation_message')
            .set({ send_state: 'failed', send_error_code: 'PRIVATE_REPLY_WINDOW_CLOSED' })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', message.id)
            .execute();
          await updateCommentKeywordLog('failed', 'PRIVATE_REPLY_WINDOW_CLOSED');
          return { action: 'none', reason: 'settled' };
        }
        const commentSetting = await ctx.trx
          .selectFrom('ludy_kernel.conversation_setting')
          .select('comment_auto_dm_enabled')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (!commentSetting?.comment_auto_dm_enabled) {
          await ctx.trx
            .updateTable('ludy_kernel.conversation_message')
            .set({ send_state: 'failed', send_error_code: 'COMMENT_AUTO_DM_DISABLED' })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', message.id)
            .execute();
          await updateCommentKeywordLog('skipped', 'disabled');
          return { action: 'none', reason: 'settled' };
        }
        if (conversation.contactErasedAt !== null || !conversation.contact || conversation.contact.startsWith('commenter:')) {
          const skipReason = conversation.contact?.startsWith('commenter:') ? 'no_recipient' : 'contact_erased';
          await ctx.trx
            .updateTable('ludy_kernel.conversation_message')
            .set({ send_state: 'failed', send_error_code: 'COMMENT_DM_CONTACT_UNAVAILABLE' })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', message.id)
            .execute();
          await updateCommentKeywordLog('skipped', skipReason);
          return { action: 'none', reason: 'settled' };
        }
        const optedOutNow = await isCommentContactOptedOut(ctx, {
          channelConnectionId: message.channel_connection_id,
          externalUserId: conversation.contact,
          identityId: conversation.identityId,
          partyId: conversation.partyId,
        });
        if (optedOutNow) {
          await ctx.trx
            .updateTable('ludy_kernel.conversation_message')
            .set({ send_state: 'failed', send_error_code: 'COMMENT_DM_OPTED_OUT' })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', message.id)
            .execute();
          await updateCommentKeywordLog('skipped', 'opted_out');
          return { action: 'none', reason: 'settled' };
        }
      } else if (connection.provider === 'facebook_page') {
        const lastInboundMs = conversation.lastInboundAt ? conversation.lastInboundAt.getTime() : Number.NaN;
        if (!Number.isFinite(lastInboundMs) || ctx.now.getTime() - lastInboundMs > 24 * HOUR_MS) {
          await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'AWAY_REPLY_WINDOW_CLOSED' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
          return { action: 'none', reason: 'settled' };
        }
      }
    }
    // Fixed Zalo OA share-info card (#8183): enforce active 48h free window at send time too and read owner-configured copy from DB.
    let shareInfoCard: { title: string; subtitle: string } | undefined;
    if (message.template_kind === 'zalo_share_info') {
      if (connection.provider !== 'zalo_oa' || message.kind !== 'direct') {
        await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'SHARE_INFO_NOT_SUPPORTED' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
        return { action: 'none', reason: 'settled' };
      }
      if (!threadRow?.reply_window_until || threadRow.reply_window_until.getTime() <= ctx.now.getTime()) {
        await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: 'REPLY_WINDOW_CLOSED' }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
        return { action: 'none', reason: 'settled' };
      }
      // Derive the card copy from the snapshotted message.body so approved copy, sent Zalo request_user_info payload,
      // and recorded Decree 13 purpose_text stay identical even if settings are edited mid-flight (#8183).
      const nl = message.body.indexOf('\n');
      const snapTitle = nl > 0 ? message.body.slice(0, nl).trim() : '';
      const snapSubtitle = nl > 0 ? message.body.slice(nl + 1).trim() : '';
      if (snapTitle.length > 0 && snapSubtitle.length > 0) {
        shareInfoCard = { title: snapTitle, subtitle: snapSubtitle };
      } else {
        const setting = await zaloShareInfoSettingOf(ctx);
        shareInfoCard = { title: setting.title, subtitle: setting.subtitle };
      }
    }
    const confirmedAttachmentIds = message.attachments;
    const attachments: ReplyWorkAttachment[] = [];
    if (confirmedAttachmentIds.length > 0) {
      const uniqueConfirmedIds = [...new Set(confirmedAttachmentIds)];
      const storedAttachments = await ctx.trx
        .selectFrom('ludy_kernel.conversation_attachment')
        .select(['id', 'media_kind', 'content_type', 'file_name', 'size_bytes', 'sha256', 'generation', 'storage_key'])
        .where('org_id', '=', ctx.orgId)
        .where('message_id', '=', message.id)
        .where('state', '=', 'stored')
        .where('id', 'in', uniqueConfirmedIds)
        .execute();
      const storedById = new Map(storedAttachments.map((a) => [a.id, a]));
      const failMissingAttachment = async (): Promise<ReplyWork> => {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({ send_state: 'failed', send_error_code: 'ATTACHMENT_MISSING' })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', message.id)
          .execute();
        await updateCommentKeywordLog('failed', 'ATTACHMENT_MISSING');
        return { action: 'none', reason: 'settled' };
      };
      if (uniqueConfirmedIds.length !== confirmedAttachmentIds.length || storedAttachments.length !== confirmedAttachmentIds.length) {
        return failMissingAttachment();
      }
      for (const confirmedId of confirmedAttachmentIds) {
        const a = storedById.get(confirmedId);
        const mediaKindValid =
          a !== undefined &&
          (a.media_kind === 'image' || a.media_kind === 'file' || a.media_kind === 'video');
        const contentTypeMatchesKind =
          a !== undefined &&
          a.content_type !== null &&
          isConversationOutboundType(a.content_type) &&
          ((a.media_kind === 'image' && (CONVERSATION_IMAGE_TYPES as readonly string[]).includes(a.content_type)) ||
            (a.media_kind === 'file' && (CONVERSATION_OUTBOUND_FILE_TYPES as readonly string[]).includes(a.content_type)) ||
            (a.media_kind === 'video' && (CONVERSATION_VIDEO_TYPES as readonly string[]).includes(a.content_type)));
        if (
          !a ||
          !mediaKindValid ||
          !contentTypeMatchesKind ||
          typeof a.size_bytes !== 'number' ||
          !Number.isInteger(a.size_bytes) ||
          a.size_bytes <= 0 ||
          typeof a.sha256 !== 'string' ||
          a.sha256.length === 0 ||
          typeof a.generation !== 'string' ||
          a.generation.length === 0 ||
          typeof a.storage_key !== 'string' ||
          a.storage_key.length === 0
        ) {
          return failMissingAttachment();
        }
        attachments.push({
          id: a.id,
          mediaKind: a.media_kind as ConversationOutboundMediaKind,
          contentType: a.content_type as ConversationOutboundType,
          fileName: a.file_name,
          sizeBytes: a.size_bytes,
          sha256: a.sha256,
          generation: a.generation,
          storageKey: a.storage_key,
        });
      }
    }
    const callKey = replyCallKey(message.id, message.send_attempt);
    await ctx.trx
      .insertInto('ludy_kernel.external_call')
      .values({ org_id: ctx.orgId, key: callKey, module: 'kernel', target: connection.provider, step: 'reply', retry_safety: 'reconcile_only', started_at: ctx.now })
      .execute();
    await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'sending', send_error_code: null }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
    ctx.audit({ message_id: message.id, attempt: message.send_attempt });
    // Once a customer has answered a private-reply thread in Messenger/Instagram (`lastInboundAt !== null`), send follow-up replies
    // to their PSID/IGSID (`conversation.contact`) instead of re-sending `recipient.comment_id`.
    const threadId = conversation.thread.startsWith('private:') && conversation.lastInboundAt !== null ? conversation.contact : conversation.thread;
    return {
      action: 'call',
      messageId: message.id,
      callKey,
      provider: connection.provider,
      connectionId: connection.id,
      connectionVersion: connection.updated_at.toISOString(),
      kind: message.kind,
      threadId,
      postId: conversation.post,
      contactId: conversation.contact,
      lastInboundAt: conversation.lastInboundAt ? conversation.lastInboundAt.toISOString() : null,
      text: message.body,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(message.is_auto_reply ? { isAutoReply: true } : {}),
      ...(shareInfoCard ? { shareInfoCard } : {}),
    };
    },
  });
}
export const conversationReplyBegin = conversationReplyBeginCommand();

const zErrorKind = z.enum(['token_expired', 'permission', 'bad_request', 'rate_limited', 'transient']);
// What a call row keeps of the platform's id of an accepted reply: only for Telegram, the part after the last colon.
// Telegram prefixes ids with the chat id (and business connection id), which names the customer, and a finished call
// row never changes and stays after customer erasure: so only Telegram's message id is kept there. Other providers
// (such as Bluesky `at://` and LinkedIn `urn:`) keep their full id without truncation (#3150 item 8). The message
// itself always keeps the whole id (that is how a repeat echo is detected) and goes with the thread.
const callRefOf = (provider: string | undefined, externalId: string): string =>
  provider === 'telegram' ? externalId.slice(externalId.lastIndexOf(':') + 1) || externalId : externalId;
// What a call row is set to once its outcome is known (external_call's own columns).
interface CallSet {
  state: 'succeeded' | 'failed' | 'ambiguous' | 'started';
  error_kind?: z.infer<typeof zErrorKind> | 'unknown';
  error_code?: string;
  external_ref?: string;
}
const zCallResult = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('accepted'),
    externalId: z.string().min(1).max(300),
    externalIds: z.array(z.string().min(1).max(300)).min(1).max(6).optional(),
    recipientId: z.string().min(1).max(200).refine((value) => !value.includes('\u0000'), 'NUL character').optional(),
  }),
  z.strictObject({ kind: z.literal('rejected'), error: zErrorKind, code: z.string().max(200).optional(), retryAt: z.iso.datetime({ offset: true }).optional() }),
  z.strictObject({ kind: z.literal('unknown'), code: z.string().max(200).optional(), externalIds: z.array(z.string().min(1).max(300)).min(1).max(6).optional() }),
]);

// Stores what the platform answered for a reply; an answer for a call that is no longer the message's current one changes
// nothing.
// A reply YouTube accepted cost 50 units of the project's day [O]: counted beside the connection's polling budget, so the screen shows what was spent.
// The connection's row is locked only for a YouTube one, which has a quota to add to: a reply on any other channel must not hold a channel's row after
// it holds a message's (a disconnect with erase holds the channel's and then deletes messages: the same two rows in the other order).
async function countYoutubeReplyUnits(ctx: CommandContext, connectionId: string, units: number = YOUTUBE_REPLY_UNITS): Promise<void> {
  if ((await youtubeQuotaRow(ctx, connectionId, false))?.provider !== 'youtube') return;
  const row = await youtubeQuotaRow(ctx, connectionId, true);
  if (row?.provider !== 'youtube') return;
  const q = youtubeQuotaNow({ resetAt: row.quota_reset_at, pollUnits: row.quota_poll_units, replyUnits: row.quota_reply_units, blockedUntil: row.quota_blocked_until }, ctx.now);
  await ctx.trx
    .updateTable('ludy_kernel.channel_connection')
    .set({ quota_reset_at: q.resetAt, quota_poll_units: q.pollUnits, quota_reply_units: q.replyUnits + units })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .execute();
}

export const conversationReplyRecord = defineCommand({
  name: 'kernel.conversation.reply_record',
  input: z.strictObject({ messageId: zId, callKey: z.string().min(1).max(300), result: zCallResult }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
  handler: async (ctx, input): Promise<{ state: string }> => {
    requireSystem(ctx);
    // A YouTube reply adds to the connection's quota under its row's lock (countYoutubeReplyUnits). The erase of a channel locks the channel's row and
    // then deletes its messages, so this takes the two in the same order (channel, then message) for YouTube: otherwise the two could wait for each other.
    const own = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['channel_connection_id', 'conversation_id', 'send_attempt', 'send_state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    const ownChannel = own ? await youtubeQuotaRow(ctx, own.channel_connection_id, false) : undefined;
    if (own && ownChannel?.provider === 'youtube') await youtubeQuotaRow(ctx, own.channel_connection_id, true);
    if (own && input.result.kind !== 'rejected') await lockRemovalSync(ctx, own.channel_connection_id);
    let psidIdentity: { id: string; party_id: string | null } | undefined;
    let privateConv: ConversationRow | undefined;
    if (
      own &&
      ownChannel &&
      input.result.kind === 'accepted' &&
      input.result.recipientId &&
      input.callKey === replyCallKey(input.messageId, own.send_attempt) &&
      (own.send_state === 'sending' || own.send_state === 'unknown' || own.send_state === 'sent')
    ) {
      const candidate = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'identity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', own.conversation_id)
        .where('kind', '=', 'direct')
        .where('external_thread_id', 'like', 'private:%')
        .executeTakeFirst();
      if (candidate && !TOMBSTONE_KEY_RE.test(input.result.recipientId)) {
        const oldIdentity = candidate.identity_id
          ? await ctx.trx
              .selectFrom('ludy_kernel.conversation_identity')
              .select('display_name')
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', candidate.identity_id)
              .executeTakeFirst()
          : undefined;
        // Acquire locks in the same order as ingestEvent (conversation_identity -> conversation -> conversation_message).
        const accountScope = conversationAccountScope(ownChannel.provider, { id: own.channel_connection_id, external_account_id: ownChannel.external_account_id });
        psidIdentity = await ctx.trx
          .insertInto('ludy_kernel.conversation_identity')
          .values({
            org_id: ctx.orgId,
            provider: ownChannel.provider,
            account_scope: accountScope,
            external_user_id: input.result.recipientId,
            display_name: oldIdentity?.display_name ?? null,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .onConflict((oc) =>
            oc.columns(['org_id', 'provider', 'account_scope', 'external_user_id']).doUpdateSet({
              display_name: sql<string | null>`CASE WHEN ludy_kernel.conversation_identity.erased_at IS NOT NULL THEN ludy_kernel.conversation_identity.display_name ELSE COALESCE(ludy_kernel.conversation_identity.display_name, excluded.display_name) END`,
              updated_at: ctx.now,
            }),
          )
          .returning(['id', 'party_id'])
          .executeTakeFirstOrThrow();
        privateConv = (await ctx.trx
          .selectFrom('ludy_kernel.conversation')
          .select(CONVERSATION_COLUMNS)
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', candidate.id)
          .forUpdate()
          .executeTakeFirst()) as ConversationRow | undefined;
      }
    }
    const message = await lockMessage(ctx, input.messageId);
    const current = replyCallKey(message.id, message.send_attempt);
    const { result } = input;
    const hasEarlyRemovalForIds = async (externalIds: readonly string[]): Promise<boolean> => {
      if (externalIds.length === 0 || message.platform_removed_at !== null) return false;
      const tombstone = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', message.channel_connection_id)
        .where('id', '!=', message.id)
        .where('external_message_id', 'in', externalIds)
        .where('platform_removed_at', 'is not', null)
        .limit(1)
        .executeTakeFirst();
      return Boolean(tombstone);
    };
    const scrubEarlyRemovedMessage = async (): Promise<void> => {
      await ctx.trx.deleteFrom('ludy_kernel.conversation_attachment').where('org_id', '=', ctx.orgId).where('message_id', '=', message.id).execute();
      await staleDrafts(ctx, message.conversation_id);
      await scrubFaqSuggestionsForConversations(ctx, [message.conversation_id]);
      await scrubCommentSuggestionsForConversations(ctx, [message.conversation_id]);
      await scrubRemovedInboundBundles(ctx, { messageIds: [message.id], conversationIds: [message.conversation_id] });
    };
    const linkPrivateRecipient = async () => {
      if (!privateConv || !psidIdentity) return;
      const nextPartyId = privateConv.party_id ?? psidIdentity.party_id ?? null;
      if (privateConv.identity_id === psidIdentity.id && privateConv.party_id === nextPartyId) return;
      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({ identity_id: psidIdentity.id, party_id: nextPartyId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', privateConv.id)
        .execute();
    };
    // The echo of the message may have settled it already; a stale call's answer is ignored.
    if (input.callKey !== current) return { state: message.send_state ?? 'none' };
    if (message.send_state === 'sent') {
      await linkPrivateRecipient();
      // If a text echo already marked the message sent before reply_record arrived with *_PARTIAL_MEDIA,
      // transition sent -> failed (allowed by conversation_message_update_guard) so the partial failure is visible.
      if (result.kind === 'unknown' && typeof result.code === 'string' && result.code.endsWith('_PARTIAL_MEDIA')) {
        const failure = code(result.code, 'UNKNOWN_PARTIAL_MEDIA');
        const partialIds = result.externalIds ? [...new Set(result.externalIds)].slice(0, 6) : [];
        const earlyRemoved = await hasEarlyRemovalForIds(partialIds);
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({
            send_state: 'failed',
            send_error_code: failure,
            ...(partialIds.length > 0 ? { external_message_ids: partialIds } : {}),
            ...(earlyRemoved ? { body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now } : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', message.id)
          .execute();
        if (earlyRemoved) await scrubEarlyRemovedMessage();
        await ctx.trx
          .updateTable('ludy_kernel.external_call')
          .set({ state: 'ambiguous', error_kind: 'unknown', error_code: failure, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('key', '=', current)
          .where('state', 'in', ['started', 'ambiguous'])
          .execute();
        return { state: 'failed' };
      }
      if (result.kind === 'accepted' && result.externalIds && result.externalIds.length > 1) {
        const allIds = [...new Set([result.externalId, ...result.externalIds])].slice(0, 6);
        const earlyRemoved = await hasEarlyRemovalForIds(allIds);
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({
            external_message_ids: allIds,
            ...(earlyRemoved ? { body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now } : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', message.id)
          .execute();
        if (earlyRemoved) await scrubEarlyRemovedMessage();
      }
      await ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ state: 'succeeded', finished_at: ctx.now, updated_at: ctx.now, ...(result.kind === 'accepted' ? { external_ref: callRefOf(ownChannel?.provider, result.externalId) } : {}) })
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', current)
        .where('state', 'in', ['started', 'ambiguous'])
        .execute();
      return { state: 'sent' };
    }
    // A worker slower than the stale limit may report *_PARTIAL_MEDIA after WORKER_LOST: upgrade the code and persist any
    // collected part IDs so the no-resend guard and echo dedupe still hold (#13812).
    if (message.send_state === 'unknown' && result.kind === 'unknown' && typeof result.code === 'string' && result.code.endsWith('_PARTIAL_MEDIA')) {
      const failure = code(result.code, 'UNKNOWN_PARTIAL_MEDIA');
      const partialIds = result.externalIds ? [...new Set(result.externalIds)].slice(0, 6) : [];
      const earlyRemoved = await hasEarlyRemovalForIds(partialIds);
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          send_error_code: failure,
          ...(partialIds.length > 0 ? { external_message_ids: partialIds } : {}),
          ...(earlyRemoved ? { body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      if (earlyRemoved) await scrubEarlyRemovedMessage();
      return { state: 'unknown' };
    }
    // A worker slower than the stale limit may answer after its message was marked unclear: an accepted answer for the current call
    // still means it went out, so a person is not asked to send it again.
    if (message.send_state !== 'sending' && !(message.send_state === 'unknown' && result.kind === 'accepted')) return { state: message.send_state ?? 'none' };
    const call = (set: CallSet) =>
      ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ ...set, ...(set.state === 'succeeded' || set.state === 'failed' ? { finished_at: ctx.now } : {}), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', current)
        .execute();
    if (result.kind === 'accepted') {
      await linkPrivateRecipient();
      // The platform's id may already belong to a message the echo stored first.
      const clash = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', message.channel_connection_id)
        .where('external_message_id', '=', result.externalId)
        .executeTakeFirst();
      const allExternalIds = [...new Set([result.externalId, ...(result.externalIds ?? [])])].slice(0, 6);
      const earlyRemoved = await hasEarlyRemovalForIds(allExternalIds);
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          send_state: 'sent',
          send_error_code: null,
          external_message_ids: allExternalIds.length > 1 ? allExternalIds : [],
          ...(clash ? {} : { external_message_id: result.externalId }),
          ...(earlyRemoved ? { body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      if (earlyRemoved) await scrubEarlyRemovedMessage();
      await call({ state: 'succeeded', external_ref: callRefOf(ownChannel?.provider, result.externalId) });
      await countYoutubeReplyUnits(ctx, message.channel_connection_id);
      await recordReviewAskSentIfNeeded(ctx, message.id);
      if (message.auto_reply_kind === 'comment_keyword') {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_comment_log')
          .set({ status: 'done', reason_code: null, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('action_kind', '=', 'private_reply')
          .where('dm_message_id', '=', message.id)
          .execute();
      }
      return { state: 'sent' };
    }
    if (result.kind === 'rejected') {
      const failure = code(result.code, result.error.toUpperCase());
      await ctx.trx.updateTable('ludy_kernel.conversation_message').set({ send_state: 'failed', send_error_code: failure }).where('org_id', '=', ctx.orgId).where('id', '=', message.id).execute();
      await call({ state: 'failed', error_kind: result.error, error_code: code(result.code, result.error) });
      if (message.auto_reply_kind === 'comment_keyword') {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_comment_log')
          .set({ status: 'failed', reason_code: failure.slice(0, 80), updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('action_kind', '=', 'private_reply')
          .where('dm_message_id', '=', message.id)
          .execute();
        if (failure === 'FB_RECIPIENT_UNAVAILABLE') {
          const recipientRow = await ctx.trx
            .selectFrom('ludy_kernel.conversation as c')
            .innerJoin('ludy_kernel.conversation_identity as i', (join) =>
              join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'),
            )
            .select(['c.channel_connection_id', 'i.id as identity_id', 'i.external_user_id'])
            .where('c.org_id', '=', ctx.orgId)
            .where('c.id', '=', message.conversation_id)
            .executeTakeFirst();
          if (recipientRow?.external_user_id) {
            const hashInput = commentOptOutHashInput(ctx.orgId, recipientRow.channel_connection_id, recipientRow.external_user_id);
            await sql`
              INSERT INTO ludy_kernel.conversation_comment_opt_out (
                org_id, channel_connection_id, external_user_id_hash, identity_id, reason, recorded_by, recorded_at
              )
              VALUES (
                ${ctx.orgId}::uuid,
                ${recipientRow.channel_connection_id}::uuid,
                ludy_kernel.mail_address_hash(${hashInput}),
                ${recipientRow.identity_id}::uuid,
                'recipient_unavailable',
                NULL,
                ${ctx.now}
              )
              ON CONFLICT (org_id, channel_connection_id, external_user_id_hash) DO NOTHING`.execute(ctx.trx);
          }
        }
      }
      // A reply refused for YouTube's project quota holds subsequent replies, hides, and polls until reset (#3149).
      if (ownChannel?.provider === 'youtube' && failure === 'YOUTUBE_QUOTA') {
        await blockYoutubeQuota(ctx, message.channel_connection_id, result.retryAt);
      }
      return { state: 'failed' };
    }
    const unknownIds = result.externalIds ? [...new Set(result.externalIds)].slice(0, 6) : [];
    const earlyRemoved = await hasEarlyRemovalForIds(unknownIds);
    await ctx.trx
      .updateTable('ludy_kernel.conversation_message')
      .set({
        send_state: 'unknown',
        send_error_code: code(result.code, 'UNKNOWN'),
        ...(unknownIds.length > 0 ? { external_message_ids: unknownIds } : {}),
        ...(earlyRemoved ? { body: '', attachments: sql`'{}'::uuid[]`, platform_removed_at: ctx.now } : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .execute();
    if (earlyRemoved) await scrubEarlyRemovedMessage();
    await call({ state: 'ambiguous', error_kind: 'unknown', error_code: code(result.code, 'unknown') });
    return { state: 'unknown' };
  },
});

// A person settles a reply the platform refused or left unclear: send it again as a new attempt (for an unclear one, the
// person has looked on the platform and found it did not go out), or record that it did go out.
export function conversationReplySettleCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.reply_settle',
    input: zConversationSettle,
    risk: 'R2',
    sideEffect: 'external',
    access: WRITERS,
    target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
    handler: async (ctx, input): Promise<{ messageId: string; state: string }> => {
      requireUser(ctx);
      if (input.action === 'retry' && (await isYoutubeMessage(ctx, input.messageId))) await lockYoutubeOrgQuota(ctx);
      const message = await lockMessage(ctx, input.messageId);
      await requireConversationWriteAccess(ctx, message.kind, message.channel_connection_id);
    if (message.direction !== 'out' || (message.send_state !== 'failed' && message.send_state !== 'unknown')) {
      throw new DomainError('MESSAGE_NOT_SETTLEABLE', 409, 'Tin nhắn này không cần xử lý thêm');
    }
    if (input.action === 'mark_sent') {
      if (message.send_state === 'failed') {
        if (message.kind === 'email') {
          const mail = message.external_message_id
            ? await ctx.trx
                .selectFrom('ludy_kernel.mail_message')
                .select(['id', 'status'])
                .where('org_id', '=', ctx.orgId)
                .where('source', '=', EMAIL_REPLY_SOURCE)
                .where('source_id', '=', message.id)
                .where('message_id_header', '=', message.external_message_id)
                .executeTakeFirst()
            : undefined;
          const sentByStatus =
            mail !== undefined &&
            (mail.status === 'sent' || mail.status === 'delivered' || mail.status === 'bounced' || mail.status === 'complained');
          // A bounce/complaint webhook on an ambiguous-timed-out send marks the conversation reply 'failed' even if a
          // later retry attempt moves mail_message.status to 'failed' due to the resulting suppression; mail_event
          // proves the mailer actually sent the original message, whereas pre-send failures/suppressions have none.
          const sentByEvent =
            !sentByStatus && mail !== undefined
              ? (await ctx.trx
                  .selectFrom('ludy_kernel.mail_event')
                  .select('id')
                  .where('org_id', '=', ctx.orgId)
                  .where('message_id', '=', mail.id)
                  .where('kind', 'in', ['delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint'])
                  .limit(1)
                  .executeTakeFirst()) !== undefined
              : false;
          if (!sentByStatus && !sentByEvent) {
            throw new DomainError('MESSAGE_NOT_SETTLEABLE', 409, 'Thư này chưa được gửi đi, hãy thử gửi lại');
          }
        } else {
          const call = await ctx.trx
            .selectFrom('ludy_kernel.external_call')
            .select('state')
            .where('org_id', '=', ctx.orgId)
            .where('key', '=', replyCallKey(message.id, message.send_attempt))
            .executeTakeFirst();
          if (call?.state !== 'succeeded') {
            throw new DomainError('MESSAGE_NOT_SETTLEABLE', 409, 'Tin nhắn này chưa được gửi đi, hãy thử gửi lại');
          }
        }
      }
      // A person looked on the platform and settled it: the platform's id of an attempt it reported failed is no longer this message's, so a repeated status of
      // that attempt (Meta delivers at least once) cannot flip the answer back. Not for an email, whose id is its Message-ID.
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({ send_state: 'sent', send_error_code: null, ...(message.kind === 'email' ? {} : { external_message_id: null, external_message_ids: [] }) })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      await ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ state: 'succeeded', error_kind: null, error_code: null, finished_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', replyCallKey(message.id, message.send_attempt))
        .where('state', '=', 'ambiguous')
        .execute();
      await recordReviewAskSentIfNeeded(ctx, message.id);
      ctx.audit({ message_id: message.id, action: 'mark_sent' });
      return { messageId: message.id, state: 'sent' };
    }
    // A reply whose confirmed attachment was erased or invalidated cannot be retried (#13812).
    if (message.send_state === 'failed' && message.send_error_code === 'ATTACHMENT_MISSING') {
      throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm nên không thể gửi lại tin nhắn này');
    }
    // Never blindly resend a multi-part media reply where earlier parts may already have reached the customer (#13812),
    // including when the worker died mid-send (WORKER_LOST / ADAPTER_ERROR) with attachments present.
    if (
      (typeof message.send_error_code === 'string' && message.send_error_code.endsWith('_PARTIAL_MEDIA')) ||
      (message.send_state === 'unknown' &&
        (message.send_error_code === 'WORKER_LOST' || message.send_error_code === 'ADAPTER_ERROR') &&
        message.attachments.length > 0)
    ) {
      throw new DomainError('SEND_UNKNOWN_NO_RESEND', 409, 'Một phần tệp đính kèm có thể đã đến khách. Hãy kiểm tra trên kênh rồi đánh dấu là đã gửi, không gửi lại bằng nút');
    }
    // An email whose send is unknown may have gone out: it is not sent again blindly (a second copy would reach the customer), a person marks it sent.
    if (message.kind === 'email' && message.send_state === 'unknown') {
      throw new DomainError('EMAIL_SEND_UNKNOWN', 409, 'Thư này có thể đã đi. Hãy kiểm tra rồi đánh dấu là đã gửi');
    }
    const connection = await connectionOf(ctx, message.channel_connection_id);
    // The same for a channel with no history to read back (WhatsApp, #3131): nothing can say whether the unclear send arrived, so a button never sends it again.
    if (message.send_state === 'unknown' && connection && !conversationCanResendUnknown(connection.provider, message.kind)) {
      throw new DomainError('SEND_UNKNOWN_NO_RESEND', 409, 'Tin nhắn này có thể đã đến khách. Hãy kiểm tra trên kênh rồi đánh dấu là đã gửi, không gửi lại bằng nút');
    }
    if (!connection || connection.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'kind', 'reply_window_until', 'last_inbound_at', 'last_seq', 'external_thread_id', 'party_id', 'identity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.conversation_id)
      .executeTakeFirst();
    // The same rule as a new reply: a newer message means the customer's words changed what is worth saying, so an earlier reply is not
    // sent after it; a person writes a new one.
    if (thread && thread.last_seq > message.seq) throw new DomainError('CONVERSATION_MOVED', 409, 'Hội thoại vừa có tin mới nên chưa gửi lại. Hãy đọc tin mới rồi viết câu trả lời mới');
    if (thread && isReplyWindowClosed(connection.provider, thread.kind as ConversationKind, thread.external_thread_id, thread.reply_window_until, thread.last_inbound_at, ctx.now.getTime())) {
      throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá thời gian nền tảng cho phép trả lời cuộc trò chuyện này');
    }
    const businessBlock = thread ? await businessReplyBlock(ctx, message.channel_connection_id, connection.provider, thread.external_thread_id, thread.reply_window_until, ctx.now.getTime()) : null;
    if (businessBlock) throw businessBlockError(businessBlock);
    if (connection.provider === 'youtube') await refuseWhileYoutubeQuotaSpent(ctx, ctx.now, 'reply', orgBudget);
    // Lock conversation BEFORE assertReviewAskAllowedBeforeSend (which acquires the canonical-party advisory lock)
    // to match conversationReply's lock order and prevent AB/BA deadlocks on email retries (#8180).
    const lockedConversation = message.kind === 'email' ? await lockConversation(ctx, message.conversation_id) : null;
    if (thread) await assertReviewAskAllowedBeforeSend(ctx, lockedConversation ?? thread, connection, message.body, message.id);
    await ctx.trx
      .updateTable('ludy_kernel.conversation_message')
      // A new attempt has no platform id yet: the earlier attempt's id would let its late status mark this one (and a failed attempt keeps none a status could use).
      .set({ send_state: 'queued', send_attempt: message.send_attempt + 1, send_error_code: null, ...(message.kind === 'email' ? {} : { external_message_id: null, external_message_ids: [] }) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .execute();
    // An email goes out again as a new mail of the pipeline; any other channel as a new call of the worker.
    if (lockedConversation) await queueEmailReply(ctx, lockedConversation, message.id, message.body);
    else await ctx.emit(REPLY_QUEUED, { conversationId: message.conversation_id, messageId: message.id, connectionId: message.channel_connection_id });
    ctx.audit({ message_id: message.id, action: 'retry', attempt: message.send_attempt + 1 });
    return { messageId: message.id, state: 'queued' };
    },
  });
}
export const conversationReplySettle = conversationReplySettleCommand();

// ---------------------------------------------------------------------------------------------------------------------
// Hiding a comment
// ---------------------------------------------------------------------------------------------------------------------

export function conversationHideCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.hide',
    input: zConversationHide,
    // Hides or shows the comment on the platform, through a call the worker makes after this commits.
    risk: 'R2',
    sideEffect: 'external',
    access: WRITERS,
    target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
    handler: async (ctx, input): Promise<{ messageId: string }> => {
      const me = requireUser(ctx);
      if (await isYoutubeMessage(ctx, input.messageId)) await lockYoutubeOrgQuota(ctx);
      const message = await lockMessage(ctx, input.messageId);
      if (message.kind !== 'comment_thread' || message.direction !== 'in' || message.platform_removed_at) throw new DomainError('HIDE_NOT_SUPPORTED', 409, 'Chỉ ẩn được bình luận của khách');
      const connection = await connectionOf(ctx, message.channel_connection_id);
      if (!connection || connection.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
      if (!conversationRules(connection.provider)?.canHide) throw new DomainError('HIDE_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ ẩn bình luận');
      // YouTube (#3808): the call needs the comment scope, which a grant made before it (or one the owner narrowed) may lack: refused with the way out, nothing queued.
      if (connection.provider === 'youtube' && !connection.scopes.includes(YOUTUBE_COMMENT_SCOPE)) {
        throw new DomainError('YOUTUBE_SCOPE_MISSING', 409, 'Kênh YouTube này chưa cấp quyền bình luận, hãy kết nối lại kênh để ẩn bình luận');
      }
      const already = input.hidden ? message.hidden_at !== null : message.hidden_at === null;
      if (already && message.hide_request === null && !message.hide_uncertain) return { messageId: message.id };
      // YouTube meters the call (50 units of the project's day): refused up front while Google has said the quota is spent or the org's daily cap is reached.
      if (connection.provider === 'youtube') await refuseWhileYoutubeQuotaSpent(ctx, ctx.now, 'hide', orgBudget, message.hide_request !== null ? message.id : undefined);
      // If replacing an active pending request whose external_call already started or ended ambiguously (including
      // a pre-upgrade worker whose external_call is 'started' while hide_active_calls is still empty), carry
      // hide_uncertain forward and ensure any live 'started' call key stays tracked in hide_active_calls.
      let carryUncertain = false;
      let oppositeAmbiguous = false;
      let inheritOverlap = false;
      let nextActiveCalls = message.hide_active_calls;
      const ambigDirs = new Set<'hide' | 'unhide'>();
      for (const k of message.hide_active_calls) {
        if (k === 'ambig:hide') ambigDirs.add('hide');
        else if (k === 'ambig:unhide') ambigDirs.add('unhide');
      }
      const wantReq = input.hidden ? 'hide' : 'unhide';
      if (message.hide_request !== null && message.hide_attempt > 0) {
        inheritOverlap = message.hide_overlap_attempt === message.hide_attempt && wantReq === message.hide_request;
        const maxPriorSeq = Math.min(Math.max(message.hide_call_seq, 1), 1000);
        const priorKeys = Array.from({ length: maxPriorSeq }, (_, i) => hideCallKey(message.id, message.hide_attempt, i + 1));
        const priorCalls = await ctx.trx
          .selectFrom('ludy_kernel.external_call')
          .select(['key', 'state'])
          .where('org_id', '=', ctx.orgId)
          .where('key', 'in', priorKeys)
          .execute();
        for (const priorCall of priorCalls) {
          if (priorCall.state === 'started') {
            carryUncertain = true;
            if (!nextActiveCalls.includes(priorCall.key)) nextActiveCalls = [...nextActiveCalls, priorCall.key];
            const dirTag = `dir:${message.hide_attempt}:${message.hide_request}`;
            if (!nextActiveCalls.includes(dirTag)) nextActiveCalls = [...nextActiveCalls, dirTag];
          } else if (priorCall.state === 'ambiguous') {
            if (!message.hide_uncertain) carryUncertain = true;
            if (message.hide_request === 'hide' || message.hide_request === 'unhide') ambigDirs.add(message.hide_request);
          }
        }
      }
      if (ambigDirs.has(wantReq === 'hide' ? 'unhide' : 'hide')) oppositeAmbiguous = true;
      for (const dir of ambigDirs) {
        const tag = `ambig:${dir}`;
        if (!nextActiveCalls.includes(tag)) nextActiveCalls = [...nextActiveCalls, tag];
      }
      const nextAttempt = message.hide_attempt + 1;
      const hideEventId = await ctx.emit(HIDE_QUEUED, { conversationId: message.conversation_id, messageId: message.id, connectionId: message.channel_connection_id, hideAttempt: nextAttempt });
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          hide_request: input.hidden ? 'hide' : 'unhide',
          hide_attempt: nextAttempt,
          hide_requested_at: dbClockNow(),
          hide_event_id: hideEventId,
          hide_error_code: null,
          hide_rejected: false,
          hide_call_seq: 0,
          hide_contradicted: false,
          hide_call_started_at: null,
          hide_overlap_attempt: oppositeAmbiguous || inheritOverlap ? nextAttempt : null,
          hide_active_calls: nextActiveCalls,
          hide_uncheckable: false,
          hide_recheck_after: null,
          hidden_by: input.hidden ? me : message.hidden_by,
          ...(input.hidden ? { auto_hidden_reason: null } : {}),
          ...(carryUncertain ? { hide_uncertain: true, hide_uncertain_at: dbClockNow() } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      ctx.audit({ message_id: message.id, hidden: input.hidden });
      return { messageId: message.id };
    },
  });
}
export const conversationHide = conversationHideCommand();

export interface HideWork {
  action: 'none' | 'call';
  messageId?: string;
  callKey?: string;
  provider?: string;
  connectionId?: string;
  connectionVersion?: string;
  externalMessageId?: string;
  hidden?: boolean;
}

async function refuseHideBegin(
  ctx: CommandContext,
  message: MessageRow,
  call: { id: string; state: string; calls?: number } | undefined,
  errorKind: z.infer<typeof zErrorKind>,
  errorCode: string,
): Promise<HideWork> {
  const maxSeq = Math.min(Math.max(call?.calls ?? 1, message.hide_call_seq, 1), 1000);
  const secKeys = maxSeq > 1 ? Array.from({ length: maxSeq - 1 }, (_, i) => hideCallKey(message.id, message.hide_attempt, i + 2)) : [];
  const secRows = secKeys.length > 0
    ? await ctx.trx
        .selectFrom('ludy_kernel.external_call')
        .select(['id', 'key', 'state'])
        .where('org_id', '=', ctx.orgId)
        .where('key', 'in', secKeys)
        .execute()
    : [];
  const callStarted = call?.state === 'started' || secRows.some((r) => r.state === 'started');
  const callAmbiguous = call?.state === 'ambiguous' || secRows.some((r) => r.state === 'ambiguous');
  const openStartedKeys = [
    ...(call?.state === 'started' ? [hideCallKey(message.id, message.hide_attempt)] : []),
    ...secRows.filter((r) => r.state === 'started').map((r) => r.key),
  ];
  const ambigTags = message.hide_active_calls.filter((k) => k.startsWith('ambig:') || k.startsWith('dir:'));
  const trackedWithPrior = [...new Set([...message.hide_active_calls, ...openStartedKeys])];
  // Preserve any still-running 'started' invocation keys (base or secondary :N) in hide_active_calls while
  // expiring stale ones, so a late platform completion cannot be missed after retry refusal.
  const { remainingActive, hadOverlap } = await reconcileActiveHideCalls(ctx, trackedWithPrior);
  const priorCallUncertain = hadOverlap || callStarted || callAmbiguous;
  await ctx.trx
    .updateTable('ludy_kernel.conversation_message')
    .set({
      hide_request: null,
      hide_requested_at: null,
      hide_event_id: null,
      hide_error_code: errorCode,
      hide_rejected: true,
      hide_contradicted: false,
      hide_call_started_at: null,
      hide_active_calls: [...remainingActive, ...ambigTags],
      hidden_by: message.hidden_at ? message.hidden_by : null,
      ...(message.hidden_at ? {} : { auto_hidden_reason: null }),
      ...(priorCallUncertain ? { hide_uncertain: true, hide_uncertain_at: dbClockNow() } : {}),
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', message.id)
    .execute();
  if (message.hide_request === 'hide') {
    await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_log')
      .set({ status: 'failed', reason_code: errorCode.slice(0, 80), updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('action_kind', '=', 'auto_hide')
      .where('comment_message_id', '=', message.id)
      .where('status', '=', 'queued')
      .execute();
  }
  const ambiguousIds = [
    ...(call?.state === 'ambiguous' ? [call.id] : []),
    ...secRows.filter((r) => r.state === 'ambiguous').map((r) => r.id),
  ];
  if (ambiguousIds.length > 0) {
    await ctx.trx
      .updateTable('ludy_kernel.external_call')
      .set({ state: 'failed', error_kind: errorKind, error_code: errorCode, finished_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ambiguousIds)
      .where('state', '=', 'ambiguous')
      .execute();
  }
  return { action: 'none' };
}

// Records the hide call as started (or, for a call made again, one more time: hiding is idempotent on the platform).
export function conversationHideBeginCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.hide_begin',
    input: z.strictObject({ messageId: zId, hideAttempt: z.number().int().positive().optional(), eventId: zId.optional() }),
    risk: 'R2',
    sideEffect: 'external',
    access: 'system',
    target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
    handler: async (ctx, input): Promise<HideWork> => {
      requireSystem(ctx);
      const message = await lockMessage(ctx, input.messageId);
      if (!message.hide_request || !message.external_message_id) return { action: 'none' };
      if (input.hideAttempt !== undefined && input.hideAttempt !== message.hide_attempt) return { action: 'none' };
      if (input.hideAttempt === undefined && input.eventId !== undefined && message.hide_event_id !== null && input.eventId !== message.hide_event_id) {
        // Only reject when hide_event_id is proved to belong to the current hide_attempt (during rolling upgrade,
        // an older worker/API sequence may leave a stale hide_event_id from an earlier attempt on the row).
        const storedEvent = await ctx.trx
          .selectFrom('ludy_kernel.outbox_event')
          .select('payload')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', message.hide_event_id)
          .executeTakeFirst();
        const storedPayload = storedEvent?.payload && typeof storedEvent.payload === 'object' ? (storedEvent.payload as Record<string, unknown>) : null;
        if (storedPayload?.hideAttempt === message.hide_attempt) return { action: 'none' };
      }
      const callKeyBase = hideCallKey(message.id, message.hide_attempt);
      const call = await ctx.trx.selectFrom('ludy_kernel.external_call').select(['id', 'state', 'calls', 'external_ref']).where('org_id', '=', ctx.orgId).where('key', '=', callKeyBase).executeTakeFirst();
      const connection = await connectionOf(ctx, message.channel_connection_id);
      if (!connection || connection.status !== 'active') return refuseHideBegin(ctx, message, call, 'token_expired', 'CHANNEL_NOT_ACTIVE');
      // Fail fast without calling YouTube when Google's quota is already blocked or the org's daily fair-share budget cannot fit 50 units (#3149).
      if (connection.provider === 'youtube') {
        const org = await youtubeOrgQuota(ctx, ctx.now);
        const check = youtubeOrgBudgetAllowed(org, ctx.now, YOUTUBE_MODERATE_UNITS, orgBudget);
        if (!check.allowed) return refuseHideBegin(ctx, message, call, 'rate_limited', 'YOUTUBE_QUOTA');
      }
      let callKey = callKeyBase;
      let nextCallSeq = Math.min(Math.max(call?.calls ?? 1, message.hide_call_seq, 1), 1000);
      let secondaryStartedKeys: string[] = [];
      let priorInFlightOrAmbiguous = false;
      if (!call) {
        nextCallSeq = Math.min(Math.max(message.hide_call_seq, 1), 1000);
        await ctx.trx
          .insertInto('ludy_kernel.external_call')
          .values({ org_id: ctx.orgId, key: callKey, module: 'kernel', target: connection.provider, step: 'hide', retry_safety: 'idempotent', started_at: ctx.now, updated_at: ctx.now })
          .execute();
      } else if (call.state === 'ambiguous') {
        priorInFlightOrAmbiguous = true;
        nextCallSeq = Math.min(Math.max(call.calls, message.hide_call_seq, 1), 1000);
        await ctx.trx.updateTable('ludy_kernel.external_call').set({ state: 'started', calls: call.calls + 1, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', call.id).execute();
      } else if (call.state === 'started') {
        priorInFlightOrAmbiguous = true;
        // Allocate the secondary sequence number on conversation_message (under lockMessage) so the prior
        // external_call row's updated_at is preserved untouched and closed base rows are never mutated.
        nextCallSeq = Math.max(call.calls, message.hide_call_seq, 1) + 1;
        if (nextCallSeq > 1000) return refuseHideBegin(ctx, message, call, 'bad_request', 'HIDE_RETRIES_EXCEEDED');
        callKey = hideCallKey(message.id, message.hide_attempt, nextCallSeq);
        await ctx.trx
          .insertInto('ludy_kernel.external_call')
          .values({ org_id: ctx.orgId, key: callKey, module: 'kernel', target: connection.provider, step: 'hide', retry_safety: 'idempotent', started_at: ctx.now, updated_at: ctx.now })
          .execute();
      } else if (call.state === 'failed') {
        // The base row may already be 'failed' (e.g. expired as worker_lost) while a secondary key (:2..:N) is
        // still ambiguous or started and waiting to retry under this hide_attempt. Never update the closed base row.
        const maxSeq = Math.min(Math.max(call.calls, message.hide_call_seq, 1), 1000);
        const secKeys = maxSeq > 1
          ? Array.from({ length: maxSeq - 1 }, (_, i) => hideCallKey(message.id, message.hide_attempt, i + 2))
          : [];
        const secRows = secKeys.length > 0
          ? await ctx.trx
              .selectFrom('ludy_kernel.external_call')
              .select(['id', 'key', 'state', 'calls', 'external_ref'])
              .where('org_id', '=', ctx.orgId)
              .where('key', 'in', secKeys)
              .execute()
          : [];
        if (secRows.some((r) => r.state === 'succeeded')) return { action: 'none' };
        const secByKey = new Map(secRows.map((r) => [r.key, r]));
        let ambigSec: (typeof secRows)[number] | undefined;
        for (let i = secKeys.length - 1; i >= 0; i--) {
          const row = secByKey.get(secKeys[i] as string);
          if (row?.state === 'ambiguous') {
            ambigSec = row;
            break;
          }
        }
        const startedSec = secRows.filter((r) => r.state === 'started');
        const hasDefinitiveSecFailure = secRows.some((r) => r.state === 'failed' && r.external_ref !== 'worker_lost');
        if (ambigSec) {
          priorInFlightOrAmbiguous = true;
          callKey = ambigSec.key;
          nextCallSeq = maxSeq;
          secondaryStartedKeys = startedSec.map((r) => r.key);
          await ctx.trx.updateTable('ludy_kernel.external_call').set({ state: 'started', calls: ambigSec.calls + 1, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', ambigSec.id).execute();
        } else if (startedSec.length > 0 || (call.external_ref === 'worker_lost' && !hasDefinitiveSecFailure)) {
          priorInFlightOrAmbiguous = true;
          secondaryStartedKeys = startedSec.map((r) => r.key);
          nextCallSeq = maxSeq + 1;
          if (nextCallSeq > 1000) return refuseHideBegin(ctx, message, call, 'bad_request', 'HIDE_RETRIES_EXCEEDED');
          callKey = hideCallKey(message.id, message.hide_attempt, nextCallSeq);
          await ctx.trx
            .insertInto('ludy_kernel.external_call')
            .values({ org_id: ctx.orgId, key: callKey, module: 'kernel', target: connection.provider, step: 'hide', retry_safety: 'idempotent', started_at: ctx.now, updated_at: ctx.now })
            .execute();
        } else {
          return { action: 'none' };
        }
      } else {
        return { action: 'none' };
      }
      const ambigTags = message.hide_active_calls.filter((k) => k.startsWith('ambig:') || k.startsWith('dir:'));
      const trackedWithPrior = [
        ...message.hide_active_calls,
        ...(call?.state === 'started' ? [callKeyBase] : []),
        ...secondaryStartedKeys,
      ];
      const { remainingActive, hadOverlap } = await reconcileActiveHideCalls(ctx, trackedWithPrior, callKey);
      const nextActive = [...remainingActive, ...ambigTags, callKey];
      const raiseUncertain = hadOverlap || priorInFlightOrAmbiguous;
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          hide_active_calls: nextActive,
          hide_call_seq: nextCallSeq,
          hide_contradicted: false,
          hide_call_started_at: dbClockNow(),
          ...(hadOverlap ? { hide_overlap_attempt: message.hide_attempt } : {}),
          ...(raiseUncertain ? { hide_uncertain: true, hide_uncertain_at: dbClockNow() } : {}),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      return {
        action: 'call',
        messageId: message.id,
        callKey,
        provider: connection.provider,
        connectionId: connection.id,
        connectionVersion: connection.updated_at.toISOString(),
        externalMessageId: message.external_message_id,
        hidden: message.hide_request === 'hide',
      };
    },
  });
}
export const conversationHideBegin = conversationHideBeginCommand();

const zHideResult = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('done') }),
  z.strictObject({ kind: z.literal('rejected'), error: zErrorKind, code: z.string().max(200).optional(), retryAt: z.iso.datetime({ offset: true }).optional() }),
  z.strictObject({ kind: z.literal('unknown'), code: z.string().max(200).optional() }),
]);

export const conversationHideRecord = defineCommand({
  name: 'kernel.conversation.hide_record',
  input: z.strictObject({ messageId: zId, callKey: z.string().min(1).max(300), result: zHideResult }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
  handler: async (ctx, input): Promise<{ state: string }> => {
    requireSystem(ctx);
    // A YouTube hide adds to the connection's quota under its row's lock, so (as for a reply) the channel's row is locked before the message's.
    const own = await ctx.trx.selectFrom('ludy_kernel.conversation_message').select('channel_connection_id').where('org_id', '=', ctx.orgId).where('id', '=', input.messageId).executeTakeFirst();
    const ownChannel = own ? await youtubeQuotaRow(ctx, own.channel_connection_id, false) : undefined;
    if (own && ownChannel?.provider === 'youtube') await youtubeQuotaRow(ctx, own.channel_connection_id, true);
    const message = await lockMessage(ctx, input.messageId);
    const { result } = input;
    const keyAttempt = callKeyAttempt(message.id, input.callKey);
    const callRow = keyAttempt !== null
      ? await ctx.trx
          .selectFrom('ludy_kernel.external_call')
          .select(['id', 'state', 'external_ref', 'target', 'updated_at'])
          .where('org_id', '=', ctx.orgId)
          .where('key', '=', input.callKey)
          .executeTakeFirst()
      : undefined;
    const callIsOpen = callRow !== undefined && (callRow.state === 'started' || callRow.state === 'ambiguous');
    if (!message.hide_request || keyAttempt !== message.hide_attempt || !callIsOpen) {
      // If an earlier, revoked (external_ref = 'worker_lost'), or superseded invocation finishes out of order,
      // settle any still-open external_call row, record revoked late delivery once per callKey, prune it from
      // hide_active_calls, and raise hide_uncertain on the first out-of-order completion that may have mutated state.
      const wasActive = callIsOpen;
      const wasRevokedStarted = callRow !== undefined && callRow.state === 'failed' && callRow.external_ref === 'worker_lost';
      let firstLateOutcome = false;
      let transitionedOpenCall = false;
      if (wasActive && callRow) {
        const updatedCall = await ctx.trx
          .updateTable('ludy_kernel.external_call')
          .set(
            result.kind === 'done'
              ? { state: 'succeeded', finished_at: ctx.now, updated_at: ctx.now }
              : result.kind === 'rejected'
                ? { state: 'failed', error_kind: result.error, error_code: code(result.code, result.error.toUpperCase()), finished_at: ctx.now, updated_at: ctx.now }
                : { state: 'ambiguous', error_kind: 'unknown', error_code: code(result.code, 'unknown'), updated_at: ctx.now },
          )
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', callRow.id)
          .where('state', 'in', result.kind === 'unknown' ? ['started'] : ['started', 'ambiguous'])
          .returning('state')
          .executeTakeFirst();
        transitionedOpenCall = updatedCall !== undefined;
        if (updatedCall && result.kind === 'done') {
          await countYoutubeReplyUnits(ctx, message.channel_connection_id, YOUTUBE_MODERATE_UNITS);
        }
        if (updatedCall && result.kind === 'rejected' && ownChannel?.provider === 'youtube' && code(result.code, result.error.toUpperCase()) === 'YOUTUBE_QUOTA') {
          await blockYoutubeQuota(ctx, message.channel_connection_id, result.retryAt);
        }
      } else if (wasRevokedStarted && callRow) {
        // Record a late outcome once per revoked (worker_lost) callKey across all channels so repeated deliveries
        // never re-raise hide_uncertain or double-meter YouTube quota.
        const lateMarker = await ctx.trx
          .insertInto('ludy_kernel.external_call')
          .values({
            org_id: ctx.orgId,
            key: `${input.callKey}:late`,
            module: 'kernel',
            target: callRow.target,
            step: 'hide_late',
            retry_safety: 'idempotent',
            started_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'key']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (lateMarker) {
          firstLateOutcome = true;
          await ctx.trx
            .updateTable('ludy_kernel.external_call')
            .set(
              result.kind === 'done'
                ? { state: 'succeeded', finished_at: ctx.now, updated_at: ctx.now }
                : result.kind === 'rejected'
                  ? { state: 'failed', error_kind: result.error, error_code: code(result.code, result.error.toUpperCase()), finished_at: ctx.now, updated_at: ctx.now }
                  : { state: 'failed', error_kind: 'unknown', error_code: code(result.code, 'unknown'), finished_at: ctx.now, updated_at: ctx.now },
            )
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', lateMarker.id)
            .execute();
          if (result.kind === 'done' && ownChannel?.provider === 'youtube') {
            await countYoutubeReplyUnits(ctx, message.channel_connection_id, YOUTUBE_MODERATE_UNITS);
          }
          if (result.kind === 'rejected' && ownChannel?.provider === 'youtube' && code(result.code, result.error.toUpperCase()) === 'YOUTUBE_QUOTA') {
            await blockYoutubeQuota(ctx, message.channel_connection_id, result.retryAt);
          }
        }
      }
      let nextActive = keyAttempt !== null ? message.hide_active_calls.filter((k) => k !== input.callKey) : message.hide_active_calls;
      const raiseUncertain = ((wasActive && transitionedOpenCall) || (wasRevokedStarted && firstLateOutcome)) && result.kind !== 'rejected';
      if (keyAttempt !== null) {
        const dirPrefix = `dir:${keyAttempt}:`;
        const hasOtherAttemptCalls = nextActive.some((k) => callKeyAttempt(message.id, k) === keyAttempt);
        const dirEntry = message.hide_active_calls.find((k) => k.startsWith(dirPrefix));
        if (!hasOtherAttemptCalls && dirEntry) {
          nextActive = nextActive.filter((k) => k !== dirEntry);
        }
        if (raiseUncertain && result.kind === 'unknown' && message.hide_request !== null) {
          const resolvedDir = dirEntry?.slice(dirPrefix.length) || message.hide_request;
          const ambigTag = `ambig:${resolvedDir}`;
          if (!nextActive.includes(ambigTag)) nextActive = [...nextActive, ambigTag];
        }
      }
      const activeChanged =
        nextActive.length !== message.hide_active_calls.length ||
        nextActive.some((k, idx) => k !== message.hide_active_calls[idx]);
      const currentAttemptActive =
        message.hide_request !== null &&
        nextActive.some((k) => callKeyAttempt(message.id, k) === message.hide_attempt);
      const keepOverlapForSupersededUnknown = message.hide_request !== null && result.kind === 'unknown';
      if (activeChanged || raiseUncertain) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_message')
          .set({
            ...(activeChanged ? { hide_active_calls: nextActive } : {}),
            ...(raiseUncertain
              ? {
                  hide_uncertain: true,
                  hide_uncertain_at: dbClockNow(),
                  ...(currentAttemptActive || keepOverlapForSupersededUnknown ? { hide_overlap_attempt: message.hide_attempt } : {}),
                }
              : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', message.id)
          .execute();
      }
      return { state: 'stale' };
    }
    const settle = (set: CallSet) =>
      ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({ ...set, ...(set.state === 'succeeded' || set.state === 'failed' ? { finished_at: ctx.now } : {}), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('key', '=', input.callKey)
        .where('state', 'in', ['started', 'ambiguous'])
        .execute();
    if (result.kind === 'done') {
      const hide = message.hide_request === 'hide';
      const { remainingActive, hadOverlap } = await reconcileActiveHideCalls(ctx, message.hide_active_calls, input.callKey);
      const overlappedThisAttempt = message.hide_overlap_attempt === message.hide_attempt;
      const keepObservedState = message.hide_contradicted;
      const keepUncertain = hadOverlap || overlappedThisAttempt || keepObservedState;
      const preservedAmbigTags = keepUncertain ? message.hide_active_calls.filter((k) => k.startsWith('ambig:')) : [];
      const nextDoneActive = [...remainingActive, ...preservedAmbigTags];
      const finalHidden = keepObservedState ? message.hidden_at !== null : hide;
      const uncertainFloorAt =
        keepUncertain && keepObservedState && message.hide_observed_at && message.hide_observed_at.getTime() > ctx.now.getTime()
          ? sql<Date>`GREATEST(pg_catalog.clock_timestamp(), ${message.hide_observed_at.toISOString()}::timestamptz)`
          : dbClockNow();
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({
          hidden_at: keepObservedState ? message.hidden_at : hide ? ctx.now : null,
          hidden_by: finalHidden ? message.hidden_by : null,
          ...(finalHidden ? {} : { auto_hidden_reason: null }),
          hide_request: null,
          hide_requested_at: null,
          hide_event_id: null,
          hide_error_code: null,
          hide_rejected: false,
          hide_contradicted: false,
          hide_call_started_at: null,
          hide_settled_call_started_at: callRow ? sql<Date>`COALESCE(hide_call_started_at, ${callRow.updated_at.toISOString()}::timestamptz)` : sql<Date>`COALESCE(hide_call_started_at, pg_catalog.clock_timestamp())`,
          hide_active_calls: nextDoneActive,
          ...(keepUncertain
            ? {
                ...(hadOverlap || overlappedThisAttempt ? { hide_overlap_attempt: message.hide_attempt } : { hide_overlap_attempt: null }),
                hide_uncertain: true,
                hide_uncertain_at: uncertainFloorAt,
              }
            : { hide_overlap_attempt: null, hide_uncertain: false, hide_uncertain_at: null, hide_uncheckable: false, hide_recheck_after: null }),
          hide_settled_at: dbClockNow(),
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      await settle({ state: 'succeeded' });
      if (hide && finalHidden) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_comment_log')
          .set({ status: 'done', reason_code: null, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('action_kind', '=', 'auto_hide')
          .where('comment_message_id', '=', message.id)
          .where('status', '=', 'queued')
          .execute();
      }
      // Hiding or showing a YouTube comment cost 50 units of the project's day, counted with the replies' (a no-op for any other channel).
      await countYoutubeReplyUnits(ctx, message.channel_connection_id, YOUTUBE_MODERATE_UNITS);
      return { state: finalHidden ? 'hidden' : 'visible' };
    }
    const nextActive = message.hide_active_calls.filter((k) => k !== input.callKey);
    if (result.kind === 'unknown') {
      const unknownAmbigTag = message.hide_request === 'hide' || message.hide_request === 'unhide' ? `ambig:${message.hide_request}` : null;
      const nextUnknownActive = unknownAmbigTag && !nextActive.includes(unknownAmbigTag) ? [...nextActive, unknownAmbigTag] : nextActive;
      // Left requested: the job asks again (the same call, which is safe); after its last try a person asks again.
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({ hide_error_code: code(result.code, 'UNKNOWN'), hide_rejected: false, hide_uncertain: true, hide_uncertain_at: dbClockNow(), hide_call_started_at: null, hide_active_calls: nextUnknownActive })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', message.id)
        .execute();
      await settle({ state: 'ambiguous', error_kind: 'unknown', error_code: code(result.code, 'unknown') });
      return { state: 'unknown' };
    }
    const failure = code(result.code, result.error.toUpperCase());
    await ctx.trx
      .updateTable('ludy_kernel.conversation_message')
      .set({ hide_request: null, hide_requested_at: null, hide_event_id: null, hide_error_code: failure, hide_rejected: true, hide_contradicted: false, hide_call_started_at: null, hide_active_calls: nextActive, hidden_by: message.hidden_at ? message.hidden_by : null, ...(message.hidden_at ? {} : { auto_hidden_reason: null }) })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .execute();
    await settle({ state: 'failed', error_kind: result.error, error_code: failure });
    if (message.hide_request === 'hide') {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_comment_log')
        .set({ status: 'failed', reason_code: failure.slice(0, 80), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('action_kind', '=', 'auto_hide')
        .where('comment_message_id', '=', message.id)
        .where('status', '=', 'queued')
        .execute();
    }
    // A hide refused for YouTube's project quota holds subsequent replies, hides, and polls until reset (#3149).
    if (ownChannel?.provider === 'youtube' && failure === 'YOUTUBE_QUOTA') {
      await blockYoutubeQuota(ctx, message.channel_connection_id, result.retryAt);
    }
    return { state: 'failed' };
  },
});

// Settles a hide or unhide whose worker job retries ran out (or whose worker died after hide_begin) so the thread does
// not show "hiding" forever; a person may request the hide again.
export const conversationHideStale = defineCommand({
  name: 'kernel.conversation.hide_stale',
  input: z.strictObject({
    messageId: zId,
    force: z.boolean().optional(),
    hideAttempt: z.number().int().positive().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_message', id: input.messageId }),
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    requireSystem(ctx);
    const message = await lockMessage(ctx, input.messageId);
    if (!message.hide_request) return { settled: false };
    if (input.hideAttempt !== undefined && input.hideAttempt !== message.hide_attempt) return { settled: false };
    const callKey = hideCallKey(message.id, message.hide_attempt);
    const baseCall = await ctx.trx
      .selectFrom('ludy_kernel.external_call')
      .select(['id', 'state', 'calls', 'updated_at', 'error_code'])
      .where('org_id', '=', ctx.orgId)
      .where('key', '=', callKey)
      .executeTakeFirst();
    const seqKeys = Array.from({ length: Math.min(Math.max(baseCall?.calls ?? 1, message.hide_call_seq, 1), 1000) }, (_, i) => hideCallKey(message.id, message.hide_attempt, i + 1));
    const attemptKeys = [...new Set([...seqKeys, ...message.hide_active_calls.filter((k) => callKeyAttempt(message.id, k) === message.hide_attempt)])];
    const attemptCalls = await ctx.trx
      .selectFrom('ludy_kernel.external_call')
      .select(['id', 'state', 'external_ref', 'updated_at', 'error_code'])
      .where('org_id', '=', ctx.orgId)
      .where('key', 'in', attemptKeys)
      .execute();
    const openCalls = attemptCalls.filter((c) => c.state === 'started' || c.state === 'ambiguous');
    const workerLostCalls = attemptCalls.filter((c) => c.state === 'failed' && c.external_ref === 'worker_lost');
    const hasWorkerLostCall = workerLostCalls.length > 0;
    if (input.force) {
      if (input.hideAttempt === undefined || input.hideAttempt !== message.hide_attempt) return { settled: false };
      if (attemptCalls.some((c) => c.state === 'succeeded')) return { settled: false };
      if (attemptCalls.length > 0 && openCalls.length === 0 && !hasWorkerLostCall) return { settled: false };
    } else {
      if (openCalls.length === 0) {
        if (!hasWorkerLostCall) return { settled: false };
        const latestLostMs = Math.max(...workerLostCalls.map((c) => c.updated_at.getTime()));
        if (ctx.now.getTime() - latestLostMs <= CONVERSATION_CALL_STALE_MS) return { settled: false };
      } else {
        const latestOpenMs = Math.max(...openCalls.map((c) => c.updated_at.getTime()));
        if (ctx.now.getTime() - latestOpenMs <= CONVERSATION_CALL_STALE_MS) return { settled: false };
      }
    }
    const hasStarted = openCalls.some((c) => c.state === 'started') || hasWorkerLostCall;
    const errorCode = message.hide_error_code ?? (hasStarted ? 'WORKER_LOST' : openCalls.length > 0 ? 'UNKNOWN' : 'HIDE_FAILED');
    const callStartedOrAmbiguous = openCalls.length > 0 || hasWorkerLostCall;
    const staleAttemptDirPrefix = `dir:${message.hide_attempt}:`;
    const staleBase = message.hide_active_calls.filter(
      (k) => callKeyAttempt(message.id, k) !== message.hide_attempt && !k.startsWith(staleAttemptDirPrefix),
    );
    const staleAmbigTag = callStartedOrAmbiguous && !staleBase.includes(`ambig:${message.hide_request}`) ? [`ambig:${message.hide_request}`] : [];
    const nextActive = [...staleBase, ...staleAmbigTag];
    await ctx.trx
      .updateTable('ludy_kernel.conversation_message')
      .set({
        hide_request: null,
        hide_requested_at: null,
        hide_event_id: null,
        hide_error_code: errorCode,
        hide_rejected: !callStartedOrAmbiguous,
        hide_contradicted: false,
        hide_call_started_at: null,
        hide_active_calls: nextActive,
        hidden_by: message.hidden_at ? message.hidden_by : null,
        ...(message.hidden_at ? {} : { auto_hidden_reason: null }),
        ...(callStartedOrAmbiguous ? { hide_uncertain: true, hide_uncertain_at: dbClockNow() } : {}),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .execute();
    if (message.hide_request === 'hide') {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_comment_log')
        .set({ status: 'failed', reason_code: errorCode.slice(0, 80), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('action_kind', '=', 'auto_hide')
        .where('comment_message_id', '=', message.id)
        .where('status', '=', 'queued')
        .execute();
    }
    for (const attemptCall of openCalls) {
      await ctx.trx
        .updateTable('ludy_kernel.external_call')
        .set({
          state: 'failed',
          error_kind: 'unknown',
          error_code: attemptCall.error_code ?? errorCode,
          ...(attemptCall.state === 'started' ? { external_ref: 'worker_lost' } : {}),
          finished_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', attemptCall.id)
        .where('state', 'in', ['started', 'ambiguous'])
        .execute();
    }
    return { settled: true };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Working a thread
// ---------------------------------------------------------------------------------------------------------------------

// Whether this member may take a thread: a member who is not a viewer, of an org's thread they could read (a limited member
// only on their channels; a private message only owners and admins until the Service role exists).
async function mayAssign(ctx: CommandContext, conversation: ConversationRow, userId: string): Promise<boolean> {
  const member = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('role').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).executeTakeFirst();
  if (!member || member.role === 'viewer') return false;
  if (member.role === 'owner' || member.role === 'admin') return true;
  if (conversation.kind === 'direct' || conversation.kind === 'email' || conversation.kind === 'lead') {
    // A private message or an email is handled by a member who holds both direct-read and direct-write permissions (the desk.agent role, CV3/#2331), through an org-wide assignment.
    const held = await ctx.trx
      .selectFrom('ludy_kernel.role_assignment as a')
      .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
      .select('p.permission')
      .where('a.org_id', '=', ctx.orgId)
      .where('a.user_id', '=', userId)
      .where('a.legal_entity_id', 'is', null)
      .where('p.permission', 'in', ['kernel.conversation.direct.read', 'kernel.conversation.direct.write'])
      .execute();
    const perms = new Set(held.map((r) => r.permission));
    if (!perms.has('kernel.conversation.direct.read') || !perms.has('kernel.conversation.direct.write')) return false;
  }
  const rows = await ctx.trx.selectFrom('ludy_kernel.channel_access').select('channel_connection_id').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).execute();
  return rows.length === 0 || rows.some((r) => r.channel_connection_id === conversation.channel_connection_id);
}

export const conversationAssign = defineCommand({
  name: 'kernel.conversation.assign',
  input: zConversationAssign,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    if (input.assigneeUserId && !(await mayAssign(ctx, conversation, input.assigneeUserId))) {
      throw new DomainError('ASSIGNEE_NOT_ALLOWED', 422, 'Người này không xử lý được hội thoại này');
    }
    const isMcpWrite = await inMcpEngageWrite(ctx);
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        assignee_user_id: input.assigneeUserId,
        ...(isMcpWrite ? {} : { assignment_manual: true }),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();
    ctx.audit({ conversation_id: conversation.id, assigned: input.assigneeUserId !== null });
    return { conversationId: conversation.id };
  },
});

export const conversationResolve = defineCommand({
  name: 'kernel.conversation.resolve',
  input: zConversationId,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    const me = requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    if (conversation.status !== 'resolved') {
      await ctx.trx.updateTable('ludy_kernel.conversation').set({ status: 'resolved', resolved_at: ctx.now, resolved_by: me, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', conversation.id).execute();
    }
    ctx.audit({ conversation_id: conversation.id });
    return { conversationId: conversation.id };
  },
});

export const conversationReopen = defineCommand({
  name: 'kernel.conversation.reopen',
  input: zConversationId,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    if (conversation.status === 'resolved') {
      // New when the customer wrote last, pending when the org did.
      const last = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('direction')
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conversation.id)
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({ status: last?.direction === 'out' ? 'pending' : 'new', resolved_at: null, resolved_by: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conversation.id)
        .execute();
    }
    ctx.audit({ conversation_id: conversation.id });
    return { conversationId: conversation.id };
  },
});

interface LockedBulkConversationRow {
  id: string;
  kind: ConversationKind;
  channel_connection_id: string;
  status: ConversationStatus;
  assignee_user_id: string | null;
  write_allowed: boolean;
}

interface AssigneeCapability {
  role: MemberRole;
  canDirect: boolean;
  channels: Set<string> | null;
}

const sortBulkIds = (ids: readonly string[]): string[] => [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

// Locks caller-readable conversations in deterministic UUID order (preventing deadlocks across concurrent bulk/single calls)
// and computes conversation write permission inside the same scan so read-only direct holders cannot mutate threads (#9086).
async function lockConversationsBulk(ctx: CommandContext, ids: readonly string[]): Promise<Map<string, LockedBulkConversationRow>> {
  const ordered = sortBulkIds(ids);
  if (ordered.length === 0) return new Map();
  const { rows } = await sql<LockedBulkConversationRow>`
    SELECT c.id,
           c.kind,
           c.channel_connection_id,
           c.status,
           c.assignee_user_id,
           (ludy_kernel.conversation_access(c.kind, c.channel_connection_id, true) OR ludy_kernel.ctx_mcp_engage_write()) AS write_allowed
    FROM ludy_kernel.conversation c
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ANY(${ordered}::uuid[])
    ORDER BY c.id
    FOR UPDATE OF c`.execute(ctx.trx);
  return new Map(rows.map((r) => [r.id, r]));
}

async function loadAssigneeCapability(ctx: CommandContext, userId: string): Promise<AssigneeCapability | null> {
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (!member || member.role === 'viewer') return null;
  if (member.role === 'owner' || member.role === 'admin') {
    return { role: member.role as MemberRole, canDirect: true, channels: null };
  }
  const [held, chanRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.role_assignment as a')
      .innerJoin('ludy_kernel.role_permission as p', 'p.role_key', 'a.role_key')
      .select('p.permission')
      .where('a.org_id', '=', ctx.orgId)
      .where('a.user_id', '=', userId)
      .where('a.legal_entity_id', 'is', null)
      .where('p.permission', 'in', ['kernel.conversation.direct.read', 'kernel.conversation.direct.write'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.channel_access')
      .select('channel_connection_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .execute(),
  ]);
  const perms = new Set(held.map((r) => r.permission));
  const canDirect = perms.has('kernel.conversation.direct.read') && perms.has('kernel.conversation.direct.write');
  const channels = chanRows.length === 0 ? null : new Set(chanRows.map((r) => r.channel_connection_id));
  return { role: member.role as MemberRole, canDirect, channels };
}

function assigneeCanHandle(capability: AssigneeCapability, row: Pick<LockedBulkConversationRow, 'kind' | 'channel_connection_id'>): boolean {
  if (capability.role === 'owner' || capability.role === 'admin') return true;
  if ((row.kind === 'direct' || row.kind === 'email' || row.kind === 'lead') && !capability.canDirect) return false;
  return capability.channels === null || capability.channels.has(row.channel_connection_id);
}

export const conversationBulkResolve = defineCommand({
  name: 'kernel.conversation.bulk_resolve',
  input: zConversationBulkResolve,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<ConversationBulkResult> => {
    const me = requireUser(ctx);
    const locked = await lockConversationsBulk(ctx, input.conversationIds);
    const done: string[] = [];
    const skipped: ConversationBulkResult['skipped'] = [];
    const skippedAudit: Array<{ conversation_id: string; skip_code: ConversationBulkSkipReason }> = [];
    for (const conversationId of input.conversationIds) {
      const row = locked.get(conversationId);
      // Missing, cross-tenant, RLS-hidden, and read-only direct threads all share the exact same skip code so existence never leaks.
      let skipCode: ConversationBulkSkipReason | null = null;
      if (!row || !row.write_allowed) {
        skipCode = 'not_allowed';
      } else if ((input.action === 'resolve' && row.status === 'resolved') || (input.action === 'reopen' && row.status !== 'resolved')) {
        skipCode = 'unchanged';
      }
      if (skipCode !== null) {
        skipped.push({ conversationId, reason: skipCode });
        skippedAudit.push({ conversation_id: conversationId, skip_code: skipCode });
        continue;
      }
      done.push(row!.id);
    }
    if (done.length > 0) {
      if (input.action === 'resolve') {
        await sql`
          UPDATE ludy_kernel.conversation
          SET status = 'resolved', resolved_at = ${ctx.now}::timestamptz, resolved_by = ${me}::uuid, updated_at = ${ctx.now}::timestamptz
          WHERE org_id = ${ctx.orgId}::uuid
            AND id = ANY(${done}::uuid[])`.execute(ctx.trx);
      } else {
        await sql`
          WITH latest AS (
            SELECT DISTINCT ON (m.conversation_id)
              m.conversation_id,
              m.direction
            FROM ludy_kernel.conversation_message m
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.conversation_id = ANY(${done}::uuid[])
            ORDER BY m.conversation_id, m.seq DESC
          )
          UPDATE ludy_kernel.conversation c
          SET status = CASE WHEN l.direction = 'out' THEN 'pending' ELSE 'new' END,
              resolved_at = NULL,
              resolved_by = NULL,
              updated_at = ${ctx.now}::timestamptz
          FROM (SELECT u.id FROM pg_catalog.unnest(${done}::uuid[]) AS u(id)) req
          LEFT JOIN latest l ON l.conversation_id = req.id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.id = req.id`.execute(ctx.trx);
      }
    }
    ctx.audit({
      action: input.action,
      done: done.length,
      conversation_ids: done,
      skipped_items: skippedAudit,
    });
    return { done, skipped };
  },
});

export const conversationBulkAssign = defineCommand({
  name: 'kernel.conversation.bulk_assign',
  input: zConversationBulkAssign,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<ConversationBulkResult> => {
    requireUser(ctx);
    const capability = input.assigneeUserId !== null ? await loadAssigneeCapability(ctx, input.assigneeUserId) : null;
    if (input.assigneeUserId !== null && !capability) {
      throw new DomainError('ASSIGNEE_NOT_ALLOWED', 422, 'Người này không xử lý được hội thoại này');
    }
    const locked = await lockConversationsBulk(ctx, input.conversationIds);
    const done: string[] = [];
    const skipped: ConversationBulkResult['skipped'] = [];
    const skippedAudit: Array<{ conversation_id: string; skip_code: ConversationBulkSkipReason }> = [];
    for (const conversationId of input.conversationIds) {
      const row = locked.get(conversationId);
      let skipCode: ConversationBulkSkipReason | null = null;
      if (!row || !row.write_allowed) {
        skipCode = 'not_allowed';
      } else if (capability !== null && !assigneeCanHandle(capability, row)) {
        skipCode = 'assignee_not_allowed';
      } else if (row.assignee_user_id === input.assigneeUserId) {
        skipCode = 'unchanged';
      }
      if (skipCode !== null) {
        skipped.push({ conversationId, reason: skipCode });
        skippedAudit.push({ conversation_id: conversationId, skip_code: skipCode });
        continue;
      }
      done.push(row!.id);
    }
    if (done.length > 0) {
      const isMcpWrite = await inMcpEngageWrite(ctx);
      if (isMcpWrite) {
        await sql`
          UPDATE ludy_kernel.conversation
          SET assignee_user_id = ${input.assigneeUserId}::uuid, updated_at = ${ctx.now}::timestamptz
          WHERE org_id = ${ctx.orgId}::uuid
            AND id = ANY(${done}::uuid[])`.execute(ctx.trx);
      } else {
        await sql`
          UPDATE ludy_kernel.conversation
          SET assignee_user_id = ${input.assigneeUserId}::uuid, assignment_manual = true, updated_at = ${ctx.now}::timestamptz
          WHERE org_id = ${ctx.orgId}::uuid
            AND id = ANY(${done}::uuid[])`.execute(ctx.trx);
      }
    }
    ctx.audit({
      assigned: input.assigneeUserId !== null,
      done: done.length,
      conversation_ids: done,
      skipped_items: skippedAudit,
    });
    return { done, skipped };
  },
});

// Filters requested @mention user IDs to active same-org members who have read access to the
// conversation's kind and channel under conversation_access rules (#12218).
// Owner/admin/system callers evaluate member_has_permission directly (covering role assignments,
// permission overrides, and viewer demotion). Regular member callers cannot query another user via
// member_has_permission, so they evaluate role assignments here and notificationDispatch (system)
// re-verifies with member_has_permission before sending any notification.
export async function filterReadableMentionUserIds(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  conversation: { kind: string; channel_connection_id: string },
  requestedUserIds: readonly string[],
): Promise<string[]> {
  const deduped = [...new Set(requestedUserIds.map((id) => id.toLowerCase()))].slice(0, CONVERSATION_NOTE_MENTIONS_MAX);
  if (deduped.length === 0) return [];
  const canQueryMemberPermission = ctx.actor.type === 'system' || ctx.role === 'owner' || ctx.role === 'admin';
  const isCommentThread = conversation.kind === 'comment_thread';
  if (canQueryMemberPermission) {
    const { rows } = await sql<{ id: string }>`
      SELECT u.id
      FROM unnest(${deduped}::uuid[]) WITH ORDINALITY AS u(id, ord)
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = ${ctx.orgId}::uuid
       AND m.user_id = u.id
      WHERE m.role IN ('owner', 'admin')
         OR (
           m.role IN ('member', 'viewer')
           AND (
             ${isCommentThread}
             OR COALESCE(ludy_kernel.member_has_permission(m.org_id, m.user_id, 'kernel.conversation.direct.read'), false)
           )
           AND (
             NOT EXISTS (
               SELECT 1
               FROM ludy_kernel.channel_access ca
               WHERE ca.org_id = m.org_id
                 AND ca.user_id = m.user_id
             )
             OR EXISTS (
               SELECT 1
               FROM ludy_kernel.channel_access ca
               WHERE ca.org_id = m.org_id
                 AND ca.user_id = m.user_id
                 AND ca.channel_connection_id = ${conversation.channel_connection_id}::uuid
             )
           )
         )
      ORDER BY u.ord`.execute(ctx.trx);
    return rows.map((r) => r.id);
  }
  const { rows } = await sql<{ id: string }>`
    SELECT u.id
    FROM unnest(${deduped}::uuid[]) WITH ORDINALITY AS u(id, ord)
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = ${ctx.orgId}::uuid
     AND m.user_id = u.id
    WHERE m.role IN ('owner', 'admin')
       OR (
         m.role IN ('member', 'viewer')
         AND (
           ${isCommentThread}
           OR (
             m.role = 'member'
             AND EXISTS (
               SELECT 1
               FROM ludy_kernel.role_assignment ra
               JOIN ludy_kernel.role_permission rp ON rp.role_key = ra.role_key
               WHERE ra.org_id = m.org_id
                 AND ra.user_id = m.user_id
                 AND ra.legal_entity_id IS NULL
                 AND rp.permission = 'kernel.conversation.direct.read'
             )
           )
         )
         AND (
           NOT EXISTS (
             SELECT 1
             FROM ludy_kernel.channel_access ca
             WHERE ca.org_id = m.org_id
               AND ca.user_id = m.user_id
           )
           OR EXISTS (
             SELECT 1
             FROM ludy_kernel.channel_access ca
             WHERE ca.org_id = m.org_id
               AND ca.user_id = m.user_id
               AND ca.channel_connection_id = ${conversation.channel_connection_id}::uuid
           )
         )
       )
    ORDER BY u.ord`.execute(ctx.trx);
  return rows.map((r) => r.id);
}

export const conversationNoteAdd = defineCommand({
  name: 'kernel.conversation.note',
  input: zConversationNoteAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ noteId: string }> => {
    const me = requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    const mentionedUserIds = await filterReadableMentionUserIds(ctx, conversation, input.mentionedUserIds ?? []);
    const note = await ctx.trx
      .insertInto('ludy_kernel.conversation_note')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        author_user_id: me,
        body: input.body,
        mentioned_user_ids: mentionedUserIds,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const notifyTargets = mentionedUserIds.filter((userId) => userId !== me);
    if (notifyTargets.length > 0) {
      await ctx.emit(CONVERSATION_NOTE_MENTIONED, {
        conversationId: conversation.id,
        noteId: note.id,
        mentionedUserIds: notifyTargets,
      });
    }
    // The note's text is private to the thread: the audit row holds ids, length and mention count only.
    ctx.audit({ conversation_id: conversation.id, note_id: note.id, length: input.body.length, mention_count: mentionedUserIds.length });
    return { noteId: note.id };
  },
});

// "Create task" (CV3, #3295, plan docs/plan/conversations.md section 4 point 2): follow-up work is an ordinary kernel task that links back to the thread, so the
// conversation stays New, Pending or Resolved on its own and the task lives in the org's task list. A person's click, or the approval of an AI coworker's ask (kernel.conversation.follow_up_approved, #4148): the thread is read and locked under
// row-level security first (a private message the caller may not read is "not found"), then kernel.task.create_from_conversation makes the task with a
// source_ref only kernel code sets. The task holds the title as typed or as approved (tainted in the second case) and nothing of the thread; the audit row holds ids, never a title.
export const conversationFollowUp = defineCommand({
  name: 'kernel.conversation.follow_up',
  input: zConversationFollowUp,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<ConversationFollowedUp> => {
    requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_conversation', {
      conversationId: conversation.id,
      title: input.title,
      positionId: input.assigneePositionId,
      due: input.due ?? null,
      // Under an approved proposal the title is what an AI coworker wrote (kernel.conversation.follow_up_approved, #4148), so the task is tainted; a person's own click has no proposal.
      tainted: ctx.proposalId !== null,
    });
    ctx.audit({ conversation_id: conversation.id, task_id: created.taskId });
    return { taskId: created.taskId };
  },
});

// The open tasks of one thread, for the contact panel: the tasks whose source_ref names it, any status but done and cancelled. Read by the thread's own rule
// (a thread the caller may not read is "not found") and the tasks' own (every member reads tasks). Ids, status, dates and the `tainted` mark; the title is the person's own text, or an AI coworker's
// when the task was made from its approved ask (`tainted`, #4148).
export const conversationTasks = defineQuery({
  name: 'kernel.conversation.tasks',
  input: zConversationId,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationTaskList> => {
    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!conversation) throw notFound();
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.task')
      .select(['id', 'title', 'status', 'assignee_position_id', 'due', 'created_at', 'tainted'])
      .where('org_id', '=', ctx.orgId)
      .where(sql<boolean>`source_ref @> ${JSON.stringify({ type: 'kernel.conversation', id: conversation.id })}::jsonb`)
      .where('status', 'not in', ['done', 'cancelled'])
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(CONVERSATION_TASKS_MAX)
      .execute();
    return {
      tasks: rows.map((t) => ({ id: t.id, title: t.title, status: t.status, assigneePositionId: t.assignee_position_id, due: t.due?.toISOString() ?? null, createdAt: t.created_at.toISOString(), tainted: t.tainted })),
    };
  },
});

// Bounded caller-scoped thread source for Dy's task title suggestion (#6577): runs strictly inside the caller's read transaction under Postgres RLS,
// checks global/org/module kill switches, AI budget exhaustion, and org auto_draft setting, and omits subject/messages when gated off.
export const conversationTaskTitleSource = defineQuery({
  name: 'kernel.conversation.task_title_source',
  input: zConversationId,
  access: WRITERS,
  handler: async (ctx, input): Promise<ConversationTaskTitleSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    }
    const { rows: convRows } = await sql<{
      id: string;
      kind: 'comment_thread' | 'direct' | 'email' | 'lead';
      channel_connection_id: string;
      channel_name: string;
      subject: string | null;
      write_allowed: boolean;
    }>`
      SELECT
        c.id,
        c.kind,
        c.channel_connection_id,
        pg_catalog.left(pg_catalog.btrim(COALESCE(ch.display_name, '')), ${CONVERSATION_TASK_TITLE_CHANNEL_CHARS}) AS channel_name,
        CASE WHEN c.subject IS NULL OR pg_catalog.btrim(c.subject) = '' THEN NULL ELSE pg_catalog.left(pg_catalog.btrim(c.subject), ${CONVERSATION_TASK_TITLE_SUBJECT_CHARS}) END AS subject,
        ludy_kernel.conversation_access(c.kind, c.channel_connection_id, true) AS write_allowed
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${input.conversationId}::uuid`.execute(ctx.trx);
    const conv = convRows[0];
    if (!conv) throw notFound();
    if (!conv.write_allowed) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
    }

    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('conversation', 'conversations')))
          )
        ) AS ai_stopped,
        (
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'conversation', NULL::uuid)
          OR ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'conversations', NULL::uuid)
        ) AS budget_spent`.execute(ctx.trx);
    const aiGate = aiGateRes.rows[0];
    const aiStopped = aiGate?.ai_stopped === true;
    const aiBudgetSpent = aiGate?.budget_spent === true;
    const wordsAllowed = await autoDraftOf(ctx);

    if (!wordsAllowed || aiStopped || aiBudgetSpent) {
      return zConversationTaskTitleSourceOutput.parse({
        conversationId: conv.id,
        kind: conv.kind,
        channelName: conv.channel_name,
        subject: null,
        aiStopped,
        aiBudgetSpent,
        wordsAllowed,
        messages: [],
      });
    }

    const { rows: msgRows } = await sql<{ direction: string; body: string }>`
      SELECT m.direction, pg_catalog.left(m.body, ${CONVERSATION_TASK_TITLE_MESSAGE_CHARS}) AS body
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.conversation_id = ${conv.id}::uuid
        AND m.platform_removed_at IS NULL
        AND m.hidden_at IS NULL
        AND pg_catalog.btrim(COALESCE(m.body, '')) <> ''
      ORDER BY m.seq DESC
      LIMIT ${CONVERSATION_TASK_TITLE_MESSAGES_MAX}`.execute(ctx.trx);

    const messages = msgRows.reverse().map((m) => ({
      from: m.direction === 'in' ? ('customer' as const) : ('business' as const),
      text: m.body,
    }));

    return zConversationTaskTitleSourceOutput.parse({
      conversationId: conv.id,
      kind: conv.kind,
      channelName: conv.channel_name,
      subject: conv.subject,
      aiStopped: false,
      aiBudgetSpent: false,
      wordsAllowed: true,
      messages,
    });
  },
});

// IDs and counts only R0 audit command for Dy's conversation task title suggestion (#6577). Never stores message text or suggested titles.
export const conversationTaskTitleAudit = defineCommand({
  name: 'kernel.conversation.task_title_audit',
  input: zConversationTaskTitleAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: WRITERS,
  writes: [],
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    requireUser(ctx);
    ctx.audit({
      conversation_id: input.conversationId,
      ai_state: input.aiState,
      messages_count: input.messagesCount,
      source_chars: input.sourceChars,
      suggested: input.suggested,
      refused_code: input.refusedCode,
    });
    return { ok: true };
  },
});

export const conversationLinkContact = defineCommand({
  name: 'kernel.conversation.link_contact',
  input: zConversationLinkContact,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    requireUser(ctx);
    const convPeek = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'identity_id', 'kind', 'channel_connection_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!convPeek) throw notFound();
    await requireConversationWriteAccess(ctx, convPeek.kind, convPeek.channel_connection_id);
    if (input.partyId) {
      const party = await ctx.trx.selectFrom('ludy_kernel.party').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.partyId).executeTakeFirst();
      if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    // Lock the target conversation and all matching same-kind verified sibling threads in deterministic id order in PostgreSQL
    // while returning only the target conversation row (matching erase_contact) so large histories do not transfer unbounded lists.
    const locked = await sql<{ id: string; identity_id: string | null; kind: string; channel_connection_id: string }>`
      WITH locked AS MATERIALIZED (
        SELECT c.id, c.identity_id, c.kind, c.channel_connection_id
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND (
            c.id = ${convPeek.id}::uuid
            OR (
              ${convPeek.identity_id !== null}
              AND c.identity_id = ${convPeek.identity_id}::uuid
              AND c.kind = ${convPeek.kind}
              AND c.sender_unverified = false
            )
          )
        ORDER BY c.id
        FOR UPDATE OF c
      )
      SELECT id, identity_id, kind, channel_connection_id
      FROM locked
      WHERE id = ${convPeek.id}::uuid`.execute(ctx.trx);
    const conversation = locked.rows[0];
    if (!conversation) throw notFound();
    if (
      conversation.identity_id !== convPeek.identity_id ||
      conversation.kind !== convPeek.kind ||
      conversation.channel_connection_id !== convPeek.channel_connection_id
    ) {
      throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
    }
    // A person's decision about who this is: it holds for the customer's other threads of the same kind, never across kinds. It is marked a person's (#8188), and a person who
    // links the party a connected app had linked takes the link over. The twin of a connected app writes no mark: the database stamps its link 'grant', and the citation of a
    // customer's own message (crm.quote.accept_approved) accepts only a link a person made.
    const linkedBy = (await inMcpEngageWrite(ctx)) ? {} : { party_linked_by: input.partyId ? ('person' as const) : null };
    await ctx.trx.updateTable('ludy_kernel.conversation').set({ party_id: input.partyId, ...linkedBy, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', conversation.id).execute();
    if (conversation.identity_id) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({ party_id: input.partyId, ...linkedBy, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('identity_id', '=', conversation.identity_id)
        .where('kind', '=', conversation.kind)
        // A thread whose sender nobody vouched for does not get the link from another thread: a person links it (seeing its mark) or it keeps none.
        .where('sender_unverified', '=', false)
        .execute();
    }
    ctx.audit({ conversation_id: conversation.id, party_id: input.partyId });
    return { conversationId: conversation.id };
  },
});

// A person applies an intent to a thread, changes it or clears it (CV3, #2306): their own decision, in their name. What the AI coworker suggests is read
// apart (kernel.conversation.intent_source feeds it) and never stored; this label is the only thing kept, and the database refuses every writer but a
// person. Nothing is routed, assigned, resolved or hidden by it. The audit row holds the label (one of five words), never a text.
export const conversationSetIntent = defineCommand({
  name: 'kernel.conversation.set_intent',
  input: zConversationSetIntent,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string; intent: ConversationIntent | null }> => {
    const me = requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    const row = await ctx.trx.selectFrom('ludy_kernel.conversation').select('intent').where('org_id', '=', ctx.orgId).where('id', '=', conversation.id).executeTakeFirstOrThrow();
    const before = (row.intent as ConversationIntent | null) ?? null;
    if (before !== input.intent) {
      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({ intent: input.intent, intent_set_by: input.intent ? me : null, intent_set_at: input.intent ? ctx.now : null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', conversation.id)
        .execute();
    }
    ctx.audit({ conversation_id: conversation.id, label: input.intent, before, ...(before === input.intent ? { unchanged: true } : {}) });
    return { conversationId: conversation.id, intent: input.intent };
  },
});

export interface IntentSource {
  id: string;
  lastSeq: number;
  // The customer's last messages (tainted external text), oldest first, each cut short.
  texts: string[];
}

// What the intent suggestion reads: for each of the threads the caller may read (row-level security decides, so a thread they may not read is not here),
// the customer's last messages. Read only; the model call is made by the API's handler outside this transaction, through the AI meter.
export const conversationIntentSource = defineQuery({
  name: 'kernel.conversation.intent_source',
  input: zConversationIntentSuggest,
  access: WRITERS,
  handler: async (ctx, input): Promise<IntentSource[]> => {
    const { rows } = await sql<{ id: string; last_seq: number; texts: string[] | null }>`
      SELECT c.id, c.last_seq,
             (SELECT pg_catalog.array_agg(t.body ORDER BY t.seq) FROM (
                SELECT pg_catalog.left(m.body, ${CONVERSATION_INTENT_CHARS}) AS body, m.seq FROM ludy_kernel.conversation_message m
                WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND m.direction = 'in' AND m.platform_removed_at IS NULL AND pg_catalog.btrim(m.body) <> ''
                ORDER BY m.seq DESC LIMIT ${CONVERSATION_INTENT_MESSAGES}) t) AS texts
      FROM ludy_kernel.conversation c
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ANY(${input.conversationIds}::uuid[])`.execute(ctx.trx);
    const byId = new Map(rows.map((r) => [r.id, { id: r.id, lastSeq: r.last_seq, texts: r.texts ?? [] }]));
    // In the order asked, each thread once.
    return [...new Set(input.conversationIds)].flatMap((id) => {
      const found = byId.get(id);
      return found ? [found] : [];
    });
  },
});

export interface ContactCandidates {
  // The name the platform gave the customer (tainted), when it gave one.
  customerName: string | null;
  // Contacts of the org whose email is the address an email customer writes from (deterministic: the address, folded to lower case).
  email: Array<{ partyId: string; name: string }>;
  // Contacts of the org that carry a phone number the customer wrote in this thread (deterministic: the phone key).
  phone: Array<{ partyId: string; name: string }>;
  // Contacts whose name resembles the customer's (the words they share, ignoring case and Vietnamese marks), the likeliest first.
  names: Array<{ partyId: string; name: string }>;
}

// The contacts a thread's customer may be, for a person to link (CV3, #2306). A thread already linked has none to suggest. The phone match is
// deterministic: a number the customer wrote, in the form of the party's own phone key. The name match is the words the two names share. Row-level
// security applies to the thread and to the contacts, so a member sees only what they may. Nothing is linked here: link_contact is a person's click.
export const conversationContactCandidates = defineQuery({
  name: 'kernel.conversation.contact_candidates',
  input: zConversationContactMatches,
  access: WRITERS,
  handler: async (ctx, input): Promise<ContactCandidates> => {
    const { rows } = await sql<{ party_id: string | null; identity_name: string | null; address: string | null; wa_id: string | null }>`
      SELECT c.party_id, i.display_name AS identity_name, CASE WHEN c.kind = 'email' AND NOT c.sender_unverified THEN i.external_user_id END AS address,
             CASE WHEN ch.provider = 'whatsapp' THEN i.external_user_id END AS wa_id
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      LEFT JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${input.conversationId}::uuid`.execute(ctx.trx);
    const thread = rows[0];
    if (!thread) throw notFound();
    const none: ContactCandidates = { customerName: thread.identity_name, email: [], phone: [], names: [] };
    if (thread.party_id !== null) return none;
    // An email customer's address is the deterministic key: a contact that carries it (ignoring case) is the first candidate. Not for a sender the
    // receiving server did not vouch for: anyone can write a customer's address in From.
    const byEmail =
      thread.address === null
        ? []
        : (
            await sql<{ id: string; name: string }>`
              SELECT p.id, p.name FROM ludy_kernel.party p
              WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(p.email)) = ${thread.address}
              ORDER BY p.name, p.id LIMIT ${CONVERSATION_CONTACT_MATCHES_MAX}`.execute(ctx.trx)
          ).rows;
    // The numbers the customer wrote in this thread, most recent messages first.
    const written = await sql<{ body: string }>`
      SELECT pg_catalog.left(m.body, 2000) AS body FROM ludy_kernel.conversation_message m
      WHERE m.org_id = ${ctx.orgId}::uuid AND m.conversation_id = ${input.conversationId}::uuid AND m.direction = 'in' AND m.platform_removed_at IS NULL
      ORDER BY m.seq DESC LIMIT 20`.execute(ctx.trx);
    const keys: string[] = [];
    // A WhatsApp customer's id is their phone number in digits (`wa_id`, #3131): the first, deterministic key, with no model and no number to find in the text.
    // An id that is not a phone number (Meta may give another identifier) gives none.
    const waKey = thread.wa_id !== null && /^\d{7,15}$/.test(thread.wa_id) ? phoneKey(thread.wa_id) : null;
    if (waKey !== null) keys.push(waKey);
    for (const { body } of written.rows) for (const key of phoneKeysIn(body)) if (!keys.includes(key) && keys.length < 3) keys.push(key);
    const phone =
      keys.length === 0
        ? []
        : (
            await sql<{ id: string; name: string }>`
              SELECT p.id, p.name FROM ludy_kernel.party p
              WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND p.phone IS NOT NULL AND ludy_kernel.phone_key(p.phone) = ANY(${keys}::text[])
              ORDER BY p.name, p.id LIMIT ${CONVERSATION_CONTACT_MATCHES_MAX}`.execute(ctx.trx)
          ).rows;
    // Words of two letters or more, folded; a one-word name needs that word, a longer one needs two of its words, so "Nguyễn" alone does not match everyone.
    // The stored search column (its GIN index) narrows the contacts to those with any of the words before a name is folded, so a big address book is not
    // folded name by name.
    const names =
      thread.identity_name === null
        ? []
        : (
            await sql<{ id: string; name: string }>`
              WITH tok AS (
                SELECT DISTINCT w FROM pg_catalog.unnest(pg_catalog.string_to_array(ludy_kernel.search_fold(${thread.identity_name}), ' ')) AS w WHERE pg_catalog.length(w) >= 2
              ), need AS (SELECT LEAST(2, pg_catalog.count(*))::int AS n FROM tok),
              q AS (SELECT pg_catalog.to_tsquery('pg_catalog.simple', pg_catalog.string_agg(w, ' | ')) AS tsq FROM tok),
              near AS (
                SELECT p.id, p.name, ludy_kernel.search_fold(p.name) AS folded FROM ludy_kernel.party p, q
                WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND p.search @@ q.tsq
              )
              SELECT near.id, near.name FROM near JOIN tok ON pg_catalog.strpos(' ' || near.folded || ' ', ' ' || tok.w || ' ') > 0
              GROUP BY near.id, near.name HAVING pg_catalog.count(*) >= (SELECT n FROM need) AND (SELECT n FROM need) > 0
              ORDER BY pg_catalog.count(*) DESC, near.name, near.id LIMIT ${CONVERSATION_CONTACT_MATCHES_MAX + 3}`.execute(ctx.trx)
          ).rows;
    const known = new Set([...byEmail, ...phone].map((r) => r.id));
    return {
      customerName: thread.identity_name,
      email: byEmail.map((r) => ({ partyId: r.id, name: r.name })),
      phone: phone.filter((r) => !byEmail.some((e) => e.id === r.id)).map((r) => ({ partyId: r.id, name: r.name })),
      names: names.filter((r) => !known.has(r.id)).map((r) => ({ partyId: r.id, name: r.name })),
    };
  },
});

export const conversationMarkRead = defineCommand({
  name: 'kernel.conversation.mark_read',
  input: zConversationMarkRead,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    const me = requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await markRead(ctx, conversation.id, me, Math.min(input.seq, conversation.last_seq));
    return { conversationId: conversation.id };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// The inbox (CV3, #2306): who is replying, who is available, whom a new conversation is told to, and the Home read
// ---------------------------------------------------------------------------------------------------------------------

// The notification kind of a conversation that needs an answer: ids only, the screen reads the thread itself.
export const CONVERSATION_NEW = 'kernel.conversation_new';
// A thread whose newest customer message is older than this is not told as new.
const NEW_NOTICE_AGE_MS = 24 * 3_600_000;

// Tells the members who can answer a conversation that has become New: the assignee when there is one and they can read it; else the available
// members who can read it; else the owners and admins (whoever is away). The readers are those the database lets read the thread
// (ludy_kernel.conversation_readers, the same rule as conversation_access, never a viewer). One notification per member for each time a thread becomes
// New (the key carries the message that did it), no text in it.
async function routeNewConversation(ctx: CommandContext, conversationId: string, assignee: string | null, seq: number): Promise<number> {
  const { rows } = await sql<{ user_id: string; available: boolean }>`SELECT user_id, available FROM ludy_kernel.conversation_readers(${conversationId}::uuid)`.execute(ctx.trx);
  // A member who turned this kind off is not told: the choice below is made among those who did not, so the fallback still runs when the available
  // readers all muted it.
  const muted = new Set((await sql<{ user_id: string }>`SELECT user_id FROM ludy_kernel.notification_mute WHERE org_id = ${ctx.orgId}::uuid AND kind = ${CONVERSATION_NEW}`.execute(ctx.trx)).rows.map((r) => r.user_id));
  const open = rows.filter((r) => !muted.has(r.user_id));
  let users: string[] = [];
  if (assignee && open.some((r) => r.user_id === assignee)) users = [assignee];
  else {
    users = open.filter((r) => r.available).map((r) => r.user_id);
    if (users.length === 0) {
      const admins = new Set(await ownersAndAdmins(ctx));
      users = open.filter((r) => admins.has(r.user_id)).map((r) => r.user_id);
    }
  }
  if (users.length === 0) return 0;
  return notifyMembers(ctx, { kind: CONVERSATION_NEW, users, key: `conversation:${conversationId}:${seq}`, subject: { type: 'kernel.conversation', id: conversationId } });
}

// "Linh is replying": a member typing a reply marks the thread for 60 seconds, at most once in 20 seconds per thread and member (a later call inside the
// window changes nothing and answers `marked: false`). The marker is read with the thread (the summary's `composing`), by those who read it, never
// the member's own; the member who sends (or leaves) removes theirs. No text: the thread's id in the audit row.
export const conversationComposing = defineCommand({
  name: 'kernel.conversation.composing',
  input: zConversationComposing,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<{ marked: boolean }> => {
    const me = requireUser(ctx);
    // The thread as this member reads it: one they may not read is not found, and the marker's own policy refuses one they may not write.
    const thread = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'channel_connection_id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!thread) throw notFound();
    if (thread.kind === 'lead') return { marked: false };
    await requireConversationWriteAccess(ctx, thread.kind, thread.channel_connection_id);
    const current = await ctx.trx
      .selectFrom('ludy_kernel.conversation_composing')
      .select('updated_at')
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', thread.id)
      .where('user_id', '=', me)
      .executeTakeFirst();
    if (current && ctx.now.getTime() - current.updated_at.getTime() < CONVERSATION_COMPOSING_EVERY_SECONDS * 1000) return { marked: false };
    const expires = new Date(ctx.now.getTime() + CONVERSATION_COMPOSING_SECONDS * 1000);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_composing')
      .values({ org_id: ctx.orgId, conversation_id: thread.id, channel_connection_id: thread.channel_connection_id, kind: thread.kind, user_id: me, expires_at: expires, updated_at: ctx.now })
      .onConflict((oc) => oc.columns(['org_id', 'conversation_id', 'user_id']).doUpdateSet({ expires_at: expires, updated_at: ctx.now }))
      .execute();
    ctx.audit({ conversation_id: thread.id });
    return { marked: true };
  },
});

// A member's availability: available, or away (until a time, or until they say so). It only decides whom a new conversation is told to; an away member
// still reads and answers whatever they open.
export const conversationSetAvailability = defineCommand({
  name: 'kernel.conversation.set_availability',
  input: zAvailabilitySet,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<Availability['me']> => {
    const me = requireUser(ctx);
    const until = input.status === 'away' && input.until ? new Date(input.until) : null;
    if (until && until.getTime() <= ctx.now.getTime()) throw new DomainError('AVAILABILITY_PAST', 422, 'Giờ quay lại phải ở tương lai');
    await ctx.trx
      .insertInto('ludy_kernel.member_availability')
      .values({ org_id: ctx.orgId, user_id: me, status: input.status, until, updated_at: ctx.now })
      .onConflict((oc) => oc.columns(['org_id', 'user_id']).doUpdateSet({ status: input.status, until, updated_at: ctx.now }))
      .execute();
    ctx.audit({ status: input.status });
    return { userId: me, status: input.status, until: until ? until.toISOString() : null };
  },
});

// The team's availability for the inbox: every member who set it, and the caller's own (available when never set). An `until` that has passed reads as
// available again.
export const conversationAvailability = defineQuery({
  name: 'kernel.conversation.availability',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx): Promise<Availability> => {
    const me = viewerOf(ctx);
    const rows = await ctx.trx.selectFrom('ludy_kernel.member_availability').select(['user_id', 'status', 'until']).where('org_id', '=', ctx.orgId).orderBy('user_id').execute();
    const now = Date.now();
    const entry = (r: { user_id: string; status: string; until: Date | null }): Availability['me'] => {
      const over = r.status === 'away' && r.until !== null && r.until.getTime() <= now;
      return { userId: r.user_id, status: over ? 'available' : (r.status as 'available' | 'away'), until: over || r.until === null ? null : r.until.toISOString() };
    };
    const members = rows.map(entry);
    return { me: members.find((m) => m.userId === me) ?? { userId: me ?? '', status: 'available', until: null }, members };
  },
});

// Home's "Hôm nay cần bạn" (#2383): the conversations that wait for this member, read by the member's own rule (a thread they may not read, because of a
// channel limit or a missing direct-message permission, is not here): New and unassigned, or assigned to them, with the customer's message last. Grouped
// by channel provider (#13663) so the user never sees repeated generic rows for the same channel and todayCount() stays exact. No text and no name: the
// items carry the channel's provider code and count (plus the earliest reply window when present), and `href` is a path inside the org. A viewer reads none.
const TODAY_CHANNEL_GROUPS = 20;
const TODAY_CHANNEL_KEYS = new Set([
  'facebook_page',
  'instagram',
  'zalo_oa',
  'telegram',
  'whatsapp',
  'tiktok_shop',
  'web_chat',
  'email',
]);
export const conversationToday = defineQuery({
  name: 'kernel.conversation.today',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<TodayItem[]> => {
    const me = viewerOf(ctx);
    if (!me || ctx.role === 'viewer') return [];
    const waiting = sql`FROM ludy_kernel.conversation c JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.status = 'new' AND c.kind <> 'lead' AND (c.assignee_user_id IS NULL OR c.assignee_user_id = ${me}::uuid)`;
    const { rows } = await sql<{
      provider: string;
      n: string;
      single_conversation_id: string | null;
      single_channel_id: string | null;
      earliest_reply_window: Date | null;
    }>`
      SELECT
        ch.provider,
        count(*)::text AS n,
        CASE WHEN count(*) = 1 THEN min(c.id::text) ELSE NULL END AS single_conversation_id,
        CASE WHEN count(DISTINCT c.channel_connection_id) = 1 THEN min(c.channel_connection_id::text) ELSE NULL END AS single_channel_id,
        min(c.reply_window_until) FILTER (WHERE c.reply_window_until > now()) AS earliest_reply_window
      ${waiting}
      GROUP BY ch.provider
      ORDER BY count(*) DESC, ch.provider ASC
      LIMIT ${TODAY_CHANNEL_GROUPS}`.execute(ctx.trx);
    if (rows.length === 0) return [];
    const items: TodayItem[] = rows.map((r) => {
      const count = Number(r.n);
      const href = r.single_conversation_id
        ? `/social/inbox?c=${r.single_conversation_id}`
        : r.single_channel_id
          ? `/social/inbox?status=new&channel=${r.single_channel_id}`
          : '/social/inbox?status=new';
      if (count === 1 && r.single_conversation_id) {
        return {
          kind: 'message',
          app: 'conversations',
          id: `channel:${r.provider}`,
          title: { key: 'conversations.oneUnanswered', params: { provider: r.provider } },
          count: 1,
          ...(r.earliest_reply_window ? { dueAt: r.earliest_reply_window.toISOString() } : {}),
          href,
        };
      }
      const channelKey = TODAY_CHANNEL_KEYS.has(r.provider) ? r.provider : 'other';
      return {
        kind: 'message',
        app: 'conversations',
        id: `channel:${r.provider}`,
        title: { key: `conversations.channelUnanswered.${channelKey}`, params: { count } },
        count,
        ...(r.earliest_reply_window ? { dueAt: r.earliest_reply_window.toISOString() } : {}),
        href,
      };
    });
    return zTodayItems.parse(items);
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// The sandbox's demo comment
// ---------------------------------------------------------------------------------------------------------------------

// A member asks the offline sandbox for a comment on a post, so the whole flow runs on a laptop with no platform account.
// The command checks the connection and returns the event; the API puts it through the same intake a platform's notice takes
// (conversation_inbound_enqueue, then the worker's ingest), so nothing here writes a conversation.
export const conversationSandboxComment = defineCommand({
  name: 'kernel.conversation.sandbox_comment',
  input: zConversationSandboxComment,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ accountId: string; events: ConversationEvent[] }> => {
    requireUser(ctx);
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status', 'external_account_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!connection || connection.provider !== 'sandbox') throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Chỉ kênh thử nghiệm mới tạo được bình luận mẫu');
    if (connection.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    const stamp = `${ctx.now.getTime().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const messageId = `sbx_in_${stamp}`;
    const event: ConversationEvent = {
      kind: 'comment_thread',
      threadId: input.threadId ?? messageId,
      postId: input.postId,
      messageId,
      direction: 'in',
      // One demo customer per name, so a follow-up comes from the same person.
      // The id is a hash of the whole name, so two names never share one customer, whatever their script.
      contact: { id: `sbx_user_${createHash('sha256').update(input.fromName.normalize('NFC').toLowerCase()).digest('hex').slice(0, 24)}`, name: input.fromName },
      text: input.text,
      at: ctx.now.toISOString(),
    };
    ctx.audit({ connection_id: input.connectionId, length: input.text.length });
    return { accountId: connection.external_account_id, events: [event] };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Retention, erasure and purge (CV6, #2305). Nothing here reads a message out: the audit rows, the counts returned and the logs
// carry ids and numbers only.
// ---------------------------------------------------------------------------------------------------------------------

async function retentionOf(ctx: QueryContext | CommandContext): Promise<ConversationRetention> {
  const row = await ctx.trx.selectFrom('ludy_kernel.conversation_setting').select('retention_months').where('org_id', '=', ctx.orgId).executeTakeFirst();
  if (!row) return { retentionMonths: CONVERSATION_RETENTION_DEFAULT_MONTHS as 24, isDefault: true };
  const months = row.retention_months;
  return { retentionMonths: months === 6 || months === 12 || months === 24 ? months : null, isDefault: false };
}

export const conversationRetention = defineQuery({
  name: 'kernel.conversation.retention',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationRetention> => retentionOf(ctx),
});

// How long the org keeps a thread after its last message (6, 12 or 24 months), or until a person deletes it. The daily retention job
// deletes the threads past it. Shortening it deletes the older threads at the next run, so it is R2 and for owners and admins.
export const conversationRetentionSet = defineCommand({
  name: 'kernel.conversation.retention_set',
  input: zConversationRetentionSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationRetention> => {
    const me = requireUser(ctx);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, retention_months: input.retentionMonths, set_by: me })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ retention_months: input.retentionMonths, set_by: me, updated_at: ctx.now }))
      .execute();
    ctx.audit({ retention_months: input.retentionMonths });
    return { retentionMonths: input.retentionMonths, isDefault: false };
  },
});

// Deletes threads and what hangs on them (messages, notes and read marks go with a thread by the foreign keys). Returns counts.
// Shared erasure helpers (`deleteThreads`, `eraseGoneProposals`, `deleteOrphanIdentities`, `eraseConnectionConversations`) live in `./conversation-erase.ts`.

// Deletes all comment-thread messages authored by the target identities and marks any affected active drafts stale in one set-based statement.
// Callers must lock affected conversation rows FOR UPDATE before calling so openDraft cannot race with the DELETE/UPDATE snapshot.
async function deleteAuthoredMessages(ctx: CommandContext, authorIdentityIds: readonly string[]): Promise<number> {
  if (authorIdentityIds.length === 0) return 0;
  const { rows } = await sql<{ id: string; conversation_id: string }>`
    WITH gone AS (
      DELETE FROM ludy_kernel.conversation_message m
      WHERE m.org_id = ${ctx.orgId}::uuid AND m.author_identity_id = ANY(${authorIdentityIds}::uuid[])
      RETURNING m.id, m.conversation_id
    ),
    staled AS (
      UPDATE ludy_kernel.conversation_draft d
      SET state = 'stale', body = NULL, decided_at = ${ctx.now}::timestamptz
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.conversation_id IN (SELECT DISTINCT conversation_id FROM gone)
        AND d.state IN ('requested', 'live')
    )
    SELECT id, conversation_id FROM gone`.execute(ctx.trx);
  if (rows.length > 0) {
    const affectedConversationIds = rows.map((r) => r.conversation_id);
    await scrubRemovedInboundBundles(ctx, {
      messageIds: rows.map((r) => r.id),
      conversationIds: affectedConversationIds,
    });
    await scrubCommentSuggestionsForConversations(ctx, affectedConversationIds);
  }
  return rows.length;
}

// Erases one customer at the org's request (a data subject asking, or the org's own decision): every thread of the person whose
// thread this is, with its messages, notes and read marks, and the person's identity. A comment thread that others replied in goes
// whole, since a reply is stored with its thread, not with its author. Irreversible, so R3 (a fresh second factor), owners and
// admins only. If the customer writes again, a new thread opens: erasing is not blocking. A copy of a message in a backup is
// outside this command's reach and goes with the backup's own retention (the runbook says so).
export const conversationEraseContact = defineCommand({
  name: 'kernel.conversation.erase_contact',
  input: zConversationEraseContact,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<ConversationErased> => {
    requireUser(ctx);
    // Peek at the conversation, optional message author, and identity before acquiring locks so the lock hierarchy stays strictly
    // channel_connection -> lockCustomerKeys -> conversation_identity -> conversation -> conversation_message -> conversation_draft across all commands.
    const convPeek = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'identity_id', 'kind'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!convPeek) throw notFound();
    let subjectPeek = convPeek.identity_id;
    if (input.messageId) {
      const msgPeek = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('author_identity_id')
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', convPeek.id)
        .where('id', '=', input.messageId)
        .executeTakeFirst();
      if (!msgPeek?.author_identity_id) throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin của khách này');
      subjectPeek = msgPeek.author_identity_id;
    }
    const subjectRowPeek = subjectPeek
      ? await ctx.trx
          .selectFrom('ludy_kernel.conversation_identity')
          .select(['id', 'provider', 'account_scope', 'external_user_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', subjectPeek)
          .executeTakeFirst()
      : undefined;
    // Lock affected YouTube channel_connection rows BEFORE customer/identity/conversation locks so erase_contact shares
    // channel_connection -> conversation lock order with ingestEvents, conversationEraseChannel, conversationPurgeExpired, and conversationHideRecord.
    // Lock all YouTube connections of the org when subjectRowPeek is YouTube so a thread committed on another YouTube connection
    // before lockCustomerKeys cannot invert channel_connection -> conversation inside deleteThreads.
    const prelockedYtRows =
      subjectRowPeek?.provider === 'youtube'
        ? await sql<{ id: string }>`
            SELECT cc.id
            FROM ludy_kernel.channel_connection cc
            WHERE cc.org_id = ${ctx.orgId}::uuid
              AND cc.provider = 'youtube'
            ORDER BY cc.id
            FOR NO KEY UPDATE`.execute(ctx.trx)
        : await sql<{ id: string }>`
            SELECT cc.id
            FROM ludy_kernel.channel_connection cc
            WHERE cc.org_id = ${ctx.orgId}::uuid
              AND cc.provider = 'youtube'
              AND cc.id IN (
                SELECT DISTINCT c.channel_connection_id
                FROM ludy_kernel.conversation c
                WHERE c.org_id = ${ctx.orgId}::uuid
                  AND c.id = ${convPeek.id}::uuid
              )
            ORDER BY cc.id
            FOR NO KEY UPDATE`.execute(ctx.trx);
    const prelockedYtIds = new Set(prelockedYtRows.rows.map((r) => r.id));
    let tombstoneKey: string | undefined;
    let isPeekK1 = false;
    const identityLockIds: string[] = subjectPeek ? [subjectPeek] : [];
    if (subjectRowPeek) {
      const lockKeys: string[] = [];
      isPeekK1 = TOMBSTONE_KEY_RE.test(subjectRowPeek.external_user_id);
      if (isPeekK1) {
        tombstoneKey = subjectRowPeek.external_user_id;
        lockKeys.push(tombstoneKey);
      } else {
        const h = await sql<{ h: string }>`SELECT ludy_kernel.conversation_identity_hash(${subjectRowPeek.provider}, ${subjectRowPeek.external_user_id}) AS h`.execute(ctx.trx);
        tombstoneKey = `erased:${h.rows[0]?.h ?? ''}`;
        lockKeys.push(tombstoneKey, subjectRowPeek.external_user_id);
        const k1Peek = await ctx.trx
          .selectFrom('ludy_kernel.conversation_identity')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('provider', '=', subjectRowPeek.provider)
          .where('account_scope', '=', subjectRowPeek.account_scope)
          .where('external_user_id', '=', tombstoneKey)
          .executeTakeFirst();
        if (k1Peek) identityLockIds.push(k1Peek.id);
      }
      await lockCustomerKeys(ctx, subjectRowPeek.provider, lockKeys);
    }
    if (identityLockIds.length > 0) await lockIdentityIds(ctx, identityLockIds);
    // Lock matching identity rows via primary key or conversation_identity_external_scope_uq (O(1)) before locking any conversation rows.
    const lockedIdentities =
      subjectRowPeek && tombstoneKey
        ? isPeekK1
          ? await ctx.trx
              .selectFrom('ludy_kernel.conversation_identity')
              .select(['id', 'external_user_id'])
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', subjectRowPeek.id)
              .orderBy('id')
              .forUpdate()
              .execute()
          : await ctx.trx
              .selectFrom('ludy_kernel.conversation_identity')
              .select(['id', 'external_user_id'])
              .where('org_id', '=', ctx.orgId)
              .where('provider', '=', subjectRowPeek.provider)
              .where('account_scope', '=', subjectRowPeek.account_scope)
              .where('external_user_id', 'in', [tombstoneKey, subjectRowPeek.external_user_id])
              .orderBy('id')
              .forUpdate()
              .execute()
        : [];
    const k1Row = lockedIdentities.find((row) => TOMBSTONE_KEY_RE.test(row.external_user_id));
    // Delete only the target subject's threads and authored messages (matching detail.others and personal_data_find counts),
    // while locking any matching k1 tombstone row for safe watermark consolidation afterward.
    const plainRow = !isPeekK1 ? lockedIdentities.find((row) => row.id === subjectRowPeek?.id && !TOMBSTONE_KEY_RE.test(row.external_user_id)) : undefined;
    const targetIds = subjectPeek ? [subjectPeek] : [];
    // Lock the target conversation, all customer-owned threads, and any other threads holding comments by targetIds via three indexed
    // UNION branches before taking FOR UPDATE OF c in deterministic id order, returning only the single target conversation row.
    const lockedConvs = await sql<ConversationRow>`
      WITH target_convs AS (
        SELECT ${convPeek.id}::uuid AS id
        UNION
        SELECT c.id
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND ${targetIds.length > 0}
          AND c.identity_id IS NOT NULL
          AND c.identity_id = ANY(${targetIds}::uuid[])
        UNION
        SELECT m.conversation_id AS id
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND ${targetIds.length > 0}
          AND m.author_identity_id IS NOT NULL
          AND m.author_identity_id = ANY(${targetIds}::uuid[])
      ),
      locked AS MATERIALIZED (
        SELECT c.*
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.id IN (SELECT id FROM target_convs)
        ORDER BY c.id
        FOR UPDATE OF c
      )
      SELECT ${sql.raw(CONVERSATION_COLUMNS.join(', '))}
      FROM locked
      ORDER BY id`.execute(ctx.trx);
    const conversation = lockedConvs.rows.find((row) => row.id === convPeek.id);
    const lockedConvIds = lockedConvs.rows.map((row) => row.id);
    if (!conversation) throw notFound();
    let subject = conversation.identity_id;
    if (input.messageId) {
      const m = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select('author_identity_id')
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conversation.id)
        .where('id', '=', input.messageId)
        .executeTakeFirst();
      if (!m?.author_identity_id) throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin của khách này');
      subject = m.author_identity_id;
    }
    if (subject !== subjectPeek || (subjectRowPeek && !k1Row && !plainRow)) {
      throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
    }
    // Lock child conversation_message rows BEFORE crm.dy_bundle_conv so deleteThreads/deleteAuthoredMessages follow
    // channel_connection -> conversation -> conversation_message -> crm.dy_bundle_conv -> dy_action_bundle.
    if (lockedConvIds.length > 0) {
      await sql`
        SELECT m.id FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ANY (${lockedConvIds}::uuid[])
        ORDER BY m.id
        FOR UPDATE OF m`.execute(ctx.trx);
    }
    const prelockedPartyConvSet = new Set(lockedConvIds);
    await lockSourceConversationParties(ctx, lockedConvIds);
    await acquireDyBundleConvLocks(ctx, lockedConvIds);
    const erased =
      targetIds.length > 0
        ? await deleteThreads(ctx, sql`c.identity_id = ANY(${targetIds}::uuid[])`, prelockedYtIds, prelockedPartyConvSet)
        : await deleteThreads(ctx, sql`c.id = ${conversation.id}::uuid`, prelockedYtIds, prelockedPartyConvSet);
    if (subject) {
      // What the customer wrote in other people's comment threads goes too, wherever it is (a reply is stored with the thread, not with
      // its author), and any live or requested drafts on those locked threads go stale atomically inside PostgreSQL.
      const count = await deleteAuthoredMessages(ctx, targetIds);
      erased.messages += count;
      // What an AI coworker proposed about those comments (a private reply to one, hiding one: E4 #3863) names them by message id, and goes with them: the definer finds what lost its message.
      if (count > 0) await eraseGoneProposals(ctx);
      // The identity stays as a tombstone: no name, no party, and no platform id, only a keyed hash of it, so the intake still recognises
      // the customer (and refuses anything dated at or before now) while a copy of the database or the export cannot name them.
      const subjectRow = k1Row ?? plainRow;
      if (subjectRow && tombstoneKey) {
        if (k1Row && plainRow && k1Row.id !== plainRow.id) {
          // Compare watermarks in PostgreSQL (and keep k1Row if still referenced by any legacy rows) so whichever row carries the
          // later erased_at survives at full microsecond precision without tripping the deferred tombstone-delete or reference guard.
          const cmp = await sql<{ keep_k1: boolean }>`
            SELECT (
              EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = k.org_id AND c.identity_id = k.id)
              OR EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = k.org_id AND m.author_identity_id = k.id)
              OR (k.erased_at IS NOT NULL AND (p.erased_at IS NULL OR k.erased_at >= p.erased_at))
            ) AS keep_k1
            FROM ludy_kernel.conversation_identity k
            JOIN ludy_kernel.conversation_identity p ON p.org_id = k.org_id
            WHERE k.org_id = ${ctx.orgId}::uuid AND k.id = ${k1Row.id}::uuid AND p.id = ${plainRow.id}::uuid`.execute(ctx.trx);
          if (cmp.rows[0]?.keep_k1) {
            const upd = await ctx.trx
              .updateTable('ludy_kernel.conversation_identity')
              .set({
                display_name: null,
                party_id: null,
                avatar_data_url: null,
                avatar_synced_at: null,
                avatar_first_attempt_at: null,
                erased_at: sql<Date>`GREATEST(
                  pg_catalog.clock_timestamp(),
                  COALESCE(ludy_kernel.conversation_identity.erased_at, pg_catalog.clock_timestamp()),
                  COALESCE(
                    (SELECT p.erased_at FROM ludy_kernel.conversation_identity p WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${plainRow.id}::uuid),
                    pg_catalog.clock_timestamp()
                  )
                )`,
                updated_at: ctx.now,
              })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', k1Row.id)
              .executeTakeFirst();
            if (Number(upd.numUpdatedRows) !== 1) throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
            await ctx.trx.deleteFrom('ludy_kernel.conversation_identity').where('org_id', '=', ctx.orgId).where('id', '=', plainRow.id).execute();
          } else {
            await ctx.trx.deleteFrom('ludy_kernel.conversation_identity').where('org_id', '=', ctx.orgId).where('id', '=', k1Row.id).execute();
            const upd = await ctx.trx
              .updateTable('ludy_kernel.conversation_identity')
              .set({ display_name: null, party_id: null, avatar_data_url: null, avatar_synced_at: null, avatar_first_attempt_at: null, external_user_id: tombstoneKey, erased_at: sql<Date>`pg_catalog.clock_timestamp()`, updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', plainRow.id)
              .executeTakeFirst();
            if (Number(upd.numUpdatedRows) !== 1) throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
          }
        } else if (k1Row) {
          const upd = await ctx.trx
            .updateTable('ludy_kernel.conversation_identity')
            .set({ display_name: null, party_id: null, avatar_data_url: null, avatar_synced_at: null, avatar_first_attempt_at: null, erased_at: sql<Date>`pg_catalog.clock_timestamp()`, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', k1Row.id)
            .executeTakeFirst();
          if (Number(upd.numUpdatedRows) !== 1) throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
        } else if (plainRow) {
          const upd = await ctx.trx
            .updateTable('ludy_kernel.conversation_identity')
            .set({ display_name: null, party_id: null, avatar_data_url: null, avatar_synced_at: null, avatar_first_attempt_at: null, external_user_id: tombstoneKey, erased_at: sql<Date>`pg_catalog.clock_timestamp()`, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', plainRow.id)
            .executeTakeFirst();
          if (Number(upd.numUpdatedRows) !== 1) throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
        }
      }
    }
    ctx.audit({ threads: erased.threads, messages: erased.messages, kind: conversation.kind });
    return erased;
  },
});

// Finds customer conversation identities matching a typed email or phone number for Settings > Personal data (#3669).
// Owners and admins only (`access: ADMINS`, audited without storing any searched value or customer PII in the audit row).
// Never scans message body text: matches only active (`erased_at IS NULL`) non-orphan identities directly (email provider or
// WhatsApp `wa_id`) or via a linked `party` (`identity.party_id` or `conversation.party_id`). Bounded to 50 identities.
export const conversationPersonalDataFind = defineCommand({
  name: 'kernel.conversation.personal_data_find',
  input: zPersonalDataQuery,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationPersonalDataResult> => {
    requireUser(ctx);
    const probe = personalDataProbe(input.value);
    if (!probe) throw new DomainError('PERSONAL_DATA_QUERY', 422, 'Hãy nhập một địa chỉ email, một số điện thoại, hoặc một mã số thuế hay số căn cước');
    // Preserve leading '+' from input.value when calling ludy_kernel.phone_key so '+84 (0)24 ...' keeps intl=true.
    const phoneProbe = input.value.trim();
    const directCondition =
      probe.kind === 'email'
        ? sql`i.provider = 'email' AND pg_catalog.lower(pg_catalog.btrim(i.external_user_id)) = ${probe.email}`
        : sql`i.provider = 'whatsapp' AND i.external_user_id ~ '^[0-9]{7,15}$' AND ludy_kernel.phone_key(i.external_user_id) = ludy_kernel.phone_key(${phoneProbe})`;
    // Only human-verified party contact fields (email_trust/phone_trust IS NULL) cross-link threads for a personal-data request (#8311),
    // so an unverified AI-filled value cannot redirect a stranger's personal-data request onto another customer's threads.
    const partyCondition =
      probe.kind === 'email'
        ? sql`p.email IS NOT NULL AND p.email_trust IS NULL AND pg_catalog.lower(pg_catalog.btrim(p.email)) = ${probe.email}`
        : sql`p.phone IS NOT NULL AND p.phone_trust IS NULL AND ludy_kernel.phone_key(p.phone) = ludy_kernel.phone_key(${phoneProbe})`;

    const candidates = await sql<{
      id: string;
      provider: string;
      external_user_id: string;
      display_name: string | null;
      is_direct: boolean;
    }>`
      WITH direct_hits AS (
        SELECT i.id
        FROM ludy_kernel.conversation_identity i
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.erased_at IS NULL
          AND ${directCondition}
          AND (
            EXISTS (SELECT 1 FROM ludy_kernel.conversation conv WHERE conv.org_id = i.org_id AND conv.identity_id = i.id)
            OR EXISTS (SELECT 1 FROM ludy_kernel.conversation_message msg WHERE msg.org_id = i.org_id AND msg.author_identity_id = i.id)
          )
      ),
      matching_parties AS (
        SELECT p.id, p.name
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND ${partyCondition}
      ),
      linked_hits AS (
        SELECT i.id
        FROM ludy_kernel.conversation_identity i
        JOIN matching_parties mp ON mp.id = i.party_id
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.erased_at IS NULL
          AND (
            EXISTS (SELECT 1 FROM ludy_kernel.conversation conv WHERE conv.org_id = i.org_id AND conv.identity_id = i.id)
            OR EXISTS (SELECT 1 FROM ludy_kernel.conversation_message msg WHERE msg.org_id = i.org_id AND msg.author_identity_id = i.id)
          )
        UNION
        SELECT c.identity_id AS id
        FROM ludy_kernel.conversation c
        JOIN matching_parties mp ON mp.id = c.party_id
        JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.party_linked_by = 'person'
          AND c.identity_id IS NOT NULL
          AND i.erased_at IS NULL
      ),
      candidate_flags AS (
        SELECT id, true AS is_direct FROM direct_hits
        UNION ALL
        SELECT id, false AS is_direct FROM linked_hits
      ),
      dedup AS (
        SELECT id, bool_or(is_direct) AS is_direct
        FROM candidate_flags
        GROUP BY id
      )
      SELECT i.id, i.provider, i.external_user_id, i.display_name, d.is_direct
      FROM dedup d
      JOIN ludy_kernel.conversation_identity i ON i.org_id = ${ctx.orgId}::uuid AND i.id = d.id
      ORDER BY d.is_direct DESC, i.updated_at DESC, i.id DESC
      LIMIT ${CONVERSATION_PERSONAL_DATA_MATCH_MAX + 1}`.execute(ctx.trx);

    const truncated = candidates.rows.length > CONVERSATION_PERSONAL_DATA_MATCH_MAX;
    const picked = candidates.rows.slice(0, CONVERSATION_PERSONAL_DATA_MATCH_MAX);
    if (picked.length === 0) {
      ctx.audit({ kind: probe.kind, matches: 0, truncated: false });
      return { kind: probe.kind, items: [], totalMessages: 0, truncated: false };
    }

    const ids = picked.map((r) => r.id);
    const stats = await sql<{
      identity_id: string;
      threads: number;
      in_comments: boolean;
      messages: number;
      notes: number;
      channel_name: string | null;
      target_conversation_id: string | null;
      target_message_id: string | null;
      linked_contact_names: string[];
      total_messages: number;
    }>`
      WITH target_ids AS (
        SELECT pg_catalog.unnest(${ids}::uuid[]) AS identity_id
      ),
      owned_convs AS (
        SELECT c.id, c.identity_id, c.channel_connection_id, c.kind, c.last_message_at, c.created_at
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.identity_id = ANY(${ids}::uuid[])
      ),
      owned_thread_counts AS (
        SELECT
          oc.identity_id,
          count(*)::int AS threads,
          bool_or(oc.kind = 'comment_thread') AS in_comments
        FROM owned_convs oc
        GROUP BY oc.identity_id
      ),
      owned_msg_counts AS (
        SELECT oc.identity_id, count(*)::int AS messages
        FROM owned_convs oc
        JOIN ludy_kernel.conversation_message m
          ON m.org_id = ${ctx.orgId}::uuid AND m.conversation_id = oc.id
        GROUP BY oc.identity_id
      ),
      owned_note_counts AS (
        SELECT oc.identity_id, count(*)::int AS notes
        FROM owned_convs oc
        JOIN ludy_kernel.conversation_note n
          ON n.org_id = ${ctx.orgId}::uuid AND n.conversation_id = oc.id
        GROUP BY oc.identity_id
      ),
      newest_owned AS (
        SELECT DISTINCT ON (oc.identity_id)
          oc.identity_id,
          oc.id AS conversation_id,
          ch.display_name AS channel_name
        FROM owned_convs oc
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = ${ctx.orgId}::uuid AND ch.id = oc.channel_connection_id
        ORDER BY oc.identity_id, oc.last_message_at DESC NULLS LAST, oc.created_at DESC, oc.id DESC
      ),
      other_msg_counts AS (
        SELECT
          m.author_identity_id AS identity_id,
          count(*)::int AS messages
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.conversation c
          ON c.org_id = m.org_id AND c.id = m.conversation_id
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.author_identity_id = ANY(${ids}::uuid[])
          AND c.identity_id IS DISTINCT FROM m.author_identity_id
        GROUP BY m.author_identity_id
      ),
      unique_msg_count AS (
        SELECT count(*)::int AS total_messages
        FROM (
          SELECT m.id
          FROM owned_convs oc
          JOIN ludy_kernel.conversation_message m
            ON m.org_id = ${ctx.orgId}::uuid AND m.conversation_id = oc.id
          UNION
          SELECT m.id
          FROM ludy_kernel.conversation_message m
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.author_identity_id = ANY(${ids}::uuid[])
        ) u
      ),
      newest_authored AS (
        SELECT DISTINCT ON (m.author_identity_id)
          m.author_identity_id AS identity_id,
          m.conversation_id,
          m.id AS message_id,
          ch.display_name AS channel_name
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.channel_connection ch
          ON ch.org_id = m.org_id AND ch.id = m.channel_connection_id
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.author_identity_id = ANY(${ids}::uuid[])
        ORDER BY m.author_identity_id, m.sent_at DESC, m.received_at DESC, m.id DESC
      ),
      matching_parties AS (
        SELECT p.id, p.name
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND ${partyCondition}
      ),
      linked_party_names AS (
        SELECT
          x.identity_id,
          (pg_catalog.array_agg(x.party_name ORDER BY x.party_name, x.party_id))[1:${CONVERSATION_PERSONAL_DATA_LINKED_NAMES_MAX}] AS names
        FROM (
          SELECT DISTINCT i.id AS identity_id, mp.id AS party_id, mp.name AS party_name
          FROM ludy_kernel.conversation_identity i
          JOIN matching_parties mp ON mp.id = i.party_id
          WHERE i.org_id = ${ctx.orgId}::uuid AND i.id = ANY(${ids}::uuid[])
          UNION
          SELECT DISTINCT c.identity_id, mp.id AS party_id, mp.name AS party_name
          FROM ludy_kernel.conversation c
          JOIN matching_parties mp ON mp.id = c.party_id
          WHERE c.org_id = ${ctx.orgId}::uuid AND c.party_linked_by = 'person' AND c.identity_id = ANY(${ids}::uuid[])
        ) x
        GROUP BY x.identity_id
      )
      SELECT
        t.identity_id,
        COALESCE(otc.threads, 0)::int AS threads,
        COALESCE(otc.in_comments, false) AS in_comments,
        (COALESCE(omc.messages, 0) + COALESCE(xmc.messages, 0))::int AS messages,
        COALESCE(onc.notes, 0)::int AS notes,
        COALESCE(no.channel_name, na.channel_name) AS channel_name,
        CASE WHEN COALESCE(otc.threads, 0) > 0 THEN no.conversation_id ELSE na.conversation_id END AS target_conversation_id,
        CASE WHEN COALESCE(otc.threads, 0) > 0 THEN NULL ELSE na.message_id END AS target_message_id,
        COALESCE(lpn.names, '{}'::text[]) AS linked_contact_names,
        (SELECT total_messages FROM unique_msg_count)::int AS total_messages
      FROM target_ids t
      LEFT JOIN owned_thread_counts otc ON otc.identity_id = t.identity_id
      LEFT JOIN owned_msg_counts omc ON omc.identity_id = t.identity_id
      LEFT JOIN owned_note_counts onc ON onc.identity_id = t.identity_id
      LEFT JOIN newest_owned no ON no.identity_id = t.identity_id
      LEFT JOIN other_msg_counts xmc ON xmc.identity_id = t.identity_id
      LEFT JOIN newest_authored na ON na.identity_id = t.identity_id
      LEFT JOIN linked_party_names lpn ON lpn.identity_id = t.identity_id`.execute(ctx.trx);

    const byIdentity = new Map(stats.rows.map((r) => [r.identity_id, r]));
    const items: ConversationPersonalDataItem[] = [];
    for (const c of picked) {
      const s = byIdentity.get(c.id);
      if (!s?.target_conversation_id) continue;
      if (s.threads === 0 && !s.target_message_id) continue;
      const tail = c.external_user_id ? c.external_user_id.slice(-4) : '';
      items.push({
        identityId: c.id,
        provider: c.provider,
        channelName: s.channel_name ?? c.provider,
        displayName: c.display_name,
        idTail: tail,
        address: c.provider === EMAIL_PROVIDER ? c.external_user_id : null,
        matchSource: c.is_direct ? 'direct' : 'linked_contact',
        linkedContactNames: (s.linked_contact_names ?? []).slice(0, CONVERSATION_PERSONAL_DATA_LINKED_NAMES_MAX),
        threads: Number(s.threads),
        messages: Number(s.messages),
        notes: Number(s.notes),
        inComments: Boolean(s.in_comments),
        eraseTarget: {
          conversationId: s.target_conversation_id,
          ...(s.threads === 0 && s.target_message_id ? { messageId: s.target_message_id } : {}),
        },
      });
    }
    const totalMessages = Number(stats.rows[0]?.total_messages ?? 0);
    ctx.audit({ kind: probe.kind, matches: items.length, truncated });
    return { kind: probe.kind, items, totalMessages, truncated };
  },
});

// The retention purge of the org in context (the worker, as the system): the resolved threads whose last message is past the org's
// retention, oldest first, at most `limit` a call, and the identities left with no thread. Open/unresolved threads ('new', 'pending')
// are exempt so active cases are never purged by age (#6019). `more` says the batch was full, so the job calls again. It deletes
// nothing of an org that keeps threads (retention NULL), and it never touches a thread of another org.
export const conversationPurgeExpired = defineCommand({
  name: 'kernel.conversation.purge_expired',
  input: zConversationPurgeExpired,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<ConversationPurged> => {
    // An erase tombstone older than 30 days is longer than any redelivery: its identity goes if no thread names it.
    await sql`UPDATE ludy_kernel.conversation_identity SET erased_at = NULL WHERE org_id = ${ctx.orgId}::uuid AND erased_at < ${ctx.now}::timestamptz - interval '30 days'`.execute(ctx.trx);
    const retention = await retentionOf(ctx);
    // TikTok Shop buyer chat threads (#8186) always obey the platform's 90-day buyer-data ceiling regardless of org retention_months (24 months or NULL) or thread status.
    const tiktokCutoffSql = sql`${ctx.now}::timestamptz - pg_catalog.make_interval(days => ${TIKTOK_SHOP_RETENTION_DAYS}::int)`;
    const tiktokEligibleSql = sql`(EXISTS (SELECT 1 FROM ludy_kernel.channel_connection cc WHERE cc.org_id = c.org_id AND cc.id = c.channel_connection_id AND cc.provider = 'tiktok_shop') AND COALESCE(c.last_message_at, c.opened_at) < ${tiktokCutoffSql})`;
    const eligibleSql =
      retention.retentionMonths === null
        ? tiktokEligibleSql
        : sql`((c.status = 'resolved' AND COALESCE(c.last_message_at, c.opened_at) < ${ctx.now}::timestamptz - pg_catalog.make_interval(months => ${retention.retentionMonths}::int)) OR ${tiktokEligibleSql})`;
    // Advance across bounded candidate slices via keyset pagination whenever a front batch is completely locked,
    // locking only YouTube connections in each slice in strictly ascending cc.id order (SKIP LOCKED) before conversation rows.
    const candidateLimit = Math.min(Math.max(input.limit * 4, 50), 1000);
    let cursorTs: string | null = null;
    let cursorId: string | null = null;
    let maxLockedYtId: string | null = null;
    const allLockedYtIds: string[] = [];
    let rows: Array<{ id: string }> = [];
    let exhausted = false;
    for (let scan = 0; scan < 10 && rows.length === 0 && !exhausted; scan++) {
      const candidates: { rows: Array<{ id: string; channel_connection_id: string; sort_ts_iso: string }> } = await sql<{
        id: string;
        channel_connection_id: string;
        sort_ts_iso: string;
      }>`
        SELECT
          c.id,
          c.channel_connection_id,
          pg_catalog.to_char(COALESCE(c.last_message_at, c.opened_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS sort_ts_iso
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND ${eligibleSql}
          ${cursorTs !== null && cursorId !== null
            ? sql`AND (
              COALESCE(c.last_message_at, c.opened_at) > ${cursorTs}::timestamptz
              OR (COALESCE(c.last_message_at, c.opened_at) = ${cursorTs}::timestamptz AND c.id > ${cursorId}::uuid)
            )`
            : sql``}
        ORDER BY COALESCE(c.last_message_at, c.opened_at), c.id
        LIMIT ${candidateLimit}`.execute(ctx.trx);
      if (candidates.rows.length === 0) {
        exhausted = true;
        break;
      }
      const last = candidates.rows[candidates.rows.length - 1]!;
      cursorTs = last.sort_ts_iso;
      cursorId = last.id;
      if (candidates.rows.length < candidateLimit) exhausted = true;
      const candidateConnIds = [...new Set(candidates.rows.map((r) => r.channel_connection_id))];
      const lockedYt: { rows: Array<{ id: string }> } = await sql<{ id: string }>`
        SELECT cc.id
        FROM ludy_kernel.channel_connection cc
        WHERE cc.org_id = ${ctx.orgId}::uuid
          AND cc.provider = 'youtube'
          AND cc.id = ANY (${candidateConnIds}::uuid[])
          ${maxLockedYtId !== null ? sql`AND cc.id > ${maxLockedYtId}::uuid` : sql``}
        ORDER BY cc.id
        FOR NO KEY UPDATE SKIP LOCKED`.execute(ctx.trx);
      for (const r of lockedYt.rows) {
        allLockedYtIds.push(r.id);
        if (maxLockedYtId === null || r.id > maxLockedYtId) maxLockedYtId = r.id;
      }
      const candidateIds = candidates.rows.map((r) => r.id);
      const lockedRes = await sql<{ id: string }>`
        SELECT c.id FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.id = ANY (${candidateIds}::uuid[])
          AND ${eligibleSql}
          AND (
            ${allLockedYtIds.length > 0 ? sql`c.channel_connection_id = ANY (${allLockedYtIds}::uuid[]) OR ` : sql``}NOT EXISTS (
              SELECT 1 FROM ludy_kernel.channel_connection cc
              WHERE cc.org_id = c.org_id
                AND cc.id = c.channel_connection_id
                AND cc.provider = 'youtube'
            )
          )
        ORDER BY COALESCE(c.last_message_at, c.opened_at), c.id
        LIMIT ${input.limit}
        FOR UPDATE SKIP LOCKED`.execute(ctx.trx);
      rows = lockedRes.rows;
    }
    const rowIds = rows.map((r) => r.id);
    // Lock all child messages of already-locked expired threads BEFORE expiredTtMsgs (which locks/deletes
    // TikTok Shop messages via SKIP LOCKED) so conversation_message row locks never invert with ingestEvents.
    if (rowIds.length > 0) {
      await sql`
        SELECT m.id FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ANY (${rowIds}::uuid[])
        ORDER BY m.id
        FOR UPDATE OF m`.execute(ctx.trx);
    }
    // Active TikTok Shop threads (#8186) can still carry older individual messages past the 90-day buyer-data ceiling;
    // purge those expired messages in bounded batches before acquiring sorted crm.dy_bundle_conv locks and deleting threads.
    const expiredTtMsgs = await sql<{ id: string; conversation_id: string }>`
      SELECT m.id, m.conversation_id
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.channel_connection cc ON cc.org_id = m.org_id AND cc.id = m.channel_connection_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND cc.provider = 'tiktok_shop'
        AND m.sent_at < ${tiktokCutoffSql}
        AND (${rowIds.length === 0}::boolean OR NOT (m.conversation_id = ANY (${rowIds}::uuid[])))
      ORDER BY m.sent_at, m.id
      LIMIT ${input.limit}
      FOR UPDATE OF m SKIP LOCKED`.execute(ctx.trx);
    let purgedTtMessages = 0;
    let emptiedTtThreads = 0;
    let goneRows: Array<{ id: string; conversation_id: string }> = [];
    let affectedConvIds: string[] = [];
    let emptyTtIds: string[] = [];
    if (expiredTtMsgs.rows.length > 0) {
      const msgIds = expiredTtMsgs.rows.map((r) => r.id);
      affectedConvIds = [...new Set(expiredTtMsgs.rows.map((r) => r.conversation_id))];
      const delRes = await sql<{ id: string; conversation_id: string }>`
        WITH gone AS (
          DELETE FROM ludy_kernel.conversation_message m
          WHERE m.org_id = ${ctx.orgId}::uuid AND m.id = ANY (${msgIds}::uuid[])
          RETURNING m.id, m.conversation_id
        )
        SELECT id, conversation_id FROM gone`.execute(ctx.trx);
      goneRows = delRes.rows;
      purgedTtMessages = goneRows.length;
      if (purgedTtMessages > 0) {
        const emptyLockRes = await sql<{ id: string }>`
          SELECT c.id
          FROM ludy_kernel.conversation c
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.id = ANY (${affectedConvIds}::uuid[])
            AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = c.org_id AND m.conversation_id = c.id)
          ORDER BY c.id
          FOR UPDATE SKIP LOCKED`.execute(ctx.trx);
        emptyTtIds = emptyLockRes.rows.map((r) => r.id);
      }
    }
    const deleteConvTargets = [...rowIds, ...emptyTtIds];
    const allConvLockTargets = [...deleteConvTargets, ...affectedConvIds];
    const prelockedPartyConvSet = new Set(deleteConvTargets);
    if (deleteConvTargets.length > 0) {
      await lockSourceConversationParties(ctx, deleteConvTargets);
    }
    if (allConvLockTargets.length > 0) {
      await acquireDyBundleConvLocks(ctx, allConvLockTargets);
    }
    const prelockedYtSet = new Set(allLockedYtIds);
    const erased =
      rowIds.length > 0
        ? await deleteThreads(ctx, sql`c.id = ANY (${rowIds}::uuid[])`, prelockedYtSet, prelockedPartyConvSet)
        : { threads: 0, messages: 0 };
    if (emptyTtIds.length > 0) {
      const emptyRemoved = await deleteThreads(
        ctx,
        sql`c.id = ANY (${emptyTtIds}::uuid[]) AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = c.org_id AND m.conversation_id = c.id)`,
        prelockedYtSet,
        prelockedPartyConvSet,
      );
      emptiedTtThreads = emptyRemoved.threads;
    }
    if (purgedTtMessages > 0) {
      await scrubRemovedInboundBundles(ctx, {
        messageIds: goneRows.map((r) => r.id),
        conversationIds: affectedConvIds,
      });
      await eraseGoneProposals(ctx);
    }
    const totalThreads = erased.threads + emptiedTtThreads;
    const totalMessages = erased.messages + purgedTtMessages;
    const identities = await deleteOrphanIdentities(ctx);
    // Expire pending FAQ and comment-automation suggestions older than 30 days so customer sample text is bounded under retention (#12306, #12845).
    await sql`
      DELETE FROM ludy_kernel.conversation_faq_suggestion
      WHERE org_id = ${ctx.orgId}::uuid
        AND status = 'pending'
        AND created_at < ${ctx.now}::timestamptz - interval '30 days'`.execute(ctx.trx);
    await sql`
      DELETE FROM ludy_kernel.conversation_comment_suggestion
      WHERE org_id = ${ctx.orgId}::uuid
        AND status = 'pending'
        AND created_at < ${ctx.now}::timestamptz - interval '30 days'`.execute(ctx.trx);
    if (totalThreads > 0 || totalMessages > 0 || identities > 0) {
      ctx.audit({ threads: totalThreads, messages: totalMessages, identities, retention_months: retention.retentionMonths });
    }
    return {
      threads: totalThreads,
      messages: totalMessages,
      identities,
      more: rows.length >= input.limit || !exhausted || expiredTtMsgs.rows.length >= input.limit,
    };
  },
});

// `eraseConnectionConversations` is imported from `./conversation-erase.ts`.

// Erases every conversation of one connection of the org in context and the identities left with no thread (the worker, as the
// system, on Meta's data deletion callback: the person who granted the connection asked for their data to go). Idempotent.
export const conversationEraseConnection = defineCommand({
  name: 'kernel.conversation.erase_connection',
  input: zConversationEraseConnection,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<ConversationPurged> => {
    const erased = await eraseConnectionConversations(ctx, input.connectionId);
    ctx.audit({ connection_id: input.connectionId, threads: erased.threads, messages: erased.messages, identities: erased.identities });
    return { ...erased, more: false };
  },
});

// What the "delete the conversations too" confirmation names (#3299): how many threads and messages of one connection the erasure would remove.
// Counts only; owners and admins, who are the only ones who may erase.
export const conversationChannelCounts = defineQuery({
  name: 'kernel.conversation.channel_counts',
  input: z.strictObject({ connectionId: zId }),
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationChannelCounts> => {
    const { rows } = await sql<{ threads: string; messages: string }>`
      SELECT (SELECT count(*) FROM ludy_kernel.conversation c WHERE c.org_id = ${ctx.orgId}::uuid AND c.channel_connection_id = ${input.connectionId}::uuid)::text AS threads,
             (SELECT count(*) FROM ludy_kernel.conversation_message m WHERE m.org_id = ${ctx.orgId}::uuid AND m.channel_connection_id = ${input.connectionId}::uuid)::text AS messages`.execute(ctx.trx);
    return { threads: Number(rows[0]?.threads ?? 0), messages: Number(rows[0]?.messages ?? 0) };
  },
});

// A person's choice, when a channel is disconnected, to delete its conversations too (#3299). Owners and admins only, never the system and never
// an agent, behind a fresh second factor (R3: it cannot be undone), asked before anything changes. It runs the same erase path as Meta's
// deletion callback. One transaction does both steps: a channel still connected is disconnected first (the same command the Channels screen's
// plain disconnect runs, in this transaction, so a channel that cannot be disconnected, such as a Telegram bot that still receives chats, changes
// nothing), then its conversations are erased; so the person never ends with a disconnected channel and a failed erase, and a retry is the same
// call. A disconnected connection takes in no new message (the intake reads it under a key-share lock, so a notice in flight when the disconnect
// takes the row finishes first, to be erased here, and one after it is ignored). Run again it finds nothing and returns zeros. Counts only in the
// audit row.
export const conversationEraseChannel = defineCommand({
  name: 'kernel.conversation.erase_channel',
  input: zConversationEraseChannel,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<ConversationChannelErased> => {
    requireUser(ctx);
    // Plain read first (no FOR UPDATE) so handover and per-org advisory locks are acquired before any row lock (#3152).
    const target = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider', 'external_account_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!target) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    // Only a conversation channel: an ads, bank feed, e-invoice, marketplace or email connection has no conversations to erase here, and this R3 command
    // must not disconnect one. Refused before anything changes.
    if (!conversationRules(target.provider)) throw new DomainError('CHANNEL_NOT_CONVERSATIONAL', 422, 'Kết nối này không phải kênh trò chuyện với khách');
    // Skip the cross-org handover lock when the row is already revoked so deleting old history never stalls a new holder.
    if (target.status !== 'revoked') {
      await acquireChannelLocksForStoredRow(ctx.trx, ctx.orgId, target.provider, target.external_account_id);
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['status', 'provider'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .forUpdate()
      .executeTakeFirst();
    if (!connection) throw new DomainError('CHANNEL_NOT_FOUND', 404, 'Không tìm thấy kênh đã kết nối này');
    if (connection.status !== 'revoked') await ctx.run('kernel.channel.disconnect', { connectionId: input.connectionId });
    const erased = await eraseConnectionConversations(ctx, input.connectionId);
    ctx.audit({ connection_id: input.connectionId, threads: erased.threads, messages: erased.messages, identities: erased.identities });
    return erased;
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// What the worker reads beyond the webhook (CV5b, #2329). The platform calls are the worker's; these commands only say what to ask,
// and record what came back. Nothing of a name or a message is in an audit row, only ids and flags.
// ---------------------------------------------------------------------------------------------------------------------

// How far back one history read goes, and so how far back a message may be brought in: shorter than the erase tombstone (30 days), so a
// message of an erased customer cannot come back through it.
const HISTORY_WINDOW_DAYS = 7;

// Hands the worker a read from a platform: its account's recent history, or a customer's name. The relay calls it for what
// ludy_kernel.conversation_sync_due lists, and it marks the work as handed out (for 30 minutes, 10 for a name), so the same work is not
// handed out every pass; its event is what the worker's queue takes (as a reply's is), so the platform call is made by a job with only
// ids in it. R2 and external, like a reply: the call it leads to reaches a platform.
export const conversationSyncRequest = defineCommand({
  name: 'kernel.conversation.sync_request',
  input: zConversationSyncRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    requireSystem(ctx);
    const connection = await connectionOf(ctx, input.connectionId);
    if (!connection || connection.status !== 'active') return { queued: false };
    if (input.action === 'history') {
      await ctx.trx.updateTable('ludy_kernel.channel_connection').set({ history_requested_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
      await ctx.emit(SYNC_QUEUED, { action: 'history', connectionId: input.connectionId });
    } else {
      const res = await ctx.trx
        .updateTable('ludy_kernel.conversation_identity')
        .set({ profile_requested_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.identityId)
        .where('erased_at', 'is', null)
        .where(sql<boolean>`external_user_id !~ ${TOMBSTONE_KEY_SQL_RE}`)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 0) return { queued: false };
      await ctx.emit(SYNC_QUEUED, { action: 'profile', connectionId: input.connectionId, identityId: input.identityId });
    }
    ctx.audit({ action: input.action, connection_id: input.connectionId });
    return { queued: true };
  },
});

export interface HistoryDeferredThread {
  id: string;
  videoId: string;
  since: string;
  pageToken?: string;
}

export interface HistoryUncertainPages {
  heldPageToken?: string;
  targets?: Record<string, string>;
  preferTargets?: boolean;
  deferredThreads?: HistoryDeferredThread[];
}

const UNCERTAIN_TARGET_KEY_RE = /^(thread:[A-Za-z0-9_.-]{10,160}|video:[A-Za-z0-9_-]{11})$/;
const DEFERRED_THREAD_ID_RE = /^[A-Za-z0-9_.-]{10,160}$/;
const DEFERRED_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
function parseUncertainPages(raw: unknown): HistoryUncertainPages {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as { heldPageToken?: unknown; targets?: unknown; preferTargets?: unknown; deferredThreads?: unknown };
  const heldPageToken = typeof obj.heldPageToken === 'string' && obj.heldPageToken.length >= 1 && obj.heldPageToken.length <= 200 ? obj.heldPageToken : undefined;
  const preferTargets = obj.preferTargets === true;
  const targets: Record<string, string> = {};
  if (obj.targets && typeof obj.targets === 'object' && !Array.isArray(obj.targets)) {
    for (const [k, v] of Object.entries(obj.targets as Record<string, unknown>).slice(0, 50)) {
      if (UNCERTAIN_TARGET_KEY_RE.test(k) && typeof v === 'string' && v.length >= 1 && v.length <= 200) {
        targets[k] = v;
      }
    }
  }
  const deferredThreads: HistoryDeferredThread[] = [];
  if (Array.isArray(obj.deferredThreads)) {
    for (const item of obj.deferredThreads.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const d = item as { id?: unknown; videoId?: unknown; since?: unknown; pageToken?: unknown };
      if (
        typeof d.id === 'string' &&
        DEFERRED_THREAD_ID_RE.test(d.id) &&
        typeof d.videoId === 'string' &&
        DEFERRED_VIDEO_ID_RE.test(d.videoId) &&
        typeof d.since === 'string' &&
        Number.isFinite(Date.parse(d.since))
      ) {
        const pageToken = typeof d.pageToken === 'string' && d.pageToken.length >= 1 && d.pageToken.length <= 200 ? d.pageToken : undefined;
        deferredThreads.push({ id: d.id, videoId: d.videoId, since: d.since, ...(pageToken ? { pageToken } : {}) });
      }
    }
  }
  return {
    ...(heldPageToken ? { heldPageToken } : {}),
    ...(Object.keys(targets).length > 0 ? { targets } : {}),
    ...(preferTargets ? { preferTargets: true } : {}),
    ...(deferredThreads.length > 0 ? { deferredThreads } : {}),
  };
}

function hashUncertainPages(pages: HistoryUncertainPages): string {
  const sortedTargets = pages.targets
    ? Object.fromEntries(Object.entries(pages.targets).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : undefined;
  const canonical = {
    ...(pages.heldPageToken ? { heldPageToken: pages.heldPageToken } : {}),
    ...(sortedTargets && Object.keys(sortedTargets).length > 0 ? { targets: sortedTargets } : {}),
    ...(pages.preferTargets ? { preferTargets: true } : {}),
    ...(pages.deferredThreads && pages.deferredThreads.length > 0 ? { deferredThreads: pages.deferredThreads } : {}),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url').slice(0, 22);
}

function mergeUncertainPages(stored: HistoryUncertainPages, incoming: HistoryUncertainPages): HistoryUncertainPages {
  const heldPageToken = stored.heldPageToken ?? incoming.heldPageToken;
  const targets: Record<string, string> = { ...stored.targets };
  for (const [k, v] of Object.entries(incoming.targets ?? {})) {
    if (Object.keys(targets).length >= 50) break;
    if (!(k in targets)) targets[k] = v;
  }
  const byThreadId = new Map<string, HistoryDeferredThread>();
  for (const d of stored.deferredThreads ?? []) byThreadId.set(d.id, d);
  for (const d of incoming.deferredThreads ?? []) {
    if (byThreadId.size >= 20) break;
    if (!byThreadId.has(d.id)) byThreadId.set(d.id, d);
  }
  const deferredThreads = [...byThreadId.values()];
  return {
    ...(heldPageToken ? { heldPageToken } : {}),
    ...(Object.keys(targets).length > 0 ? { targets } : {}),
    ...(stored.preferTargets ? { preferTargets: true } : {}),
    ...(deferredThreads.length > 0 ? { deferredThreads } : {}),
  };
}

// Removes target tokens whose messages are no longer hide_uncertain = true (manual hide/unhide or erasure) so stale targets never occupy the 50-slot cap.
// Clamps any deferredThreads `since` to `floorMs` when provided so replays cannot reach past the 7-day history floor (#2331).
async function pruneUncertainPages(
  ctx: CommandContext,
  connectionId: string,
  pages: HistoryUncertainPages,
  floorMs?: number,
): Promise<{ pages: HistoryUncertainPages; changed: boolean }> {
  let changed = false;
  if (pages.targets && Object.keys(pages.targets).length > 0) {
    const threadIds = Object.keys(pages.targets).filter((k) => k.startsWith('thread:')).map((k) => k.slice('thread:'.length));
    const videoIds = Object.keys(pages.targets).filter((k) => k.startsWith('video:')).map((k) => k.slice('video:'.length));
    const { rows } = await sql<{ reply_thread_id: string | null; top_video_id: string | null }>`
      SELECT DISTINCT
        CASE WHEN m.external_message_id <> c.external_thread_id THEN c.external_thread_id ELSE NULL END AS reply_thread_id,
        CASE WHEN m.external_message_id = c.external_thread_id THEN c.external_post_id ELSE NULL END AS top_video_id
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.channel_connection_id = ${connectionId}::uuid
        AND m.hide_uncertain = true
        AND NOT m.hide_uncheckable
        AND (m.hide_recheck_after IS NULL OR m.hide_recheck_after <= ${ctx.now}::timestamptz)
        AND m.kind = 'comment_thread'
        AND m.direction = 'in'
        AND m.external_message_id IS NOT NULL
        AND (
          (${threadIds.length > 0}::boolean AND m.external_message_id <> c.external_thread_id AND c.external_thread_id = ANY (${threadIds}::text[]))
          OR (${videoIds.length > 0}::boolean AND m.external_message_id = c.external_thread_id AND c.external_post_id = ANY (${videoIds}::text[]))
        )`.execute(ctx.trx);
    const activeThreads = new Set(rows.map((r) => r.reply_thread_id).filter((v): v is string => v !== null));
    const activeVideos = new Set(rows.map((r) => r.top_video_id).filter((v): v is string => v !== null));
    for (const k of Object.keys(pages.targets)) {
      const keep = k.startsWith('thread:') ? activeThreads.has(k.slice('thread:'.length)) : activeVideos.has(k.slice('video:'.length));
      if (!keep) {
        delete pages.targets[k];
        changed = true;
      }
    }
    if (Object.keys(pages.targets).length === 0) delete pages.targets;
  }
  if (pages.deferredThreads && pages.deferredThreads.length > 0) {
    const deferredIds = pages.deferredThreads.map((d) => d.id);
    const live = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('external_thread_id')
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', '=', connectionId)
      .where('external_thread_id', 'in', deferredIds)
      .execute();
    const liveSet = new Set(live.map((r) => r.external_thread_id));
    const kept = pages.deferredThreads
      .filter((d) => liveSet.has(d.id))
      .map((d) => {
        if (floorMs !== undefined && Date.parse(d.since) < floorMs) {
          changed = true;
          return { ...d, since: new Date(floorMs).toISOString() };
        }
        return d;
      });
    if (kept.length !== pages.deferredThreads.length) {
      changed = true;
    }
    if (kept.length > 0) pages.deferredThreads = kept;
    else delete pages.deferredThreads;
  }
  return { pages, changed };
}

export interface HistoryWork {
  action: 'call' | 'none';
  provider?: string;
  since?: string;
  observedAt?: string;
  scopes?: string[];
  uncertainComments?: Array<{ messageId: string; threadId: string; postId: string | null }>;
  uncertainPages?: HistoryUncertainPages;
  uncertainPagesVersion?: string;
}

export function conversationHistoryBeginCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.history_begin',
    input: zConversationHistoryBegin,
    risk: 'R1',
    sideEffect: 'internal',
    access: 'system',
    target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
    handler: async (ctx, input): Promise<HistoryWork> => {
      requireSystem(ctx);
      const row = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['provider', 'status', 'scopes', 'history_synced_at', 'connected_at', 'hide_uncertain_cursor', 'hide_uncertain_pages'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .executeTakeFirst();
      if (!row || row.status !== 'active') return { action: 'none' };
      // A Facebook Page or Instagram connection with neither comment-reading scope nor messaging+metadata subscription scope
      // has nothing for history/subscription reconciliation: mark its sync timestamp so the sweep does not ask again for an
      // hour, and make no platform call. Messaging-only Pages (pages_messaging + pages_manage_metadata) still run so the adapter
      // can repair failed subscribed_apps calls without reading comment history.
      const fbCanSync =
        row.scopes.includes('pages_read_user_content') ||
        (row.scopes.includes('pages_manage_metadata') && row.scopes.includes('pages_messaging'));
      const igCanSync =
        row.scopes.includes('instagram_manage_comments') ||
        (row.scopes.includes('pages_manage_metadata') && row.scopes.includes('instagram_manage_messages'));
      if (
        (row.provider === 'facebook_page' && !fbCanSync) ||
        (row.provider === 'instagram' && !igCanSync) ||
        // A Threads profile connected without the "also read and answer replies" opt-in (#3133) has no reply-reading permission.
        (row.provider === 'threads' && !row.scopes.includes('threads_read_replies')) ||
        // A Google Business Profile location without business.manage (#6827) cannot read reviews.
        (row.provider === 'google_business' && !row.scopes.includes(GOOGLE_BUSINESS_REVIEW_SCOPE)) ||
        // A TikTok Shop buyer chat connection without seller.cs.read (#8186) cannot poll buyer conversations.
        (row.provider === 'tiktok_shop' && !row.scopes.includes(TIKTOK_SHOP_CS_READ_SCOPE))
      ) {
        await ctx.trx
          .updateTable('ludy_kernel.channel_connection')
          .set({ history_synced_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.connectionId)
          .execute();
        return { action: 'none' };
      }
      // A YouTube channel is read only after its owner's opt-in, within both the connection's daily polling budget (#3134)
      // and the org's daily fair-share Google quota cap (#3149): a poll that might not fit does not start, and neither does
      // one while Google's own quota is spent. No platform call is made; the next look is when the budget resets or the block ends.
      if (row.provider === 'youtube') {
        await lockYoutubeOrgQuota(ctx);
        const quota = await youtubeQuotaRow(ctx, input.connectionId);
        const held = async (until: Date): Promise<HistoryWork> => {
          await ctx.trx.updateTable('ludy_kernel.channel_connection').set({ history_next_at: until }).where('org_id', '=', ctx.orgId).where('id', '=', input.connectionId).execute();
          return { action: 'none' };
        };
        if (!quota?.comments_enabled || !quota.scopes.includes(YOUTUBE_COMMENT_SCOPE)) return held(new Date(ctx.now.getTime() + HOUR_MS));
        const allowed = youtubePollAllowed({ resetAt: quota.quota_reset_at, pollUnits: quota.quota_poll_units, replyUnits: quota.quota_reply_units, blockedUntil: quota.quota_blocked_until }, ctx.now, YOUTUBE_POLL_MAX_UNITS);
        if (!allowed.allowed) return held(allowed.until);
        const { org: orgQuota, inFlightUnits: inFlight } = await youtubeOrgQuotaWithInFlight(ctx, ctx.now);
        const orgAllowed = youtubeOrgBudgetAllowed(orgQuota, ctx.now, YOUTUBE_POLL_MAX_UNITS, orgBudget, inFlight);
        if (!orgAllowed.allowed) {
          // If only queued/in-flight sends pushed the org over its cap (committed usage alone still fits),
          // back off for a short retry interval rather than holding until Pacific midnight in case a queued send fails.
          if (orgAllowed.reason === 'org_budget' && inFlight > 0 && orgQuota.totalUnits + YOUTUBE_POLL_MAX_UNITS <= orgBudget) {
            const retryAt = new Date(ctx.now.getTime() + YOUTUBE_POLL_RETRY_MINUTES * 60_000);
            return held(retryAt.getTime() < orgAllowed.until.getTime() ? retryAt : orgAllowed.until);
          }
          return held(orgAllowed.until);
        }
      }
      // Google Business Profile reviews (#6827) and TikTok Shop buyer chat (#8186): respect any active rate-limit backoff per connection before polling.
      if (row.provider === 'google_business' || row.provider === 'tiktok_shop') {
        const gbp = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select(['quota_blocked_until'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.connectionId)
          .executeTakeFirst();
        if (gbp?.quota_blocked_until && gbp.quota_blocked_until.getTime() > ctx.now.getTime()) {
          await ctx.trx
            .updateTable('ludy_kernel.channel_connection')
            .set({ history_next_at: gbp.quota_blocked_until })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.connectionId)
            .execute();
          return { action: 'none' };
        }
      }
      // Back to the last read, or to the connection's start, and never further than the window.
      const floor = new Date(ctx.now.getTime() - HISTORY_WINDOW_DAYS * 24 * HOUR_MS);
      const from = row.history_synced_at ?? row.connected_at;
      // A YouTube, Google Business, or TikTok Shop poll reads back a margin before the last one ended (#3134, #6827, #8186): a message published while the poll ran,
      // or listed late, is dated before the next `since`, and would otherwise be dropped for good. Ingest is idempotent on message id.
      const overlapMs = row.provider === 'youtube' ? YOUTUBE_POLL_OVERLAP_MS : row.provider === 'google_business' || row.provider === 'tiktok_shop' ? GOOGLE_BUSINESS_POLL_OVERLAP_MS : 0;
      const start = overlapMs > 0 && from ? new Date(from.getTime() - overlapMs) : from;
      const observedAt = (await dbClockNowTs(ctx.trx)).iso;
      let uncertainComments: Array<{ messageId: string; threadId: string; postId: string | null }> = [];
      let uncertainPages: HistoryUncertainPages = {};
      if (row.provider === 'youtube') {
        const UNC_LIMIT = 25;
        // Re-read pagination cursor & pages under FOR NO KEY UPDATE so concurrent erase_contact/purge cannot commit between read and prune update.
        const lockedUncertain = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select(['hide_uncertain_cursor', 'hide_uncertain_pages'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.connectionId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        const cursorAnchor = lockedUncertain?.hide_uncertain_cursor ?? row.hide_uncertain_cursor;
        uncertainPages = parseUncertainPages(lockedUncertain?.hide_uncertain_pages ?? row.hide_uncertain_pages);
        const selectUncertain = (afterId: string | null, uptoId: string | null, limit: number) => {
          let q = ctx.trx
            .selectFrom('ludy_kernel.conversation_message as m')
            .innerJoin('ludy_kernel.conversation as c', (join) =>
              join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
            )
            .select(['m.external_message_id as messageId', 'c.external_thread_id as threadId', 'c.external_post_id as postId'])
            .where('m.org_id', '=', ctx.orgId)
            .where('m.channel_connection_id', '=', input.connectionId)
            .where('m.kind', '=', 'comment_thread')
            .where('m.direction', '=', 'in')
            .where('m.hide_uncertain', '=', true)
            .where('m.hide_uncheckable', '=', false)
            .where((eb) => eb.or([eb('m.hide_recheck_after', 'is', null), eb('m.hide_recheck_after', '<=', ctx.now)]))
            .where('m.external_message_id', 'is not', null);
          if (afterId !== null) q = q.where('m.id', '>', afterId);
          if (uptoId !== null) q = q.where('m.id', '<=', uptoId);
          return q.orderBy('m.org_id', 'asc').orderBy('m.channel_connection_id', 'asc').orderBy('m.id', 'asc').limit(limit).execute();
        };
        const firstBatch = await selectUncertain(cursorAnchor, null, UNC_LIMIT);
        const wrapped =
          firstBatch.length < UNC_LIMIT && cursorAnchor !== null
            ? await selectUncertain(null, cursorAnchor, UNC_LIMIT - firstBatch.length)
            : [];
        const batch = [...firstBatch, ...wrapped];
        if (batch.length === 0 && (cursorAnchor !== null || uncertainPages.heldPageToken !== undefined || Object.keys(uncertainPages.targets ?? {}).length > 0 || uncertainPages.preferTargets === true)) {
          const keptDeferred =
            uncertainPages.deferredThreads && uncertainPages.deferredThreads.length > 0
              ? (await pruneUncertainPages(ctx, input.connectionId, { deferredThreads: uncertainPages.deferredThreads }, floor.getTime())).pages
              : {};
          await ctx.trx
            .updateTable('ludy_kernel.channel_connection')
            .set({ hide_uncertain_cursor: null, hide_uncertain_pages: JSON.stringify(keptDeferred) })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.connectionId)
            .execute();
          uncertainPages = keptDeferred;
        } else if (batch.length > 0 || (uncertainPages.deferredThreads?.length ?? 0) > 0) {
          const pruned = await pruneUncertainPages(ctx, input.connectionId, uncertainPages, floor.getTime());
          uncertainPages = pruned.pages;
          if (pruned.changed) {
            await ctx.trx
              .updateTable('ludy_kernel.channel_connection')
              .set({ hide_uncertain_pages: JSON.stringify(uncertainPages) })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', input.connectionId)
              .execute();
          }
        }
        uncertainComments = batch
          .filter((u): u is { messageId: string; threadId: string; postId: string | null } => u.messageId !== null);
      }
      const hasPages =
        uncertainPages.heldPageToken !== undefined ||
        Object.keys(uncertainPages.targets ?? {}).length > 0 ||
        uncertainPages.preferTargets === true ||
        (uncertainPages.deferredThreads?.length ?? 0) > 0;
      return {
        action: 'call',
        provider: row.provider,
        since: (start && start.getTime() > floor.getTime() ? start : floor).toISOString(),
        observedAt,
        scopes: [...row.scopes],
        ...(uncertainComments.length > 0 ? { uncertainComments } : {}),
        ...(hasPages ? { uncertainPages } : {}),
        ...(row.provider === 'youtube' ? { uncertainPagesVersion: hashUncertainPages(uncertainPages) } : {}),
      };
    },
  });
}
export const conversationHistoryBegin = conversationHistoryBeginCommand();

// The counters and the next poll after a YouTube pass: its units are added to the day's (a period that ended starts a new one), a pass that found
// nothing new waits longer (15, 30, 60, then 120 minutes), a failed one waits 30 minutes (120 when only a person can fix it), and Google's own quota
// spent holds polling until its reset. The next poll also waits for the budget's reset when the rest of the connection's or org's day cannot hold one more.
async function youtubeRecord(
  ctx: CommandContext,
  connectionId: string,
  quota: NonNullable<z.infer<typeof zConversationHistoryRecord>['quota']>,
  orgBudget: number,
): Promise<{ counted: boolean }> {
  const row = await youtubeQuotaRow(ctx, connectionId, true);
  if (row?.provider !== 'youtube') return { counted: false };
  const state = { resetAt: row.quota_reset_at, pollUnits: row.quota_poll_units, replyUnits: row.quota_reply_units, blockedUntil: row.quota_blocked_until };
  const q = youtubeQuotaNow(state, ctx.now);
  const pollUnits = q.pollUnits + quota.units;
  const blockedUntil = quota.blockedUntil ? new Date(quota.blockedUntil) : q.blockedUntil;
  const idle = quota.outcome === 'ok' ? (quota.newMessages > 0 ? 0 : Math.min(row.history_idle_polls + 1, YOUTUBE_POLL_DELAYS_MINUTES.length - 1)) : row.history_idle_polls;
  const waitMinutes = quota.outcome === 'ok' ? youtubePollDelayMinutes(idle) : quota.outcome === 'retry' ? YOUTUBE_POLL_RETRY_MINUTES : 120;
  let next = new Date(ctx.now.getTime() + waitMinutes * 60_000);
  if (blockedUntil && blockedUntil.getTime() > next.getTime()) next = blockedUntil;
  const updatedState = { resetAt: q.resetAt, pollUnits, replyUnits: q.replyUnits, blockedUntil };
  const after = youtubePollAllowed(updatedState, next, YOUTUBE_POLL_MAX_UNITS);
  if (!after.allowed && after.until.getTime() > next.getTime()) next = after.until;
  const orgRows = await youtubeOrgQuotaRows(ctx);
  const orgStates = orgRows.map((r) =>
    r.id === connectionId
      ? updatedState
      : { resetAt: r.quota_reset_at, pollUnits: r.quota_poll_units, replyUnits: r.quota_reply_units, blockedUntil: r.quota_blocked_until },
  );
  const afterOrg = youtubeOrgBudgetAllowed(youtubeOrgQuotaNow(orgStates, next), next, YOUTUBE_POLL_MAX_UNITS, orgBudget);
  if (!afterOrg.allowed && afterOrg.until.getTime() > next.getTime()) next = afterOrg.until;
  await ctx.trx
    .updateTable('ludy_kernel.channel_connection')
    .set({ quota_reset_at: q.resetAt, quota_poll_units: pollUnits, quota_reply_units: q.replyUnits, quota_blocked_until: blockedUntil, history_idle_polls: idle, history_next_at: next })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .execute();
  return { counted: true };
}

// Adaptive per-location polling schedule and rate-limit backoff for Google Business Profile reviews (#6827):
// 15, 30, 60, then 120 minutes while idle; back to 15 on the first new review; 30 minutes on retryable failure, 120 on final failure,
// and respects Google's 429 backoff (`blockedUntil`).
async function googleBusinessRecord(
  ctx: CommandContext,
  connectionId: string,
  quota: NonNullable<z.infer<typeof zConversationHistoryRecord>['quota']>,
): Promise<{ counted: boolean }> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['provider', 'quota_blocked_until', 'history_idle_polls'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .forUpdate()
    .executeTakeFirst();
  if (row?.provider !== 'google_business' && row?.provider !== 'tiktok_shop') return { counted: false };
  const blockedUntil = quota.blockedUntil ? new Date(quota.blockedUntil) : row.quota_blocked_until && row.quota_blocked_until.getTime() > ctx.now.getTime() ? row.quota_blocked_until : null;
  const idle = quota.outcome === 'ok' ? (quota.newMessages > 0 ? 0 : Math.min(row.history_idle_polls + 1, GOOGLE_BUSINESS_POLL_DELAYS_MINUTES.length - 1)) : row.history_idle_polls;
  const waitMinutes = quota.outcome === 'ok' ? googleBusinessPollDelayMinutes(idle) : quota.outcome === 'retry' ? GOOGLE_BUSINESS_POLL_RETRY_MINUTES : 120;
  let next = new Date(ctx.now.getTime() + waitMinutes * 60_000);
  if (blockedUntil && blockedUntil.getTime() > next.getTime()) next = blockedUntil;
  await ctx.trx
    .updateTable('ludy_kernel.channel_connection')
    .set({ quota_blocked_until: blockedUntil, history_idle_polls: idle, history_next_at: next })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .execute();
  return { counted: true };
}

export function conversationHistoryRecordCommand(options: ConversationQuotaOptions = {}) {
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineCommand({
    name: 'kernel.conversation.history_record',
    input: zConversationHistoryRecord,
    risk: 'R1',
    sideEffect: 'internal',
    access: 'system',
    target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
    handler: async (ctx, input): Promise<{ complete: boolean }> => {
      requireSystem(ctx);
      // A YouTube pass (#3134) also counts its units against the day's budget and sets when the next poll is due; a failed pass leaves the gap and the
      // last-read time alone.
      const uncertainPatch: { hide_uncertain_cursor?: string; hide_uncertain_pages?: string } = {};
      let versionMatches = true;
      let storedPages: HistoryUncertainPages = {};
      if (input.uncertain !== undefined) {
        // Lock connection FOR UPDATE upfront so youtubeRecord never upgrades from FOR NO KEY UPDATE after updating conversation_message.
        const connRow = await ctx.trx
          .selectFrom('ludy_kernel.channel_connection')
          .select(['id', 'hide_uncertain_pages'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.connectionId)
          .forUpdate()
          .executeTakeFirst();
        storedPages = parseUncertainPages(connRow?.hide_uncertain_pages);
        versionMatches =
          input.uncertain.expectedPagesVersion === undefined ||
          hashUncertainPages(storedPages) === input.uncertain.expectedPagesVersion;
      }
      if (input.uncertain?.uncheckableTargets && input.uncertain.uncheckableTargets.length > 0) {
        const checkedIso = input.uncertain.checkedAt ?? null;
        const permanentIds = [...new Set(input.uncertain.uncheckableTargets.filter((item) => item.permanent).flatMap((item) => item.messageIds))];
        const recheckIds = [...new Set(input.uncertain.uncheckableTargets.filter((item) => !item.permanent).flatMap((item) => item.messageIds))];
        for (const [isPermanent, ids] of [
          [true, permanentIds],
          [false, recheckIds],
        ] as const) {
          if (ids.length === 0) continue;
          await sql`
            UPDATE ludy_kernel.conversation_message AS m
            SET
              hide_uncheckable = CASE WHEN ${isPermanent}::boolean THEN true ELSE m.hide_uncheckable END,
              hide_recheck_after = CASE WHEN ${isPermanent}::boolean THEN m.hide_recheck_after ELSE ${ctx.now}::timestamptz + interval '24 hours' END
            WHERE m.org_id = ${ctx.orgId}::uuid
              AND m.channel_connection_id = ${input.connectionId}::uuid
              AND m.hide_uncertain = true
              AND NOT m.hide_uncheckable
              AND m.hide_request IS NULL
              AND m.kind = 'comment_thread'
              AND m.direction = 'in'
              AND m.external_message_id = ANY (${ids}::text[])
              AND (${checkedIso === null}::boolean OR m.hide_uncertain_at IS NULL OR m.hide_uncertain_at <= ${checkedIso}::timestamptz)`.execute(ctx.trx);
        }
      }
      if (versionMatches && typeof input.uncertain?.lastMessageId === 'string') {
        const anchor = await ctx.trx
          .selectFrom('ludy_kernel.conversation_message')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('channel_connection_id', '=', input.connectionId)
          .where('external_message_id', '=', input.uncertain.lastMessageId)
          .executeTakeFirst();
        if (anchor) uncertainPatch.hide_uncertain_cursor = anchor.id;
      }
      if (input.uncertain?.pages !== undefined) {
        const incomingPages = parseUncertainPages(input.uncertain.pages);
        const candidatePages = versionMatches ? incomingPages : mergeUncertainPages(storedPages, incomingPages);
        const { pages } = await pruneUncertainPages(ctx, input.connectionId, candidatePages);
        uncertainPatch.hide_uncertain_pages = JSON.stringify(pages);
      }
      const ytQuota = input.quota ? await youtubeRecord(ctx, input.connectionId, input.quota, orgBudget) : null;
      const quota = ytQuota?.counted ? ytQuota : input.quota ? await googleBusinessRecord(ctx, input.connectionId, input.quota) : null;
      if (input.quota && quota?.counted && input.quota.outcome !== 'ok') {
        if (Object.keys(uncertainPatch).length > 0) {
          await ctx.trx
            .updateTable('ludy_kernel.channel_connection')
            .set(uncertainPatch)
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.connectionId)
            .execute();
        }
        ctx.audit({ connection_id: input.connectionId, complete: false, outcome: input.quota.outcome, units: input.quota.units });
        return { complete: false };
      }
      // When main history was interrupted mid-pass by YouTube's quota (!complete && blockedUntil != null), keep the old
      // history_synced_at cursor so the next poll after quota reset re-reads from before the missed pages while preserving ingested events.
      const keepSyncCursor = !input.complete && input.quota?.blockedUntil != null;
      await ctx.trx
        .updateTable('ludy_kernel.channel_connection')
        .set({
          ...(input.complete
            ? { history_synced_at: ctx.now, gap_from: null, gap_to: null }
            : {
                ...(keepSyncCursor ? {} : { history_synced_at: ctx.now }),
                gap_from: input.gapFrom ? new Date(input.gapFrom) : null,
                gap_to: input.gapTo ? new Date(input.gapTo) : ctx.now,
              }),
          ...uncertainPatch,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.connectionId)
        .execute();
      ctx.audit({ connection_id: input.connectionId, complete: input.complete });
      return { complete: input.complete };
    },
  });
}
export const conversationHistoryRecord = conversationHistoryRecordCommand();

export interface ProfileWork {
  action: 'call' | 'none';
  provider?: string;
  contactId?: string;
  connectionVersion?: string;
}

async function identityHasErasedParty(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  identityId: string,
  identityPartyId: string | null,
): Promise<boolean> {
  const { rows } = await sql<{ erased: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_kernel.party ip
         WHERE ip.org_id = ${ctx.orgId}::uuid
           AND ip.id = ${identityPartyId}::uuid
           AND ip.erased_at IS NOT NULL
      )
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.conversation c
         JOIN ludy_kernel.party cp ON cp.org_id = c.org_id AND cp.id = c.party_id
         WHERE c.org_id = ${ctx.orgId}::uuid
           AND c.identity_id = ${identityId}::uuid
           AND cp.erased_at IS NOT NULL
      )
    ) AS erased`.execute(ctx.trx);
  return rows[0]?.erased === true;
}

export const conversationProfileBegin = defineCommand({
  name: 'kernel.conversation.profile_begin',
  input: zConversationProfileBegin,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_identity', id: input.identityId }),
  handler: async (ctx, input): Promise<ProfileWork> => {
    requireSystem(ctx);
    const identity = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['provider', 'account_scope', 'external_user_id', 'party_id', 'display_name', 'profile_checked_at', 'avatar_synced_at', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.identityId)
      .executeTakeFirst();
    const connection = await connectionOf(ctx, input.connectionId);
    const needsName = identity !== undefined && !identity.display_name && !identity.profile_checked_at;
    const needsAvatar = identity !== undefined && !identity.avatar_synced_at;
    // A customer erased (directly or via an erased linked party), already synced for both name and avatar,
    // synthetic placeholder, or with no live connection is not asked about.
    if (
      !identity ||
      identity.erased_at ||
      TOMBSTONE_KEY_RE.test(identity.external_user_id) ||
      identity.external_user_id.startsWith('commenter:') ||
      (!needsName && !needsAvatar) ||
      !connection ||
      connection.status !== 'active' ||
      connection.provider !== identity.provider ||
      (identity.account_scope !== '' && identity.account_scope !== conversationAccountScope(connection.provider, connection)) ||
      (await identityHasErasedParty(ctx, input.identityId, identity.party_id))
    ) {
      return { action: 'none' };
    }
    return { action: 'call', provider: identity.provider, contactId: identity.external_user_id, connectionVersion: connection.updated_at.toISOString() };
  },
});

const AVATAR_TRANSIENT_RETRY_WINDOW_MS = 24 * HOUR_MS;

export const conversationProfileApply = defineCommand({
  name: 'kernel.conversation.profile_apply',
  input: zConversationProfileApply,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_identity', id: input.identityId }),
  handler: async (ctx, input): Promise<{ named: boolean; avatarUpdated: boolean }> => {
    requireSystem(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['party_id', 'display_name', 'profile_checked_at', 'avatar_synced_at', 'avatar_first_attempt_at', 'erased_at', 'external_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.identityId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !existing ||
      existing.erased_at !== null ||
      TOMBSTONE_KEY_RE.test(existing.external_user_id) ||
      (await identityHasErasedParty(ctx, input.identityId, existing.party_id))
    ) {
      ctx.audit({ identity_id: input.identityId, named: false, avatar_updated: false, retry: input.retry });
      return { named: false, avatarUpdated: false };
    }
    const needsName = existing.display_name === null && existing.profile_checked_at === null;
    const needsAvatar = existing.avatar_synced_at === null;
    if (!needsName && !needsAvatar) {
      ctx.audit({ identity_id: input.identityId, named: false, avatar_updated: false, retry: input.retry });
      return { named: false, avatarUpdated: false };
    }
    const retryWindowElapsed =
      existing.avatar_first_attempt_at !== null &&
      ctx.now.getTime() - existing.avatar_first_attempt_at.getTime() >= AVATAR_TRANSIENT_RETRY_WINDOW_MS;
    if (input.retry) {
      // Do not bump updated_at on transient retry; anchor avatar_first_attempt_at so persistent retryable adapter
      // errors also stop retrying avatar backfill once the bounded 24h window elapses (#11991).
      if (needsAvatar && (existing.avatar_first_attempt_at === null || retryWindowElapsed)) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_identity')
          .set({
            avatar_first_attempt_at: existing.avatar_first_attempt_at ?? ctx.now,
            ...(retryWindowElapsed ? { avatar_synced_at: ctx.now } : {}),
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.identityId)
          .execute();
      }
      ctx.audit({ identity_id: input.identityId, named: false, avatar_updated: false, retry: true, ...(needsAvatar && retryWindowElapsed ? { avatar_retry_expired: true } : {}) });
      return { named: false, avatarUpdated: false };
    }
    // A name the platform gave is kept only where there is none yet; verified raster avatars are stored when unsynced.
    // Transient CDN image errors keep display_name and defer avatar_synced_at within a bounded 24h retry window
    // anchored to avatar_first_attempt_at (so existing customers checked >24h ago still get a full retry window);
    // every definitive answer (or expired retry window) stamps avatar_synced_at to prevent retry storms (#11991).
    const named = existing.display_name === null && input.displayName !== null;
    const nextAvatar = input.avatarDataUrl ?? null;
    const avatarUpdated = needsAvatar && nextAvatar !== null;
    const deferAvatar = needsAvatar && !avatarUpdated && input.avatarRetry === true && !retryWindowElapsed;
    await ctx.trx
      .updateTable('ludy_kernel.conversation_identity')
      .set({
        ...(named ? { display_name: input.displayName } : {}),
        profile_checked_at: existing.profile_checked_at ?? ctx.now,
        ...(needsAvatar ? { avatar_first_attempt_at: existing.avatar_first_attempt_at ?? ctx.now } : {}),
        ...(avatarUpdated ? { avatar_data_url: nextAvatar } : {}),
        ...(deferAvatar ? {} : { avatar_synced_at: existing.avatar_synced_at ?? ctx.now }),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.identityId)
      .execute();
    ctx.audit({ identity_id: input.identityId, named, avatar_updated: avatarUpdated, retry: false, ...(deferAvatar ? { avatar_retry: true } : {}) });
    return { named, avatarUpdated };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Customers' images (CV5c, #2357). The platform fetch is the worker's; these commands say what to fetch and record what came back. An image
// is a conversation_attachment row (never a kernel file), read by those who read its message; its address is personal data, never in an
// audit row, an event, a log or a job.
// ---------------------------------------------------------------------------------------------------------------------

// Hands the worker one pending image to fetch: marks it handed out (the relay asks again after a few minutes if the job did not finish; only a
// fetch that failed and may be asked again counts as a try, in attachment_record) and
// emits the event the queue takes, with ids only. R2 and external, like a reply: the call it leads to reaches the platform's media host.
export const conversationAttachmentRequest = defineCommand({
  name: 'kernel.conversation.attachment_request',
  input: zConversationAttachmentRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    requireSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['channel_connection_id', 'state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.state !== 'pending') return { queued: false };
    const connection = await connectionOf(ctx, row.channel_connection_id);
    if (!connection || connection.status !== 'active') return { queued: false };
    await ctx.trx
      .updateTable('ludy_kernel.conversation_attachment')
      .set({ requested_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .execute();
    await ctx.emit(ATTACHMENT_QUEUED, { attachmentId: input.attachmentId, connectionId: row.channel_connection_id });
    ctx.audit({ attachment_id: input.attachmentId });
    return { queued: true };
  },
});

async function isAttachmentPartyErased(ctx: Pick<QueryContext, 'trx' | 'orgId'>, messageId: string): Promise<boolean> {
  const { rows } = await sql<{ erased: boolean }>`
    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
        LEFT JOIN ludy_kernel.party cp ON cp.org_id = c.org_id AND cp.id = c.party_id
        LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
        LEFT JOIN ludy_kernel.party cip ON cip.org_id = ci.org_id AND cip.id = ci.party_id
        LEFT JOIN ludy_kernel.conversation_identity mi ON mi.org_id = m.org_id AND mi.id = m.author_identity_id
        LEFT JOIN ludy_kernel.party mip ON mip.org_id = mi.org_id AND mip.id = mi.party_id
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.id = ${messageId}::uuid
         AND (
           cp.erased_at IS NOT NULL
           OR ci.erased_at IS NOT NULL
           OR cip.erased_at IS NOT NULL
           OR mi.erased_at IS NOT NULL
           OR mip.erased_at IS NOT NULL
         )
    ) AS erased`.execute(ctx.trx);
  return rows[0]?.erased === true;
}

export interface AttachmentSource {
  connectionId: string;
  provider: string;
  mediaKind: ConversationAttachmentKind;
  fileName: string | null;
  durationSeconds: number | null;
  // Where the attachment is: the platform's address, or (#3131) the provider-scoped reference its adapter turns into bytes with the connection's credential. Exactly
  // one is set. Personal data, read here for the one fetch and put nowhere.
  sourceUrl: string | null;
  mediaRef: string | null;
  storageKey: string;
}

// What the fetch needs, for a pending attachment of an active connection; null when there is nothing to fetch (the attachment was erased,
// dropped, already stored, or belongs to an erased person/identity), so a job that outlived its row stops.
export const conversationAttachmentSource = defineQuery({
  name: 'kernel.conversation.attachment_source',
  input: zConversationAttachmentSource,
  access: 'system',
  handler: async (ctx, input): Promise<AttachmentSource | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['channel_connection_id', 'message_id', 'media_kind', 'file_name', 'duration_seconds', 'state', 'source_url', 'source_ref', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .executeTakeFirst();
    if (!row || row.state !== 'pending' || (!row.source_url && !row.source_ref)) return null;
    if (await isAttachmentPartyErased(ctx, row.message_id)) return null;
    const connection = await connectionOf(ctx, row.channel_connection_id);
    if (!connection || connection.status !== 'active') return null;
    return {
      connectionId: row.channel_connection_id,
      provider: connection.provider,
      mediaKind: row.media_kind as ConversationAttachmentKind,
      fileName: row.file_name,
      durationSeconds: row.duration_seconds,
      sourceUrl: row.source_url,
      mediaRef: row.source_url ? null : row.source_ref,
      storageKey: row.storage_key,
    };
  },
});

// Records what the fetch came to. Stored: the bytes are in the store under the reserved key, so the row becomes final, the address is cleared
// and the message lists it. Failed: asking again later (the row stays and the relay hands it out again after the retry time, up to five
// tries), user-visible refusal (keepRefusal: state = 'failed', source cleared, failure_code kept so Hộp thư shows why it was refused), or
// permanent drop (the row goes, with its address, and the message keeps its placeholder).
export const conversationAttachmentRecord = defineCommand({
  name: 'kernel.conversation.attachment_record',
  input: zConversationAttachmentRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    requireSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['message_id', 'state', 'media_kind', 'file_name', 'duration_seconds'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.state !== 'pending') return { recorded: false };
    if (input.outcome === 'stored') {
      await ctx.trx
        .updateTable('ludy_kernel.conversation_attachment')
        .set({
          state: 'stored',
          media_kind: input.mediaKind ?? row.media_kind,
          file_name: input.fileName !== undefined ? input.fileName : row.file_name,
          duration_seconds: input.durationSeconds !== undefined ? input.durationSeconds : row.duration_seconds,
          source_url: null,
          source_ref: null,
          generation: input.generation,
          sha256: input.sha256,
          content_type: input.contentType,
          size_bytes: input.sizeBytes,
          width: input.width,
          height: input.height,
          stored_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.attachmentId)
        .execute();
      await ctx.trx
        .updateTable('ludy_kernel.conversation_message')
        .set({ attachments: sql<string[]>`pg_catalog.array_append(attachments, ${input.attachmentId}::uuid)` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.message_id)
        .execute();
      ctx.audit({ attachment_id: input.attachmentId, outcome: 'stored', size_bytes: input.sizeBytes, content_type: input.contentType });
      return { recorded: true };
    }
    if (!input.retry) {
      if (input.keepRefusal) {
        await ctx.trx
          .updateTable('ludy_kernel.conversation_attachment')
          .set({
            state: 'failed',
            source_url: null,
            source_ref: null,
            failure_code: input.code,
            failed_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.attachmentId)
          .execute();
      } else {
        await ctx.trx.deleteFrom('ludy_kernel.conversation_attachment').where('org_id', '=', ctx.orgId).where('id', '=', input.attachmentId).execute();
      }
    } else {
      // A fetch that was made and may be asked again: it counts as a try (five at most; a hand-out that no job ran does not).
      await ctx.trx
        .updateTable('ludy_kernel.conversation_attachment')
        .set({ fetch_attempts: sql<number>`fetch_attempts + 1` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.attachmentId)
        .execute();
    }
    ctx.audit({ attachment_id: input.attachmentId, outcome: input.retry ? 'retry' : input.keepRefusal ? 'failed' : 'dropped', code: input.code });
    return { recorded: true };
  },
});

export interface AttachmentFile {
  id: string;
  mediaKind: ConversationAttachmentKind;
  contentType: ConversationAttachmentType;
  fileName: string | null;
  sizeBytes: number;
  sha256: string;
  generation: string;
  storageKey: string;
}

// The stored attachment the caller may read, for the authenticated route that serves its bytes. Row-level security is the whole rule:
// an attachment of a message the caller cannot read (or belonging to an erased party/identity) is not found, the same 404 as nonexistent.
export const conversationAttachmentGet = defineQuery({
  name: 'kernel.conversation.attachment_get',
  input: zConversationAttachmentGet,
  access: ALL,
  handler: async (ctx, input): Promise<AttachmentFile> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['id', 'message_id', 'media_kind', 'content_type', 'file_name', 'size_bytes', 'sha256', 'generation', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .where('state', '=', 'stored')
      .executeTakeFirst();
    if (!row || !row.content_type || row.size_bytes === null || !row.sha256 || !row.generation) {
      throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    const { rows: erasedCheck } = await sql<{ erased: boolean }>`
      SELECT EXISTS (
        SELECT 1
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
          LEFT JOIN ludy_kernel.party cp ON cp.org_id = c.org_id AND cp.id = c.party_id
          LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
          LEFT JOIN ludy_kernel.party cip ON cip.org_id = ci.org_id AND cip.id = ci.party_id
          LEFT JOIN ludy_kernel.conversation_identity mi ON mi.org_id = m.org_id AND mi.id = m.author_identity_id
          LEFT JOIN ludy_kernel.party mip ON mip.org_id = mi.org_id AND mip.id = mi.party_id
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND m.id = ${row.message_id}::uuid
           AND (
             cp.erased_at IS NOT NULL
             OR ci.erased_at IS NOT NULL
             OR cip.erased_at IS NOT NULL
             OR mi.erased_at IS NOT NULL
             OR mip.erased_at IS NOT NULL
           )
      ) AS erased`.execute(ctx.trx);
    if (erasedCheck[0]?.erased === true) {
      throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    return {
      id: row.id,
      mediaKind: row.media_kind as ConversationAttachmentKind,
      contentType: row.content_type as ConversationAttachmentType,
      fileName: row.file_name,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      generation: row.generation,
      storageKey: row.storage_key,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Vy's drafts and the saved replies (CV8, #2310). A draft is written by the system context, never by an org-chart agent: a worker job reads the end of
// the thread (customer text: tainted), calls the model in packages/agent and records the answer. A member asks for a draft and decides about it; the text
// and the tainted mark are the system's alone (ludy_kernel.conversation_draft_guard). Nothing the customer or Vy wrote is in an audit row, an event or a
// job: those carry ids, lengths and codes.
// ---------------------------------------------------------------------------------------------------------------------

// The words of a text as saved replies are matched by them: lower case, no diacritics (Vietnamese "đ" is "d"), letters and digits only.
export function replyWords(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replaceAll('đ', 'd')
    .replaceAll('Đ', 'd')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '');
}

// The saved replies that answer a customer's text, best first (at most `limit`): a reply scores one for each of its keywords the text contains as a
// whole word or phrase (a keyword may be several words: "giờ mở cửa"), and a reply that matches none is not offered.
export function matchSavedReplies<T extends { keywords: readonly string[]; useCount: number; title: string }>(text: string, replies: readonly T[], limit = 3): T[] {
  const words = replyWords(text);
  if (words.length === 0) return [];
  const padded = ` ${words.join(' ')} `;
  return replies
    .map((r) => ({ r, score: new Set(r.keywords.map((k) => replyWords(k).join(' ')).filter((k) => k !== '' && padded.includes(` ${k} `))).size }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.r.useCount - a.r.useCount || a.r.title.localeCompare(b.r.title))
    .slice(0, limit)
    .map((x) => x.r);
}

// How far a sent reply is from the draft it began from: the characters between their common beginning and common ending, the larger of the two. A
// number for later learning; it says nothing of what was written.
export function editSize(draft: string, sent: string): number {
  const a = Array.from(draft);
  const b = Array.from(sent);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return Math.max(a.length - start - end, b.length - start - end);
}

/** Compares the sent reply against the draft after filling only `{tên}` with the contact name (dropping it when none),
 * so filling the contact name is not counted as the person's own edit (#3105). */
export function draftEditSize(draft: string, sent: string, contactName: string | null = null): number {
  return editSize(fillNamePlaceholder(draft, contactName), sent);
}

interface SavedReplyRow {
  id: string;
  title: string;
  body: string;
  keywords: string[];
  use_count: number;
}
const toSavedReplyView = (r: SavedReplyRow): SavedReplyView => ({ id: r.id, title: r.title, body: r.body, keywords: r.keywords, useCount: r.use_count });
const savedRepliesOf = async (ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<SavedReplyView[]> =>
  (await ctx.trx.selectFrom('ludy_kernel.saved_reply').select(['id', 'title', 'body', 'keywords', 'use_count']).where('org_id', '=', ctx.orgId).orderBy('title').orderBy('id').execute()).map(toSavedReplyView);

const savedReplyNotFound = () => new DomainError('SAVED_REPLY_NOT_FOUND', 404, 'Không tìm thấy câu trả lời mẫu này');
// A keyword is one short phrase: the empty ones and the repeats (after the matching's own reading) are dropped.
const cleanKeywords = (keywords: readonly string[]): string[] => [...new Map(keywords.map((k) => [replyWords(k).join(' '), k.trim()] as const).filter(([key]) => key !== '')).values()];

export const conversationSavedReplyList = defineQuery({
  name: 'kernel.conversation.saved_reply_list',
  input: zSavedReplyList,
  access: ALL,
  handler: async (ctx): Promise<SavedReplyListed> => ({ replies: await savedRepliesOf(ctx) }),
});

export const conversationSavedReplyCreate = defineCommand({
  name: 'kernel.conversation.saved_reply_create',
  input: zSavedReplyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<{ id: string }> => {
    const me = requireUser(ctx);
    const have = await ctx.trx.selectFrom('ludy_kernel.saved_reply').select(sql<string>`count(*)::text`.as('n')).where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    if (Number(have.n) >= SAVED_REPLIES_MAX) throw new DomainError('SAVED_REPLY_LIMIT', 409, `Mỗi tổ chức lưu tối đa ${SAVED_REPLIES_MAX} câu trả lời mẫu`, { max: String(SAVED_REPLIES_MAX) });
    const row = await ctx.trx
      .insertInto('ludy_kernel.saved_reply')
      .values({ org_id: ctx.orgId, title: input.title, body: input.body, keywords: cleanKeywords(input.keywords), created_by: me, created_at: ctx.now, updated_at: ctx.now })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({ saved_reply_id: row.id, title_length: input.title.length, body_length: input.body.length, keywords: input.keywords.length });
    return { id: row.id };
  },
});

export const conversationSavedReplyUpdate = defineCommand({
  name: 'kernel.conversation.saved_reply_update',
  input: zSavedReplyUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.saved_reply', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const res = await ctx.trx
      .updateTable('ludy_kernel.saved_reply')
      .set({ title: input.title, body: input.body, keywords: cleanKeywords(input.keywords), updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows) === 0) throw savedReplyNotFound();
    ctx.audit({ saved_reply_id: input.id, title_length: input.title.length, body_length: input.body.length, keywords: input.keywords.length });
    return { id: input.id };
  },
});

export const conversationSavedReplyDelete = defineCommand({
  name: 'kernel.conversation.saved_reply_delete',
  input: zSavedReplyId,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.saved_reply', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const res = await ctx.trx.deleteFrom('ludy_kernel.saved_reply').where('org_id', '=', ctx.orgId).where('id', '=', input.id).executeTakeFirst();
    if (Number(res.numDeletedRows) === 0) throw savedReplyNotFound();
    ctx.audit({ saved_reply_id: input.id });
    return { id: input.id };
  },
});

const autoDraftOf = async (ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> => {
  const row = await ctx.trx.selectFrom('ludy_kernel.conversation_setting').select('auto_draft').where('org_id', '=', ctx.orgId).executeTakeFirst();
  return row ? row.auto_draft : true;
};

export const conversationAutoDraft = defineQuery({
  name: 'kernel.conversation.auto_draft',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationAutoDraft> => ({ autoDraft: await autoDraftOf(ctx) }),
});

// Whether Vy drafts a reply when a new conversation arrives. A customer's message goes to the deployment's AI endpoint for it, so owners and admins
// decide (a draft a member asks for is theirs). On by default.
export const conversationAutoDraftSet = defineCommand({
  name: 'kernel.conversation.auto_draft_set',
  input: zConversationAutoDraftSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationAutoDraft> => {
    const me = requireUser(ctx);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, auto_draft: input.autoDraft, set_by: me })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ auto_draft: input.autoDraft, set_by: me, updated_at: ctx.now }))
      .execute();
    ctx.audit({ auto_draft: input.autoDraft });
    return { autoDraft: input.autoDraft };
  },
});

const autoAttachmentAiOf = async (ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> => {
  const row = await ctx.trx.selectFrom('ludy_kernel.conversation_setting').select('auto_attachment_ai').where('org_id', '=', ctx.orgId).executeTakeFirst();
  return row ? row.auto_attachment_ai : true;
};

export const conversationAutoAttachmentAi = defineQuery({
  name: 'kernel.conversation.auto_attachment_ai',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationAutoAttachmentAi> => ({ autoAttachmentAi: await autoAttachmentAiOf(ctx) }),
});

// Whether Dy automatically transcribes voice notes and summarizes customer PDF/Office files on arrival (#9833).
// On by default; owners and admins can switch it off while keeping on-demand requests available.
export const conversationAutoAttachmentAiSet = defineCommand({
  name: 'kernel.conversation.auto_attachment_ai_set',
  input: zConversationAutoAttachmentAiSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationAutoAttachmentAi> => {
    const me = requireUser(ctx);
    await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({ org_id: ctx.orgId, auto_attachment_ai: input.autoAttachmentAi, set_by: me })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ auto_attachment_ai: input.autoAttachmentAi, set_by: me, updated_at: ctx.now }))
      .execute();
    ctx.audit({ auto_attachment_ai: input.autoAttachmentAi });
    return { autoAttachmentAi: input.autoAttachmentAi };
  },
});

export interface AttachmentAiSource {
  attachmentId: string;
  conversationId: string;
  mediaKind: 'audio' | 'file';
  contentType: ConversationAttachmentType;
  fileName: string | null;
  durationSeconds: number | null;
  sizeBytes: number;
  sha256: string;
  generation: string;
  storageKey: string;
}

const ATTACHMENT_AI_REQUEUE_WINDOW_MS = 5 * 60_000;

// Member asks Dy to transcribe a voice note or summarize a customer PDF/Office file on demand (#9833).
// Performs zero writes to ludy_kernel.conversation_attachment (RLS is systemWritesOnly); validates scope,
// erased-party refusal, stored state, and mediaKind, then emits ATTACHMENT_AI_QUEUED (IDs/codes only).
export const conversationAttachmentAiRequest: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.attachment_ai_request',
  input: zConversationAttachmentAiRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ attachmentId: string; queued: boolean }> => {
    requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment as a')
      .innerJoin('ludy_kernel.conversation_message as m', (join) => join.onRef('m.org_id', '=', 'a.org_id').onRef('m.id', '=', 'a.message_id'))
      .select(['a.id', 'a.message_id', 'a.channel_connection_id', 'a.kind', 'a.media_kind', 'a.state', 'a.ai_state', 'a.ai_requested_at', 'm.conversation_id'])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', input.attachmentId)
      .executeTakeFirst();
    if (!row || row.state !== 'stored') throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    await requireConversationWriteAccess(ctx, row.kind as ConversationKind, row.channel_connection_id);
    if (await isAttachmentPartyErased(ctx, row.message_id)) {
      throw new DomainError('ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm này');
    }
    if (row.media_kind !== 'audio' && row.media_kind !== 'file') {
      throw new DomainError('ATTACHMENT_AI_UNSUPPORTED', 422, 'Chỉ hỗ trợ chép lời thoại hoặc tóm tắt tệp PDF/Office');
    }
    if (row.ai_state === 'ready' && !input.retry) {
      return { attachmentId: input.attachmentId, queued: false };
    }
    if (
      row.ai_state === 'requested' &&
      !input.retry &&
      row.ai_requested_at !== null &&
      ctx.now.getTime() - row.ai_requested_at.getTime() < ATTACHMENT_AI_REQUEUE_WINDOW_MS
    ) {
      return { attachmentId: input.attachmentId, queued: false };
    }
    await ctx.emit(ATTACHMENT_AI_QUEUED, {
      attachmentId: input.attachmentId,
      conversationId: row.conversation_id,
      mediaKind: row.media_kind,
      ...(input.retry ? { retry: true } : {}),
    });
    ctx.audit({ attachment_id: input.attachmentId, media_kind: row.media_kind, retry: Boolean(input.retry) });
    return { attachmentId: input.attachmentId, queued: true };
  },
});

// Automatic enqueue by the worker right after storing an audio or document attachment (#9833):
// runs only when auto_attachment_ai is on, the attachment is stored with ai_state = 'none', and no party is erased.
export const conversationAttachmentAiEnqueue: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.attachment_ai_enqueue',
  input: zConversationAttachmentAiEnqueue,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    requireSystem(ctx);
    if (!(await autoAttachmentAiOf(ctx))) return { queued: false };
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['message_id', 'media_kind', 'state', 'ai_state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.state !== 'stored' || row.ai_state !== 'none') return { queued: false };
    if (row.media_kind !== 'audio' && row.media_kind !== 'file') return { queued: false };
    if (await isAttachmentPartyErased(ctx, row.message_id)) return { queued: false };
    const message = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('conversation_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.message_id)
      .executeTakeFirst();
    if (!message) return { queued: false };
    await ctx.trx
      .updateTable('ludy_kernel.conversation_attachment')
      .set({ ai_state: 'requested', ai_requested_at: ctx.now, ai_completed_at: null, ai_error_code: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .execute();
    await ctx.emit(ATTACHMENT_AI_QUEUED, {
      attachmentId: input.attachmentId,
      conversationId: message.conversation_id,
      mediaKind: row.media_kind,
      source: 'auto',
    });
    ctx.audit({ attachment_id: input.attachmentId, media_kind: row.media_kind, source: 'auto' });
    return { queued: true };
  },
});

// Worker claims the attachment AI run and fetches blob coordinates (#9833). Null when gone, erased, unsupported, or already ready (without retry).
export const conversationAttachmentAiBegin: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.attachment_ai_begin',
  input: zConversationAttachmentAiBegin,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<AttachmentAiSource | null> => {
    requireSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['id', 'message_id', 'media_kind', 'state', 'ai_state', 'content_type', 'file_name', 'duration_seconds', 'size_bytes', 'sha256', 'generation', 'storage_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.state !== 'stored') return null;
    if (row.media_kind !== 'audio' && row.media_kind !== 'file') return null;
    if (!row.content_type || row.size_bytes === null || !row.sha256 || !row.generation || !row.storage_key) return null;
    if (row.ai_state === 'ready' && !input.retry) return null;
    if (await isAttachmentPartyErased(ctx, row.message_id)) return null;
    const message = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select('conversation_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.message_id)
      .executeTakeFirst();
    if (!message) return null;
    await ctx.trx
      .updateTable('ludy_kernel.conversation_attachment')
      .set({
        ai_state: 'requested',
        ai_note: null,
        ai_tainted: false,
        ai_error_code: null,
        ai_requested_at: ctx.now,
        ai_completed_at: null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .execute();
    ctx.audit({ attachment_id: input.attachmentId, media_kind: row.media_kind, retry: Boolean(input.retry) });
    return {
      attachmentId: row.id,
      conversationId: message.conversation_id,
      mediaKind: row.media_kind,
      contentType: row.content_type as ConversationAttachmentType,
      fileName: row.file_name,
      durationSeconds: row.duration_seconds,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      generation: row.generation,
      storageKey: row.storage_key,
    };
  },
});

// Worker records the tainted transcript/summary or a short failure code (#9833). Refuses writes if the party was erased in flight.
export const conversationAttachmentAiRecord: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.attachment_ai_record',
  input: zConversationAttachmentAiRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_attachment', id: input.attachmentId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    requireSystem(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation_attachment')
      .select(['message_id', 'state', 'ai_state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.state !== 'stored') return { recorded: false };
    if (await isAttachmentPartyErased(ctx, row.message_id)) return { recorded: false };
    if (input.outcome === 'ready') {
      if (row.ai_state !== 'requested') return { recorded: false };
      await ctx.trx
        .updateTable('ludy_kernel.conversation_attachment')
        .set({
          ai_state: 'ready',
          ai_note: input.note,
          ai_tainted: true,
          ai_error_code: null,
          ai_completed_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.attachmentId)
        .execute();
      ctx.audit({ attachment_id: input.attachmentId, outcome: 'ready', length: input.note.length });
      return { recorded: true };
    }
    if (input.outcome === 'reset') {
      if (row.ai_state !== 'requested') return { recorded: false };
      await ctx.trx
        .updateTable('ludy_kernel.conversation_attachment')
        .set({
          ai_state: 'none',
          ai_note: null,
          ai_tainted: false,
          ai_error_code: null,
          ai_requested_at: null,
          ai_completed_at: null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.attachmentId)
        .execute();
      ctx.audit({ attachment_id: input.attachmentId, outcome: 'reset' });
      return { recorded: true };
    }
    if (row.ai_state !== 'requested' && !(input.code === 'AI_OFF' && row.ai_state === 'none')) {
      return { recorded: false };
    }
    await ctx.trx
      .updateTable('ludy_kernel.conversation_attachment')
      .set({
        ai_state: 'failed',
        ai_note: null,
        ai_tainted: false,
        ai_error_code: input.code,
        ai_completed_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .execute();
    ctx.audit({ attachment_id: input.attachmentId, outcome: 'failed', code: input.code });
    return { recorded: true };
  },
});

const AWAY_REPLY_SETTING_COLUMNS = [
  'away_reply_enabled',
  'away_reply_text',
  'away_reply_approved_at',
  'away_reply_approved_by',
  'away_reply_timezone',
  'away_reply_work_days',
  'away_reply_start_minute',
  'away_reply_end_minute',
  'away_reply_channels',
] as const;

const awayReplySettingOf = async (ctx: Pick<CommandContext, 'trx' | 'orgId'> | Pick<QueryContext, 'trx' | 'orgId'>): Promise<ConversationAwayReply> => {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select(AWAY_REPLY_SETTING_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return formatAwayReplySetting(row as AwayReplySettingRow | undefined);
};

// Fixed away auto-reply settings (#6830, owner decision 2026-12-06):
// every member may read the current rule; only owners and admins may edit or approve it.
export const conversationAwayReply = defineQuery({
  name: 'kernel.conversation.away_reply',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationAwayReply> => awayReplySettingOf(ctx),
});

export const conversationAwayReplySet = defineCommand({
  name: 'kernel.conversation.away_reply_set',
  input: zConversationAwayReplySet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationAwayReply> => {
    const me = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_setting')
      .select(AWAY_REPLY_SETTING_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();
    const textChanged = (existing?.away_reply_text ?? null) !== input.text;
    const keepApproval = !textChanged && input.text !== null && existing?.away_reply_approved_at !== null && existing?.away_reply_approved_by !== null;
    const approvedAt = keepApproval && existing ? existing.away_reply_approved_at : null;
    const approvedBy = keepApproval && existing ? existing.away_reply_approved_by : null;
    const saved = await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({
        org_id: ctx.orgId,
        away_reply_enabled: input.enabled,
        away_reply_text: input.text,
        away_reply_approved_at: approvedAt,
        away_reply_approved_by: approvedBy,
        away_reply_timezone: input.timezone,
        away_reply_work_days: input.workDays,
        away_reply_start_minute: input.startMinute,
        away_reply_end_minute: input.endMinute,
        away_reply_channels: input.channels,
        set_by: me,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          away_reply_enabled: input.enabled,
          away_reply_text: input.text,
          away_reply_approved_at: approvedAt,
          away_reply_approved_by: approvedBy,
          away_reply_timezone: input.timezone,
          away_reply_work_days: input.workDays,
          away_reply_start_minute: input.startMinute,
          away_reply_end_minute: input.endMinute,
          away_reply_channels: input.channels,
          set_by: me,
          updated_at: ctx.now,
        }),
      )
      .returning(AWAY_REPLY_SETTING_COLUMNS)
      .executeTakeFirstOrThrow();
    const view = formatAwayReplySetting(saved as AwayReplySettingRow);
    ctx.audit({
      enabled: view.enabled,
      text_changed: textChanged,
      approved: view.approved,
      timezone: view.timezone,
      work_days: view.workDays,
      start_minute: view.startMinute,
      end_minute: view.endMinute,
      channels: view.channels,
    });
    return view;
  },
});

export const conversationAwayReplyApprove = defineCommand({
  name: 'kernel.conversation.away_reply_approve',
  input: zConversationAwayReplyApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationAwayReply> => {
    const me = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_setting')
      .select(AWAY_REPLY_SETTING_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing?.away_reply_text) {
      throw new DomainError('AWAY_REPLY_TEXT_REQUIRED', 409, 'Hãy lưu nội dung tin nhắn tự động trước khi duyệt');
    }
    if (existing.away_reply_text !== input.text) {
      throw new DomainError('AWAY_REPLY_TEXT_CHANGED', 409, 'Nội dung tin nhắn tự động vừa thay đổi, hãy tải lại rồi duyệt');
    }
    const saved = await ctx.trx
      .updateTable('ludy_kernel.conversation_setting')
      .set({
        away_reply_approved_at: ctx.now,
        away_reply_approved_by: me,
        set_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .returning(AWAY_REPLY_SETTING_COLUMNS)
      .executeTakeFirstOrThrow();
    const view = formatAwayReplySetting(saved as AwayReplySettingRow);
    ctx.audit({ approved: true, text_length: input.text.length });
    return view;
  },
});

// System command that evaluates the deterministic away auto-reply gates and queues the fixed, owner/admin-approved
// message via REPLY_QUEUED (#6830). Separate R2/external command so kernel.conversation.ingest stays R1/internal.
export const conversationAwayReplyEnqueue = defineCommand({
  name: 'kernel.conversation.away_reply_enqueue',
  input: zConversationAwayReplyEnqueue,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ queued: boolean; messageId: string | null }> => {
    requireSystem(ctx);
    const conversation = (await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(CONVERSATION_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .forUpdate()
      .executeTakeFirst()) as ConversationRow | undefined;
    if (!conversation || conversation.status !== 'new') return { queued: false, messageId: null };
    const awaySetting = await awayReplySettingOf(ctx);
    const decision = evaluateAwayReplyGate({
      setting: awaySetting,
      provider: input.provider,
      conversationKind: input.conversationKind,
      direction: input.direction,
      fromBot: input.fromBot,
      isHistorySync: input.isHistorySync,
      messageSentAt: new Date(input.messageSentAt),
      removed: input.removed,
      edited: input.edited,
      hiddenOnly: input.hiddenOnly,
      predatesResolution: input.predatesResolution,
      replyWindowClosed: isReplyWindowClosed(
        input.provider,
        conversation.kind,
        conversation.external_thread_id,
        conversation.reply_window_until,
        conversation.last_inbound_at,
        ctx.now.getTime(),
      ),
      replyWindowUntil: conversation.reply_window_until,
      lastInboundAt: conversation.last_inbound_at,
      awayReplyLastDay: conversation.away_reply_last_day,
      now: ctx.now,
    });
    if (!decision.send) return { queued: false, messageId: null };
    const nextSeq = conversation.last_seq + 1;
    const autoReply = await ctx.trx
      .insertInto('ludy_kernel.conversation_message')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        channel_connection_id: input.connectionId,
        kind: conversation.kind,
        seq: nextSeq,
        direction: 'out',
        sent_at: ctx.now,
        received_at: ctx.now,
        author_kind: 'system',
        body: decision.text,
        send_state: 'queued',
        send_attempt: 1,
        tainted: false,
        is_auto_reply: true,
        auto_reply_kind: 'away',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Keep status as 'new' so a human and Dy still see the customer's message as unanswered.
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        last_seq: nextSeq,
        last_message_at: ctx.now,
        away_reply_last_day: decision.vnDay,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();
    await ctx.emit(REPLY_QUEUED, { conversationId: conversation.id, messageId: autoReply.id, connectionId: input.connectionId });
    ctx.audit({ conversation_id: conversation.id, message_id: autoReply.id, vn_day: decision.vnDay });
    return { queued: true, messageId: autoReply.id };
  },
});

// The opt-in and the day's quota units of the org's YouTube connections (#3134, #3149), for the Channels screen:
// what Ludy counted for each connection and for the org as a whole (the project's own total is Google's).
// A period that ended reads as zero. Access matches kernel.channel.list and social.channel.waiting (access: ALL,
// returning operational display_name and usage counters to viewers, while filtering rows by ludy_kernel.channel_access
// when a member or viewer is scoped to specific channels).
export function conversationYoutubeCommentsQuery(options: ConversationQuotaOptions & { now?: (() => Date) | undefined } = {}) {
  const clock = options.now ?? (() => new Date());
  const orgBudget = normalizeYoutubeOrgDailyBudget(options.youtubeOrgDailyBudget);
  return defineQuery({
    name: 'kernel.conversation.youtube_comments',
    input: z.strictObject({}),
    access: ALL,
    handler: async (ctx): Promise<YoutubeCommentsStatus[]> => {
      const now = clock();
      const allRows = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'status', 'display_name', 'scopes', 'comments_enabled', 'quota_reset_at', 'quota_poll_units', 'quota_reply_units', 'quota_blocked_until', 'history_next_at', 'history_synced_at'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'youtube')
        .orderBy('display_name')
        .orderBy('id')
        .execute();
      // Org-wide fair-share totals and active project-quota blocks aggregate across all YouTube rows of the org (active and revoked).
      const org = youtubeOrgQuotaNow(
        allRows.map((row) => ({ resetAt: row.quota_reset_at, pollUnits: row.quota_poll_units, replyUnits: row.quota_reply_units, blockedUntil: row.quota_blocked_until })),
        now,
      );
      let allowedIds: ReadonlySet<string> | null = null;
      if (ctx.actor.type === 'user' && ctx.role !== 'owner' && ctx.role !== 'admin') {
        const accessRows = await ctx.trx
          .selectFrom('ludy_kernel.channel_access')
          .select('channel_connection_id')
          .where('org_id', '=', ctx.orgId)
          .where('user_id', '=', ctx.actor.userId)
          .execute();
        if (accessRows.length > 0) allowedIds = new Set(accessRows.map((r) => r.channel_connection_id));
      }
      return allRows
        .filter((row) => row.status === 'active' && (allowedIds === null || allowedIds.has(row.id)))
        .map((row) => {
          const q = youtubeQuotaNow({ resetAt: row.quota_reset_at, pollUnits: row.quota_poll_units, replyUnits: row.quota_reply_units, blockedUntil: row.quota_blocked_until }, now);
          const effectiveBlockedUntil = org.blockedUntil ?? q.blockedUntil;
          return {
            connectionId: row.id,
            displayName: row.display_name,
            enabled: row.comments_enabled,
            scopeGranted: row.scopes.includes(YOUTUBE_COMMENT_SCOPE),
            pollUnitsUsed: q.pollUnits,
            pollBudget: YOUTUBE_POLL_BUDGET_UNITS,
            replyUnitsUsed: q.replyUnits,
            orgUnitsUsed: org.totalUnits,
            orgBudget,
            resetAt: q.resetAt.toISOString(),
            blockedUntil: effectiveBlockedUntil ? effectiveBlockedUntil.toISOString() : null,
            nextPollAt: row.comments_enabled && row.history_next_at ? row.history_next_at.toISOString() : null,
            lastPolledAt: row.comments_enabled && row.history_synced_at ? row.history_synced_at.toISOString() : null,
          };
        });
    },
  });
}
export const conversationYoutubeComments = conversationYoutubeCommentsQuery();

// The owner's or an admin's switch to read and answer a YouTube channel's comments (#3134): reading spends the Google project's quota and stores the
// commenters' words, so it is a person's choice, off by default. It needs the comment scope (the connect dialog asks for it; a grant without it
// reconnects). Turning it on reads at once; turning it off stops the polling and keeps what was stored (the org's retention applies as always).
export const conversationYoutubeCommentsSet = defineCommand({
  name: 'kernel.conversation.youtube_comments_set',
  input: zYoutubeCommentsSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.channel_connection', id: input.connectionId }),
  handler: async (ctx, input): Promise<{ enabled: boolean }> => {
    requireUser(ctx);
    const row = await youtubeQuotaRow(ctx, input.connectionId);
    if (!row || row.provider !== 'youtube' || row.status !== 'active') throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh YouTube này không còn hoạt động, hãy kết nối lại');
    if (input.enabled && !row.scopes.includes(YOUTUBE_COMMENT_SCOPE)) {
      throw new DomainError('YOUTUBE_SCOPE_MISSING', 409, 'Kênh YouTube này chưa cho phép đọc bình luận. Hãy kết nối lại và cho phép quyền quản lý bình luận');
    }
    // Switching it on again changes nothing (it would otherwise force a new read of the whole window and reset the interval).
    if (input.enabled && row.comments_enabled) return { enabled: true };
    await ctx.trx
      .updateTable('ludy_kernel.channel_connection')
      .set(input.enabled ? { comments_enabled: true, history_synced_at: null, history_next_at: ctx.now, history_idle_polls: 0, history_requested_at: null } : { comments_enabled: false, history_next_at: null })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .execute();
    ctx.audit({ connection_id: input.connectionId, enabled: input.enabled });
    return { enabled: input.enabled };
  },
});

// Asks for a draft of the thread's last customer message: a row requested (no text) and the event the draft queue takes, with ids only. At most one
// draft is in play per thread, so asking again returns the one that is unless retry=true replaces an existing live draft for the same message.
// Nothing is asked of a thread whose last message is not a customer's.
async function openDraft(
  ctx: CommandContext,
  conversation: ConversationRow,
  source: 'auto' | 'asked',
  requestedBy: string | null,
  options?: { retry?: boolean | undefined; activeMs?: number | undefined; elapsedMs?: number | undefined },
): Promise<{ draftId: string; queued: boolean }> {
  const last = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message')
    .select(['direction', 'platform_removed_at'])
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', conversation.id)
    .where('is_auto_reply', '=', false)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!last || last.direction !== 'in' || last.platform_removed_at) throw new DomainError('DRAFT_NOT_NEEDED', 409, 'Chưa có tin nhắn mới của khách để soạn câu trả lời');
  // A draft nobody can send is not made: the channel does not take replies here, or the platform's reply window has closed.
  const connection = await connectionOf(ctx, conversation.channel_connection_id);
  const rules = connection ? conversationRules(connection.provider) : null;
  if (conversation.kind === 'lead' || !rules || !rules.kinds.includes(conversation.kind) || connection?.provider === BIO_INQUIRY_PROVIDER || connection?.provider === WEB_INQUIRY_PROVIDER || (conversation.external_thread_id.startsWith('private:') && conversation.last_inbound_at === null)) {
    throw new DomainError('REPLY_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ trả lời tại đây');
  }
  if (connection && isReplyWindowClosed(connection.provider, conversation.kind, conversation.external_thread_id, conversation.reply_window_until, conversation.last_inbound_at, ctx.now.getTime())) {
    throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá thời gian nền tảng cho phép trả lời cuộc trò chuyện này');
  }
  // Nor for a Telegram Business thread nobody may answer (its account is stopped, not allowed, read-only or has no window): no model call is spent on it.
  const businessBlock = connection ? await businessReplyBlock(ctx, conversation.channel_connection_id, connection.provider, conversation.external_thread_id, conversation.reply_window_until, ctx.now.getTime()) : null;
  if (businessBlock) throw businessBlockError(businessBlock);
  const open = await ctx.trx
    .selectFrom('ludy_kernel.conversation_draft')
    .select(['id', 'basis_seq', 'state', 'created_at', 'written_at'])
    .where('org_id', '=', ctx.orgId)
    .where('conversation_id', '=', conversation.id)
    .where('state', 'in', ['requested', 'live'])
    .forUpdate()
    .executeTakeFirst();
  let isRetry = false;
  let retriedDraftId: string | null = null;
  if (open && open.basis_seq === conversation.last_seq) {
    if (!options?.retry || open.state !== 'live') return { draftId: open.id, queued: false };
    const fallbackElapsed = Math.max(0, Math.min(CONVERSATION_REPLY_ELAPSED_MS_MAX, ctx.now.getTime() - (open.written_at ?? open.created_at).getTime()));
    const timing = clampReplyTiming({ activeMs: options.activeMs, elapsedMs: options.elapsedMs ?? fallbackElapsed });
    await ctx.trx
      .updateTable('ludy_kernel.conversation_draft')
      .set({
        state: 'discarded',
        discard_reason: 'retried',
        body: null,
        active_ms: timing.activeMs,
        elapsed_ms: timing.elapsedMs,
        decided_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', open.id)
      .execute();
    isRetry = true;
    retriedDraftId = open.id;
  } else if (open) {
    await ctx.trx.updateTable('ludy_kernel.conversation_draft').set({ state: 'stale', body: null, decided_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', open.id).execute();
  }
  if (!isRetry && source === 'asked') {
    const priorWritten = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', conversation.id)
      .where('basis_seq', '=', conversation.last_seq)
      .where('written_at', 'is not', null)
      .limit(1)
      .executeTakeFirst();
    if (priorWritten) isRetry = true;
  }
  const row = await ctx.trx
    .insertInto('ludy_kernel.conversation_draft')
    .values({
      org_id: ctx.orgId,
      conversation_id: conversation.id,
      channel_connection_id: conversation.channel_connection_id,
      kind: conversation.kind,
      basis_seq: conversation.last_seq,
      source,
      requested_by: requestedBy,
      is_retry: isRetry,
      created_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.emit(DRAFT_QUEUED, { draftId: row.id, conversationId: conversation.id });
  ctx.audit({
    conversation_id: conversation.id,
    draft_id: row.id,
    source,
    basis_seq: conversation.last_seq,
    ...(isRetry ? { is_retry: true } : {}),
    ...(retriedDraftId ? { retried_draft_id: retriedDraftId } : {}),
  });
  return { draftId: row.id, queued: true };
}

// "Vy soạn": a member asks for a draft of the thread's last customer message. R2 and external like a reply: the call it leads to reaches the AI
// endpoint. The member who may not read the thread finds none (row-level security).
export const conversationDraftRequest: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.draft_request',
  input: zConversationDraftRequest,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ draftId: string; queued: boolean }> => {
    const me = requireUser(ctx);
    const conversation = await lockConversation(ctx, input.conversationId);
    await requireConversationWriteAccess(ctx, conversation.kind, conversation.channel_connection_id);
    return openDraft(ctx, conversation, 'asked', me, { retry: input.retry, activeMs: input.activeMs, elapsedMs: input.elapsedMs });
  },
});

// The relay's own request, for a new conversation (ludy_kernel.conversation_draft_due lists them): the same as a member's, unless the org turned
// drafting off or the thread is no longer new.
export const conversationDraftEnqueue = defineCommand({
  name: 'kernel.conversation.draft_enqueue',
  input: zConversationDraftEnqueue,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ draftId: string | null; queued: boolean }> => {
    requireSystem(ctx);
    const conversation = (await ctx.trx.selectFrom('ludy_kernel.conversation').select(CONVERSATION_COLUMNS).where('org_id', '=', ctx.orgId).where('id', '=', input.conversationId).forUpdate().executeTakeFirst()) as ConversationRow | undefined;
    if (!conversation || conversation.status !== 'new' || !(await autoDraftOf(ctx))) return { draftId: null, queued: false };
    if (conversation.kind === 'email' && conversation.campaign_id !== null) {
      const suppressPending = await sql<{ found: number }>`
        SELECT 1 AS found
        FROM ludy_kernel.proposal
        WHERE org_id = ${ctx.orgId}::uuid
          AND command = 'email.reply.suppress_approved'
          AND status IN ('pending', 'approved', 'executed')
          AND payload ->> 'conversationId' = ${conversation.id}
        LIMIT 1`.execute(ctx.trx);
      if (suppressPending.rows.length > 0) return { draftId: null, queued: false };
    }
    try {
      return await openDraft(ctx, conversation, 'auto', null);
    } catch (error) {
      if (error instanceof DomainError && ['DRAFT_NOT_NEEDED', 'REPLY_NOT_SUPPORTED', 'REPLY_WINDOW_CLOSED', 'BUSINESS_ACCOUNT_STOPPED', 'BUSINESS_ACCOUNT_READ_ONLY'].includes(error.code)) return { draftId: null, queued: false };
      throw error;
    }
  },
});

export interface DraftSource {
  conversationId: string;
  provider: string;
  // The most characters the channel takes in one reply.
  maxChars: number;
  customerName: string | null;
  orgName: string | null;
  // The end of the thread, oldest first: customer text (tainted) and the business's own.
  messages: Array<{ from: 'customer' | 'business'; text: string }>;
  // The org's saved replies that answer the customer's last message, best first.
  savedReplies: Array<{ title: string; body: string }>;
  // Optional read-only original post context for comment threads (#13677), treated as untrusted by ConversationWriter.
  postContext?: ConversationPostContext | null;
}

// What the draft job reads for a requested draft: the end of its thread and the saved replies that fit. Null when there is nothing to draft (the draft was
// decided, the thread went, its channel is not active, or a newer message made it stale), so a job that outlived its row stops. System only.
export const conversationDraftSource = defineQuery({
  name: 'kernel.conversation.draft_source',
  input: zConversationDraftSource,
  access: 'system',
  handler: async (ctx, input): Promise<DraftSource | null> => {
    const draft = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select(['conversation_id', 'channel_connection_id', 'basis_seq', 'state', 'source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.draftId)
      .executeTakeFirst();
    if (!draft || draft.state !== 'requested') return null;
    if (draft.source === 'auto') {
      const suppressPending = await sql<{ found: number }>`
        SELECT 1 AS found
        FROM ludy_kernel.proposal
        WHERE org_id = ${ctx.orgId}::uuid
          AND command = 'email.reply.suppress_approved'
          AND status IN ('pending', 'approved', 'executed')
          AND payload ->> 'conversationId' = ${draft.conversation_id}
        LIMIT 1`.execute(ctx.trx);
      if (suppressPending.rows.length > 0) return null;
    }
    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation as c')
      .leftJoin('ludy_kernel.conversation_identity as i', (join) => join.onRef('i.org_id', '=', 'c.org_id').onRef('i.id', '=', 'c.identity_id'))
      .select(['c.last_seq', 'c.kind', 'c.external_post_id', 'i.display_name as customer_name'])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', draft.conversation_id)
      .executeTakeFirst();
    const connection = await connectionOf(ctx, draft.channel_connection_id);
    if (!conversation || conversation.last_seq !== draft.basis_seq || !connection || connection.status !== 'active') return null;
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['direction', 'body', 'platform_removed_at', 'seq'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', draft.conversation_id)
      .where('seq', '<=', draft.basis_seq)
      .orderBy('seq', 'desc')
      .limit(CONVERSATION_DRAFT_MESSAGES)
      .execute();
    const messages = rows
      .filter((m) => !m.platform_removed_at && m.body.trim() !== '')
      .reverse()
      .map((m) => ({ from: m.direction === 'in' ? ('customer' as const) : ('business' as const), text: m.body }));
    const lastCustomer = [...messages].reverse().find((m) => m.from === 'customer');
    const rules = conversationRules(connection.provider);
    const channelMax =
      connection.provider === 'instagram' && conversation.kind === 'direct'
        ? CONVERSATION_INSTAGRAM_DIRECT_MAX
        : (rules?.replyMax ?? CONVERSATION_DRAFT_MAX);
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', ctx.orgId).executeTakeFirst();
    const matched = lastCustomer ? matchSavedReplies(lastCustomer.text, await savedRepliesOf(ctx), 5) : [];
    const postContext = await loadConversationPostContext(ctx, {
      kind: conversation.kind,
      provider: connection.provider,
      channelConnectionId: draft.channel_connection_id,
      postId: conversation.external_post_id,
    });
    return {
      conversationId: draft.conversation_id,
      provider: connection.provider,
      maxChars: Math.min(channelMax, CONVERSATION_DRAFT_MAX),
      customerName: conversation.customer_name,
      orgName: tenant?.name ?? null,
      messages,
      savedReplies: matched.map((r) => ({ title: r.title, body: r.body })),
      ...(postContext !== null ? { postContext } : {}),
    };
  },
});

// The job's answer: Vy's text (the draft goes live, always tainted) or none (the model gave nothing usable, was refused or failed: the draft is
// discarded, and the thread is not drafted again for that message). A draft whose thread got a newer message meanwhile is stale and keeps no text.
export const conversationDraftRecord: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.draft_record',
  input: zConversationDraftRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_draft', id: input.draftId }),
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    requireSystem(ctx);
    const draft = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select(['conversation_id', 'basis_seq', 'state'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.draftId)
      .forUpdate()
      .executeTakeFirst();
    if (!draft || draft.state !== 'requested') return { recorded: false };
    const conversation = await ctx.trx.selectFrom('ludy_kernel.conversation').select('last_seq').where('org_id', '=', ctx.orgId).where('id', '=', draft.conversation_id).executeTakeFirst();
    const current = conversation !== undefined && conversation.last_seq === draft.basis_seq;
    if (input.outcome === 'written' && current) {
      await ctx.trx.updateTable('ludy_kernel.conversation_draft').set({ state: 'live', body: input.body, written_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', input.draftId).execute();
      ctx.audit({ draft_id: input.draftId, outcome: 'written', length: input.body.length });
      return { recorded: true };
    }
    await ctx.trx
      .updateTable('ludy_kernel.conversation_draft')
      .set({
        state: input.outcome === 'written' ? 'stale' : 'discarded',
        ...(input.outcome === 'none' ? { discard_reason: 'system_none' as const } : {}),
        body: null,
        decided_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.draftId)
      .execute();
    ctx.audit({ draft_id: input.draftId, outcome: input.outcome === 'written' ? 'stale' : 'none', ...(input.outcome === 'none' ? { code: input.code } : {}) });
    return { recorded: true };
  },
});

// A member sets a draft aside: a draft that is live or still asked for is discarded and its text dropped. A draft already decided is left as it is.
export const conversationDraftDiscard: CommandDef<any, any> = defineCommand({
  name: 'kernel.conversation.draft_discard',
  input: zConversationDraftDiscard,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation_draft', id: input.draftId }),
  handler: async (ctx, input): Promise<{ discarded: boolean }> => {
    requireUser(ctx);
    const draft = await ctx.trx
      .selectFrom('ludy_kernel.conversation_draft')
      .select(['state', 'kind', 'channel_connection_id', 'created_at', 'written_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.draftId)
      .forUpdate()
      .executeTakeFirst();
    if (!draft) throw new DomainError('DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp này');
    await requireConversationWriteAccess(ctx, draft.kind, draft.channel_connection_id);
    if (draft.state !== 'live' && draft.state !== 'requested') return { discarded: false };
    const fallbackElapsed =
      draft.state === 'live'
        ? Math.max(0, Math.min(CONVERSATION_REPLY_ELAPSED_MS_MAX, ctx.now.getTime() - (draft.written_at ?? draft.created_at).getTime()))
        : undefined;
    const timing = clampReplyTiming({ activeMs: input.activeMs, elapsedMs: input.elapsedMs ?? fallbackElapsed });
    await ctx.trx
      .updateTable('ludy_kernel.conversation_draft')
      .set({
        state: 'discarded',
        discard_reason: 'dismissed',
        body: null,
        active_ms: timing.activeMs,
        elapsed_ms: timing.elapsedMs,
        decided_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.draftId)
      .execute();
    ctx.audit({ draft_id: input.draftId, discard_reason: 'dismissed' });
    return { discarded: true };
  },
});


export const flowConversationAssign = defineCommand({
  name: 'kernel.flow.assign_conversation',
  input: z.strictObject({
    actingUserId: zId,
    flowId: zId,
    flowRunId: zId,
    conversationId: zId,
    assigneeUserId: zId.nullable(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ conversationId: string }> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin', 'member']);
    const conversation = await lockConversation(ctx, input.conversationId);
    if (!(await mayAssign(ctx, conversation, input.actingUserId))) {
      throw new DomainError('FORBIDDEN', 403, 'Người kích hoạt quy trình không có quyền thao tác trên hội thoại này');
    }
    if (input.assigneeUserId && !(await mayAssign(ctx, conversation, input.assigneeUserId))) {
      throw new DomainError('ASSIGNEE_NOT_ALLOWED', 422, 'Người này không xử lý được hội thoại này');
    }
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        assignee_user_id: input.assigneeUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();
    ctx.audit({
      conversation_id: conversation.id,
      assigned: input.assigneeUserId !== null,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    return { conversationId: conversation.id };
  },
});

export const flowConversationAddNote = defineCommand({
  name: 'kernel.flow.add_conversation_note',
  input: z.strictObject({
    actingUserId: zId,
    flowId: zId,
    flowRunId: zId,
    conversationId: zId,
    body: z.string().trim().min(1).max(2000),
    tainted: z.boolean(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ noteId: string }> => {
    await assertAutomationActor(ctx, input.actingUserId, ['owner', 'admin', 'member']);
    const conversation = await lockConversation(ctx, input.conversationId);
    if (!(await mayAssign(ctx, conversation, input.actingUserId))) {
      throw new DomainError('FORBIDDEN', 403, 'Người kích hoạt quy trình không có quyền thao tác trên hội thoại này');
    }
    const note = await ctx.trx
      .insertInto('ludy_kernel.conversation_note')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        author_user_id: input.actingUserId,
        body: input.body,
        tainted: input.tainted,
        mentioned_user_ids: [],
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    ctx.audit({
      conversation_id: conversation.id,
      note_id: note.id,
      length: input.body.length,
      tainted: input.tainted,
      flowId: input.flowId,
      flowRunId: input.flowRunId,
      actingUserId: input.actingUserId,
    });
    return { noteId: note.id };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and keeps the kernel's command union under the TS2590 limit (#3139 added one more member).
export interface OutboundMediaContext {
  conversationId: string;
  channelConnectionId: string;
  kind: ConversationKind;
  provider: string;
  pendingCount: number;
}

// Verifies the caller may upload an outbound attachment for this conversation (#13812) and returns provider/kind metadata.
export const conversationOutboundMediaContext = defineQuery({
  name: 'kernel.conversation.outbound_media_context',
  input: z.strictObject({ conversationId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<OutboundMediaContext> => {
    const me = requireUser(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'channel_connection_id', 'kind', 'external_thread_id', 'last_inbound_at', 'reply_window_until'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!row) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện');
    await requireConversationWriteAccess(ctx, row.kind as ConversationKind, row.channel_connection_id);
    const connection = await connectionOf(ctx, row.channel_connection_id);
    if (!connection || connection.status !== 'active') {
      throw new DomainError('CHANNEL_NOT_ACTIVE', 409, 'Kênh này không còn hoạt động, hãy kết nối lại');
    }
    if (row.kind === 'lead' || (row.external_thread_id.startsWith('private:') && row.last_inbound_at === null)) {
      throw new DomainError('ATTACHMENTS_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ gửi ảnh, PDF hoặc video');
    }
    const rules = conversationOutboundMediaRules(connection.provider, row.kind as ConversationKind);
    if (!rules.supported) {
      throw new DomainError('ATTACHMENTS_NOT_SUPPORTED', 409, 'Kênh này chưa hỗ trợ gửi ảnh, PDF hoặc video');
    }
    const now = new Date();
    if (isReplyWindowClosed(connection.provider, row.kind as ConversationKind, row.external_thread_id, row.reply_window_until, row.last_inbound_at, now.getTime())) {
      throw new DomainError('REPLY_WINDOW_CLOSED', 409, 'Đã quá thời gian nền tảng cho phép trả lời cuộc trò chuyện này');
    }
    const { rows: countRows } = await sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_kernel.conversation_outbound_staging
      WHERE org_id = ${ctx.orgId}::uuid
        AND conversation_id = ${row.id}::uuid
        AND uploaded_by = ${me}::uuid
        AND claimed_message_id IS NULL
        AND expires_at > ${now}`.execute(ctx.trx);
    return {
      conversationId: row.id,
      channelConnectionId: row.channel_connection_id,
      kind: row.kind as ConversationKind,
      provider: connection.provider,
      pendingCount: Number(countRows[0]?.n ?? 0),
    };
  },
});

const zOutboundStagingInsert = z.strictObject({
  conversationId: zId,
  channelConnectionId: zId,
  kind: z.enum(['comment_thread', 'direct', 'email']),
  mediaKind: z.enum(CONVERSATION_OUTBOUND_MEDIA_KINDS),
  fileName: z.string().trim().min(1).max(255).nullable(),
  storageKey: z.string().regex(/^conversation\/[0-9a-f-]{36}\/[0-9a-f]{64}$/),
  generation: z.string().min(1).max(1030),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  contentType: z.enum(CONVERSATION_OUTBOUND_TYPES),
  sizeBytes: z.number().int().min(1).max(CONVERSATION_VIDEO_MAX_BYTES),
  width: z.number().int().min(1).max(100_000).nullable(),
  height: z.number().int().min(1).max(100_000).nullable(),
  storageReservationId: zId.optional(),
});

// Records a verified staged outbound upload inside sealed user context via SECURITY DEFINER helper (raw INSERT stays revoked).
export const conversationOutboundStagingInsert = defineCommand({
  name: 'kernel.conversation.outbound_staging_insert',
  input: zOutboundStagingInsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    await requireConversationWriteAccess(ctx, input.kind, input.channelConnectionId);
    let id: string | undefined;
    try {
      const { rows } = await sql<{ id: string }>`
        SELECT ludy_kernel.conversation_outbound_staging_insert(
          ${input.conversationId}::uuid,
          ${input.channelConnectionId}::uuid,
          ${input.kind},
          ${input.mediaKind},
          ${input.fileName},
          ${input.storageKey},
          ${input.generation},
          ${input.sha256},
          ${input.contentType},
          ${input.sizeBytes}::int,
          ${input.width}::int,
          ${input.height}::int
        ) AS id`.execute(ctx.trx);
      id = rows[0]?.id;
    } catch (error) {
      const pgCode = (error as { code?: string } | null)?.code;
      if (pgCode === '54000') throw new DomainError('RATE_LIMITED', 429, 'Bạn đang có quá nhiều tệp chờ gửi trong hội thoại này');
      if (pgCode === 'P0002') throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện');
      if (pgCode === '42501') throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
      if (pgCode === '22023') throw new DomainError('VALIDATION', 422, 'Thông tin tệp đính kèm không hợp lệ');
      throw error;
    }
    if (!id) throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện');
    let reservationReleased: boolean | undefined;
    if (input.storageReservationId !== undefined) {
      reservationReleased = await releaseOrgStorageReservationById(
        ctx.trx,
        ctx.orgId,
        input.storageReservationId.toLowerCase(),
        input.sizeBytes,
      );
    }
    ctx.audit({
      conversation_id: input.conversationId,
      attachment_id: id,
      media_kind: input.mediaKind,
      size_bytes: input.sizeBytes,
      ...(reservationReleased === undefined ? {} : { reservation_released: reservationReleased }),
    });
    return { id };
  },
});

export const conversationOutboundStagingGet = defineQuery({
  name: 'kernel.conversation.outbound_staging_get',
  input: z.strictObject({ conversationId: zId, attachmentId: zId }),
  access: WRITERS,
  handler: async (ctx, input): Promise<{ id: string } | null> => {
    const me = requireUser(ctx);
    const { rows } = await sql<{ id: string; channel_connection_id: string; kind: string }>`
      SELECT id, channel_connection_id, kind
      FROM ludy_kernel.conversation_outbound_staging
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.attachmentId}::uuid
        AND conversation_id = ${input.conversationId}::uuid
        AND uploaded_by = ${me}::uuid
        AND claimed_message_id IS NULL`.execute(ctx.trx);
    const row = rows[0];
    if (!row) return null;
    await requireConversationWriteAccess(ctx, row.kind as ConversationKind, row.channel_connection_id);
    return { id: row.id };
  },
});

export const conversationOutboundStagingDelete = defineCommand({
  name: 'kernel.conversation.outbound_staging_delete',
  input: z.strictObject({ conversationId: zId, attachmentId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    requireUser(ctx);
    try {
      const { rows } = await sql<{ deleted: boolean }>`
        SELECT ludy_kernel.conversation_outbound_staging_delete(
          ${input.conversationId}::uuid,
          ${input.attachmentId}::uuid
        ) AS deleted`.execute(ctx.trx);
      return { deleted: Boolean(rows[0]?.deleted) };
    } catch (error) {
      const pgCode = (error as { code?: string } | null)?.code;
      if (pgCode === '42501') throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên hội thoại này');
      throw error;
    }
  },
});

export function buildConversationCommands(options: ConversationQuotaOptions = {}): CommandDef<any, any>[] {
  const hasCustomBudget = options.youtubeOrgDailyBudget !== undefined;
  return [
    conversationAddressIssue,
    conversationBioInquiryIngest,
    conversationWebInquiryIngest,
    conversationWebChatIngest,
    conversationLandingPageLeadIngest,
    conversationEmailIngest,
    conversationIngest,
    conversationLeadIngest,
    conversationMerge,
    hasCustomBudget ? conversationReplyCommand(options) : conversationReply,
    conversationReplyPrivately,
    hasCustomBudget ? conversationReplyBeginCommand(options) : conversationReplyBegin,
    conversationReplyRecord,
    hasCustomBudget ? conversationReplySettleCommand(options) : conversationReplySettle,
    hasCustomBudget ? conversationHideCommand(options) : conversationHide,
    hasCustomBudget ? conversationHideBeginCommand(options) : conversationHideBegin,
    conversationHideRecord,
    conversationHideStale,
    conversationAssign,
    flowConversationAssign,
    conversationResolve,
    conversationReopen,
    conversationBulkResolve,
    conversationBulkAssign,
    conversationNoteAdd,
    flowConversationAddNote,
    conversationLinkContact,
    conversationFollowUp,
    conversationTaskTitleAudit,
    conversationSetIntent,
    conversationMarkRead,
    conversationComposing,
    conversationSetAvailability,
    conversationSandboxComment,
    conversationRetentionSet,
    conversationPersonalDataFind,
    conversationEraseContact,
    conversationPurgeExpired,
    conversationEraseConnection,
    conversationEraseChannel,
    hasCustomBudget ? conversationHistoryBeginCommand(options) : conversationHistoryBegin,
    hasCustomBudget ? conversationHistoryRecordCommand(options) : conversationHistoryRecord,
    conversationProfileBegin,
    conversationProfileApply,
    conversationSyncRequest,
    conversationAttachmentRequest,
    conversationAttachmentRecord,
    conversationOutboundStagingInsert,
    conversationOutboundStagingDelete,
    conversationAttachmentAiRequest,
    conversationAttachmentAiEnqueue,
    conversationAttachmentAiBegin,
    conversationAttachmentAiRecord,
    conversationSavedReplyCreate,
    conversationSavedReplyUpdate,
    conversationSavedReplyDelete,
    conversationAutoDraftSet,
    conversationAutoAttachmentAiSet,
    conversationAwayReplySet,
    conversationAwayReplyApprove,
    conversationAwayReplyEnqueue,
    conversationYoutubeCommentsSet,
    conversationDraftRequest,
    conversationDraftEnqueue,
    conversationDraftRecord,
    conversationDraftDiscard,
    ...conversationRoutingCommands,
    ...conversationFaqCommands,
    ...(options.publicOrigin !== undefined ? buildConversationCommentCommands({ publicOrigin: options.publicOrigin }) : conversationCommentCommands),
    ...webChatCommands,
  ];
}
export const conversationCommands = buildConversationCommands();

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and keeps packages/kernel tsconfig.dts.json under the tsc RSS cap.
export function buildConversationQueries(options: ConversationQuotaOptions & { now?: (() => Date) | undefined } = {}): QueryDef<any, any>[] {
  const youtubeComments = options.now !== undefined || options.youtubeOrgDailyBudget !== undefined
    ? conversationYoutubeCommentsQuery(options)
    : conversationYoutubeComments;
  return [
    conversationTasks,
    conversationTaskTitleSource,
    conversationList,
    conversationAvatars,
    conversationIntentSource,
    conversationContactCandidates,
    conversationAvailability,
    conversationToday,
    conversationCounts,
    conversationInboxFacets,
    conversationPostCounts,
    conversationGet,
    conversationLeadExists,
    conversationRetention,
    conversationChannelCounts,
    conversationAttachmentSource,
    conversationAttachmentGet,
    conversationOutboundMediaContext,
    conversationOutboundStagingGet,
    conversationSavedReplyList,
    conversationAutoDraft,
    conversationAutoAttachmentAi,
    conversationAwayReply,
    youtubeComments,
    conversationDraftSource,
    conversationDraftOutcomes,
    ...conversationRoutingQueries,
    ...conversationFaqQueries,
    ...conversationCommentQueries,
    ...webChatQueries,
  ];
}
export const conversationQueries = buildConversationQueries();
