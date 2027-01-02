// SPDX-License-Identifier: AGPL-3.0-only
// The conversation core's worker side (issue #2303, plan docs/plan/conversations.md sections 6.1 and 7), run as the system.
//
// Intake. A platform's signed notice is parked by the public webhook (or, for the sandbox, by the API) in
// ludy_kernel.conversation_inbound_pending, which holds the body only until it is stored: the worker claims notices under a
// lease, parses each with its provider's parser, finds the connections the platform's own account id names (the org comes
// from the stored connection, never from the notice) and runs kernel.conversation.ingest for each, then deletes the notice.
// A body is personal data of a third party, so it is never logged, never put in a job and never kept past its storing; a
// notice that cannot be parsed or stored is dropped, with its provider and size logged, not its text.
//
// Sending. A reply or a hide is begun (the call row is committed as started), made with the credential the API sealed, and
// recorded. A reply is never repeated after an unclear answer (no platform send call has an idempotency key); a hide is
// idempotent, so its job may repeat it.
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ConversationNoticeError,
  isZaloBroadcastStopText,
  parseFacebookNotices,
  parseInstagramNotices,
  TELEGRAM_HOOK_KEY_INFO,
  parseSandboxNotice,
  parseWhatsAppNotices,
  parseTelegramChatNotice,
  parseThreadsNotices,
  parseTikTokShopConversationNotice,
  parseZaloNotice,
  parseZaloShareInfoEvent,
  parseZaloUnfollowEvent,
  type ConversationAdapter,
  type ConversationLeadResult,
  type ConversationNotice,
  type OutboundConversationAttachment,
} from '@ludy/channel';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  ATTRIBUTION_CLICK_ID_KINDS,
  BIO_INQUIRY_PROVIDER,
  WEB_INQUIRY_PROVIDER,
  LANDING_PAGE_CHECKOUT_PROVIDER,
  LANDING_PAGE_PROVIDER,
  SELF_SERVICE_ORDER_WAKE_TYPE,
  WEB_CHAT_PROVIDER,
  conversationAttachmentMaxBytes,
  sanitizePublicUtmPayload,
  sanitizeReferralCode,
  zConversationBioInquiryIngest,
  zConversationWebInquiryIngest,
  zConversationLandingPageLeadIngest,
  zConversationWebChatIngest,
  zId,
  type ConversationLeadIngested,
} from '@ludy/kernel-contract';
import type { ExtractClient } from '@ludy/extract-contract';
import { BlobConflictError, DomainError, egressFetch, putFile, readVerified, sha256Hex, type BlobStore, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  AiBudgetExhaustedError,
  ConversationAudioReader,
  TranscriptionError,
  withAiScope,
  type AiMeter,
  type AttachmentSummaryResult,
  type ConversationWriter,
  type ReplyDraftResult,
  type TranscribeConfig,
} from '@ludy/agent';
import { isCommentDmOptOutText, type AttachmentAiSource, type AttachmentSource, type DraftSource, type HideWork, type HistoryWork, type ProfileWork, type ReplyWork, type TelegramChatWork, type UsageLimits, type UsageReserveResult } from '@ludy/kernel';
import type { ConversationAwayReplyEnqueue, ConversationCommentAutoCandidate, ConversationFaqReplyEnqueue } from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';
import type { MediaMeasurer } from './meetings-measure.ts';
import { AVATAR_FETCH_TIMEOUT_MS, AVATAR_RAW_DATA_URL_FIT_BYTES, encodeVerifiedAvatarBytes, fetchChannelAvatarResult, type FetchAvatarDeps } from './channel-avatar-fetch.ts';
import { fetchConversationAttachmentMedia, fetchConversationAttachmentUrl, mediaHostsOf, sniffConversationAttachment, type FetchConversationImageOptions } from './conversation-media.ts';
import type { CrmSelfServiceOrderFinalizeResult } from '@ludy/mod-crm';
import { WAKE_CURRENCIES, wakeEvent } from './mcp-wake-body.ts';
import { opsAlert } from './ops-alert.ts';

const SYSTEM = { type: 'system' as const, component: 'conversations' };
const zBioInquiryNotice = zConversationBioInquiryIngest.extend({
  orgId: zId,
  referralCode: z.string().trim().max(32).nullable().optional(),
});
const zWebInquiryNotice = zConversationWebInquiryIngest.safeExtend({ orgId: zId });
const zWebChatNotice = zConversationWebChatIngest.extend({ orgId: zId });
const zLandingPageNotice = zConversationLandingPageLeadIngest.extend({
  orgId: zId,
  pipelineId: zId.nullable().optional(),
  stageId: zId.nullable().optional(),
  emailSequenceId: zId.nullable().optional(),
  emailConsentTextVersion: z.string().trim().min(1).max(64).nullable().optional(),
  referralCode: z.string().trim().max(32).nullable().optional(),
});
const zLandingPageCheckoutNotice = z.strictObject({
  orgId: zId,
  submissionId: zId,
  pageId: zId,
  pageSlug: z.string().min(1).max(64).optional(),
  orderId: zId,
  partyId: zId,
  placedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
  currency: z.string().trim().min(1).max(16),
  utmSource: z.string().max(80).nullable().optional(),
  utmMedium: z.string().max(80).nullable().optional(),
  utmCampaign: z.string().max(80).nullable().optional(),
  utmContent: z.string().max(80).nullable().optional(),
  utmTerm: z.string().max(80).nullable().optional(),
  referrerHost: z.string().max(253).nullable().optional(),
  clickId: z.string().max(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
  referralCode: z.string().trim().max(32).nullable().optional(),
});

// Fixed RFC 4122 v5 namespace dedicated to self-service landing-page order wake deliveries (#12504).
const SELF_SERVICE_ORDER_WAKE_NAMESPACE = 'b4e9c710-2504-5f2a-9c3d-7e8a1b4f6c20';

export function selfServiceOrderWakeDeliveryId(orderId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(SELF_SERVICE_ORDER_WAKE_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`self-service-order:${orderId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// A notice is claimed for this long; a worker that dies holding it lets it go to the next claim.
export const CONVERSATION_LEASE_SECONDS = 120;
// The notices one pass claims at most.
export const CONVERSATION_CLAIM = 20;

// The providers whose notices the worker can read: each turns a verified notice into events. A provider with no parser here
// has its notices dropped.
type NoticeParser = (body: Uint8Array) => ConversationNotice | readonly ConversationNotice[];
export const NOTICE_PARSERS: Readonly<Record<string, NoticeParser>> = {
  sandbox: parseSandboxNotice,
  // Facebook Page comments (#2307): X-Hub-Signature-256 was checked by the route before the body was parked.
  facebook_page: parseFacebookNotices,
  // Instagram Business comments and direct messages (#2309): X-Hub-Signature-256 was checked by the route before the body was parked.
  instagram: parseInstagramNotices,
  // Zalo OA (#2304): its signature was checked by the route before the body was parked.
  zalo_oa: parseZaloNotice,
  // WhatsApp Business (#3131): X-Hub-Signature-256 was checked by the route before the body was parked.
  whatsapp: parseWhatsAppNotices,
  // Telegram bot chats (#3132): the hook and its secret were checked by the route before the update was parked; the notice's account id is the hook.
  telegram_chat: parseTelegramChatNotice,
  // Threads replies (#3133): X-Hub-Signature-256 was checked with the Threads app's secret by the route before the body was parked.
  threads: parseThreadsNotices,
  // TikTok Shop buyer chat (#8186): masked buyer id, text-only messages, optional read-only order reference.
  tiktok_shop: parseTikTokShopConversationNotice,
};

// The intake providers whose notice names a connection's hook rather than a platform account (the hook is an opaque capability, never an org):
// the worker finds the connection by the hook.
const HOOK_PROVIDERS: ReadonlySet<string> = new Set(['telegram_chat']);

export interface ClaimedNotice {
  seq: string;
  provider: string;
  body: Buffer | null;
  attempts: number;
  dropped: boolean;
  // Why a notice was dropped: claimed five times without being finished, or waiting longer than seven days.
  reason: 'poison' | 'expired' | null;
  receivedAt: string | null;
}

export async function claimNotices(workerDb: Db): Promise<ClaimedNotice[]> {
  const { rows } = await sql<{
    seq: string;
    provider: string;
    body: Buffer | null;
    attempts: number;
    dropped: boolean;
    reason: 'poison' | 'expired' | null;
    received_at: string | null;
  }>`
    SELECT
      seq::text AS seq,
      provider,
      body,
      attempts,
      dropped,
      reason,
      CASE
        WHEN received_at IS NOT NULL AND pg_catalog.isfinite(received_at)
          THEN pg_catalog.to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        ELSE NULL
      END AS received_at
    FROM ludy_kernel.conversation_inbound_claim(${CONVERSATION_CLAIM}::int, ${CONVERSATION_LEASE_SECONDS}::int)`.execute(workerDb);
  return rows.map((row) => ({
    seq: row.seq,
    provider: row.provider,
    body: row.body,
    attempts: row.attempts,
    dropped: row.dropped,
    reason: row.reason,
    receivedAt: row.received_at,
  }));
}

const finishNotice = async (workerDb: Db, seq: string): Promise<void> => {
  await sql`SELECT ludy_kernel.conversation_inbound_done(${seq}::bigint)`.execute(workerDb);
};

async function connectionsFor(workerDb: Db, provider: string, accountId: string): Promise<Array<{ orgId: string; connectionId: string }>> {
  const { rows } = HOOK_PROVIDERS.has(provider)
    ? await sql<{ org_id: string; connection_id: string }>`SELECT org_id, connection_id FROM ludy_kernel.conversation_chat_hook_connections(${accountId})`.execute(workerDb)
    : await sql<{ org_id: string; connection_id: string }>`SELECT org_id, connection_id FROM ludy_kernel.conversation_connections_for(${provider}, ${accountId})`.execute(workerDb);
  return rows.map((r) => ({ orgId: r.org_id, connectionId: r.connection_id }));
}

export interface IntakeDeps {
  workerDb: Db;
  runtime: Runtime;
  // For the log only.
  log?: (message: string) => void;
  // Reading back a Telegram Business connection Ludy missed (#3224), and fetching Meta Lead Ads submissions (#8175)
  // with the connected Page's sealed credential. Without it (no credential broker or no adapter in this deployment),
  // those lookups are skipped safely.
  businessLookup?: BusinessLookup | undefined;
  // Optional zero-PII wake delivery enqueue toggle and test hook for immediate coworker wakes (e.g. self-service landing-page orders, #12504).
  // In production worker runs, wakeEnabled stores the delivery row via kernel.mcp.wake.enqueue and mcp-wake-sweep hands it to QUEUES.mcpWake.
  wakeEnabled?: boolean | undefined;
  wakeSend?: ((job: { orgId: string; id: string }) => Promise<unknown>) | null | undefined;
  now?: (() => Date) | undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// A Telegram Business connection Ludy never recorded (#3224). The owner may add the chatbot in Telegram before turning chats on in Ludy; Telegram sent the
// `business_connection` update then, nobody was listening, and it is not sent again. A business message that names a connection the connection's list does not
// hold therefore asks Telegram once with `getBusinessConnection` (the adapter's call: api.telegram.org only, the sealed token opened here and used for that one
// call, never logged), and records an enabled answer exactly as the update would have: as an account nobody has allowed yet (the person's allowing is never
// skipped, and a message that came before it is not kept, plan 4.2 point 9). A disabled, unknown or failed answer records nothing. At most one lookup per
// connection and id in a window, and a few per connection in it, so a flood of messages (or of ids) is not a flood of calls to Telegram; a failure counts as the
// lookup, and one pass makes a few at most. The window is kept in this process: another worker process may ask once more, which is the same bounded cost.
// ---------------------------------------------------------------------------------------------------------------------

// How long an id that was looked up is not looked up again, and how many lookups one connection gets in that time.
export const BUSINESS_LOOKUP_WINDOW_MS = 10 * 60_000;
export const BUSINESS_LOOKUP_PER_CONNECTION = 10;
// The most lookups one intake pass makes: each can wait on the Bot API client's 15-second deadline, so a pass that finds Telegram hanging waits 45 seconds at most, well inside its notices' lease of 120. A notice past this is
// taken as an unknown connection (ignored); the next message of that id looks it up.
export const BUSINESS_LOOKUP_PER_PASS = 3;
// Maximum Meta Lead Ads Graph fetches per intake pass (6 x 10s timeout <= 60s, safely inside the 120s notice lease, #8175).
export const LEAD_FETCH_PER_PASS = 6;
const BUSINESS_LOOKUP_TRACKED = 2000;

export interface BusinessLookup {
  broker: CredentialBroker;
  adapter: (provider: string) => ConversationAdapter | undefined;
  now?: (() => number) | undefined;
  // The ids asked about and when (milliseconds), by `<connection>:<id>`: the window's memory.
  asked?: Map<string, number> | undefined;
}

// Whether a lookup may be made now, and if so, that it has been.
function takeBusinessLookup(deps: BusinessLookup, connectionId: string, id: string): boolean {
  const now = (deps.now ?? Date.now)();
  const asked = (deps.asked ??= new Map());
  for (const [key, at] of asked) {
    if (now - at < BUSINESS_LOOKUP_WINDOW_MS) break;
    asked.delete(key);
  }
  const key = `${connectionId}:${id}`;
  if (asked.has(key)) return false;
  let used = 0;
  for (const key2 of asked.keys()) if (key2.startsWith(`${connectionId}:`)) used++;
  if (used >= BUSINESS_LOOKUP_PER_CONNECTION) return false;
  if (asked.size >= BUSINESS_LOOKUP_TRACKED) asked.delete(asked.keys().next().value as string);
  asked.set(key, now);
  return true;
}

// Looks the connection up and records it. Returns what became of it, a short word for the log: nothing of Telegram's answer, the id or the token is in it.
async function readBackBusinessConnection(deps: IntakeDeps, lookup: BusinessLookup, budget: { left: number }, target: { orgId: string; connectionId: string }, id: string): Promise<string> {
  const options = { actor: SYSTEM, orgId: target.orgId };
  const known = await deps.runtime.query<{ lookup: boolean }>('kernel.channel.telegram_business_known', { connectionId: target.connectionId, id }, options);
  if (!known.lookup) return 'known';
  if (budget.left <= 0) return 'limited';
  if (!takeBusinessLookup(lookup, target.connectionId, id)) return 'limited';
  let opened: Opened;
  try {
    opened = await open({ runtime: deps.runtime, broker: lookup.broker }, target);
  } catch {
    return 'failed:CREDENTIAL_ERROR';
  }
  if (opened.kind === 'refused') return `failed:${opened.code}`;
  const adapter = lookup.adapter('telegram');
  if (!adapter?.businessConnection) return 'failed:NO_ADAPTER';
  budget.left--;
  let answer;
  try {
    answer = await adapter.businessConnection({ secret: opened.secret, businessConnectionId: id });
  } catch {
    return 'failed:ADAPTER_ERROR';
  }
  if (answer.kind === 'failed') return `failed:${answer.code}`;
  // A connection that is off stays ignored, as one Telegram reported off would.
  if (!answer.state.enabled) return 'disabled';
  // A `business_connection` update may have been recorded while Telegram was asked: it is newer than this answer, and the account is no longer unknown.
  const again = await deps.runtime.query<{ lookup: boolean }>('kernel.channel.telegram_business_known', { connectionId: target.connectionId, id }, options);
  if (!again.lookup) return 'known';
  const { userId, name, username, date, updateId, canReply, enabled } = answer.state;
  const recorded = await deps.runtime.execute<{ applied: boolean }>('kernel.channel.telegram_business_record', { connectionId: target.connectionId, account: { id: answer.state.id, userId, name: name ?? null, username: username ?? null, ...(date !== undefined ? { date } : {}), ...(updateId !== undefined ? { updateId } : {}), canReply, enabled } }, options);
  return recorded.applied ? 'recorded' : 'not_recorded';
}

// A refusal of the command itself (the events do not fit its shape, the connection went away) is the notice's own and will
// not change on a retry; concurrency conflicts (`RETRY` 409) and runtime/DB failures are transient and stay on the lease.
const isPermanent = (error: unknown): boolean => error instanceof DomainError && error.status >= 400 && error.status < 500 && error.code !== 'RETRY';

// One pass over the waiting notices: how many were stored, and how many dropped.
export async function runConversationIntake(deps: IntakeDeps): Promise<{ stored: number; dropped: number }> {
  const log = deps.log ?? ((message: string) => console.log(`[conversations] ${message}`));
  const out = { stored: 0, dropped: 0 };
  const lookups = { left: BUSINESS_LOOKUP_PER_PASS };
  const leadFetches = { left: LEAD_FETCH_PER_PASS };
  // The notices the database dropped (poison or too old), by id: a body is personal data, so an alert names ids and counts only.
  const lost: ClaimedNotice[] = [];
  // WhatsApp events the notice's first-seen time cut off (see below), by notice id: counts only (#5188).
  const skewCut: { seq: string; events: number }[] = [];
  for (const notice of await claimNotices(deps.workerDb)) {
    if (notice.dropped || notice.body === null) {
      out.dropped++;
      lost.push(notice);
      if (
        (notice.provider === LANDING_PAGE_PROVIDER || notice.provider === LANDING_PAGE_CHECKOUT_PROVIDER) &&
        notice.body !== null &&
        deps.runtime.installed('social')
      ) {
        try {
          const raw = JSON.parse(notice.body.toString('utf8')) as { orgId?: unknown; submissionId?: unknown };
          const orgId = zId.safeParse(raw.orgId);
          const submissionId = zId.safeParse(raw.submissionId);
          if (orgId.success && submissionId.success) {
            await deps.runtime
              .execute(
                'social.landing_page.submission_link',
                { submissionId: submissionId.data, status: 'failed' },
                { actor: SYSTEM, orgId: orgId.data },
              )
              .catch(() => {});
          }
        } catch {
          // Body already unreadable; nothing to link.
        }
      }
      log(`dropped notice ${notice.seq} (${notice.provider}, ${notice.reason ?? 'unknown'}) after ${notice.attempts} attempt(s)`);
      continue;
    }
    const receivedAt = notice.receivedAt;
    const receivedAtMs = receivedAt !== null ? Date.parse(receivedAt) : Number.NaN;
    if (receivedAt === null || !Number.isFinite(receivedAtMs)) {
      await finishNotice(deps.workerDb, notice.seq);
      out.dropped++;
      log(`dropped notice ${notice.seq} (${notice.provider}): invalid received_at`);
      continue;
    }
    if (notice.provider === BIO_INQUIRY_PROVIDER) {
      let parsedBio: ReturnType<typeof zBioInquiryNotice.safeParse> | null = null;
      try {
        parsedBio = zBioInquiryNotice.safeParse(JSON.parse(notice.body.toString('utf8')));
      } catch {
        parsedBio = null;
      }
      if (!parsedBio?.success) {
        await finishNotice(deps.workerDb, notice.seq);
        out.dropped++;
        log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
        continue;
      }
      const { orgId, referralCode: bioReferralCode, ...inquiry } = parsedBio.data;
      try {
        const done = await deps.runtime.execute<{ stored: number; conversationId?: string | null; partyId?: string | null }>('kernel.conversation.bio_inquiry_ingest', inquiry, { actor: SYSTEM, orgId });
        if (done.conversationId && deps.runtime.installed('social')) {
          await deps.runtime.execute('social.bio.inquiry_link', { inquiryId: inquiry.inquiryId, conversationId: done.conversationId }, { actor: SYSTEM, orgId });
        }
        if (done.partyId && deps.runtime.installed('crm') && (await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) {
          try {
            await deps.runtime.execute(
              'crm.attribution.record',
              {
                partyId: done.partyId,
                sourceKind: 'bio_page',
                sourceRefId: inquiry.pageId,
                utmSource: inquiry.utmSource ?? null,
                utmMedium: inquiry.utmMedium ?? null,
                utmCampaign: inquiry.utmCampaign ?? null,
                utmContent: inquiry.utmContent ?? null,
                referrerHost: inquiry.referrerHost ?? null,
                clickId: inquiry.clickId ?? null,
                clickIdKind: inquiry.clickIdKind ?? null,
                touchedAt: inquiry.consentedAt,
              },
              { actor: SYSTEM, orgId },
            );
          } catch (error) {
            const code = error instanceof DomainError ? error.code : 'ATTRIBUTION_ERROR';
            log(`bio inquiry attribution record failed (${code})`);
          }
          const cleanBioRef = sanitizeReferralCode(bioReferralCode);
          if (cleanBioRef) {
            try {
              await deps.runtime.execute(
                'crm.referral.attribute_party',
                {
                  refereePartyId: done.partyId,
                  referralCode: cleanBioRef,
                  sourceKind: 'bio_page',
                  sourceRefId: inquiry.pageId,
                },
                { actor: SYSTEM, orgId },
              );
            } catch (error) {
              const code = error instanceof DomainError ? error.code : 'REFERRAL_ERROR';
              log(`bio inquiry referral attribution failed (${code})`);
            }
          }
        }
        out.stored += done.stored;
        await finishNotice(deps.workerDb, notice.seq);
      } catch (error) {
        if (isPermanent(error)) {
          log(`a ${notice.provider} notice was refused by ingest (${(error as DomainError).code})`);
          await finishNotice(deps.workerDb, notice.seq);
        }
      }
      continue;
    }
    if (notice.provider === WEB_INQUIRY_PROVIDER) {
      let parsedWebInquiry: ReturnType<typeof zWebInquiryNotice.safeParse> | null = null;
      try {
        parsedWebInquiry = zWebInquiryNotice.safeParse(JSON.parse(notice.body.toString('utf8')));
      } catch {
        parsedWebInquiry = null;
      }
      if (!parsedWebInquiry?.success) {
        await finishNotice(deps.workerDb, notice.seq);
        out.dropped++;
        log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
        continue;
      }
      const { orgId, ...inquiry } = parsedWebInquiry.data;
      try {
        const done = await deps.runtime.execute<{ stored: number; conversationId?: string | null }>(
          'kernel.conversation.web_inquiry_ingest',
          inquiry,
          { actor: SYSTEM, orgId },
        );
        if (done.conversationId && deps.runtime.installed('crm') && (await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) {
          try {
            await deps.runtime.execute(
              'crm.help_center.inquiry_link',
              { inquiryId: inquiry.inquiryId, conversationId: done.conversationId },
              { actor: SYSTEM, orgId },
            );
          } catch (error) {
            if (isPermanent(error)) {
              log(`web inquiry link refused (${(error as DomainError).code})`);
            } else {
              throw error;
            }
          }
        }
        out.stored += done.stored;
        await finishNotice(deps.workerDb, notice.seq);
      } catch (error) {
        if (isPermanent(error)) {
          log(`a ${notice.provider} notice was refused by ingest (${(error as DomainError).code})`);
          await finishNotice(deps.workerDb, notice.seq);
        }
      }
      continue;
    }
    if (notice.provider === WEB_CHAT_PROVIDER) {
      let parsedWebChat: ReturnType<typeof zWebChatNotice.safeParse> | null = null;
      try {
        parsedWebChat = zWebChatNotice.safeParse(JSON.parse(notice.body.toString('utf8')));
      } catch {
        parsedWebChat = null;
      }
      if (!parsedWebChat?.success) {
        await finishNotice(deps.workerDb, notice.seq);
        out.dropped++;
        log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
        continue;
      }
      const { orgId, ...webChatMsg } = parsedWebChat.data;
      try {
        const done = await deps.runtime.execute<{
          stored: number;
          conversationId?: string | null;
          partyId?: string | null;
          createdConversation?: boolean;
        }>(
          'kernel.conversation.web_chat_ingest',
          webChatMsg,
          { actor: SYSTEM, orgId },
        );
        const msgUtm = sanitizePublicUtmPayload(webChatMsg);
        const hasExplicitUtm = Boolean(
          msgUtm.utmSource ||
            msgUtm.utmMedium ||
            msgUtm.utmCampaign ||
            msgUtm.utmContent ||
            (msgUtm.clickId && msgUtm.clickIdKind),
        );
        const shouldRecordWebChatTouch = Boolean(done.createdConversation) || hasExplicitUtm;
        if (done.partyId && shouldRecordWebChatTouch && deps.runtime.installed('crm') && (await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) {
          try {
            await deps.runtime.execute(
              'crm.attribution.record',
              {
                partyId: done.partyId,
                sourceKind: 'web_chat',
                sourceRefId: webChatMsg.widgetId,
                utmSource: msgUtm.utmSource,
                utmMedium: msgUtm.utmMedium,
                utmCampaign: msgUtm.utmCampaign,
                utmContent: msgUtm.utmContent,
                referrerHost: msgUtm.referrerHost,
                clickId: msgUtm.clickId ?? null,
                clickIdKind: msgUtm.clickIdKind ?? null,
                touchedAt: webChatMsg.sentAt,
              },
              { actor: SYSTEM, orgId },
            );
          } catch (error) {
            const code = error instanceof DomainError ? error.code : 'ATTRIBUTION_ERROR';
            log(`web chat attribution record failed (${code})`);
          }
        }
        out.stored += done.stored;
        await finishNotice(deps.workerDb, notice.seq);
      } catch (error) {
        if (isPermanent(error)) {
          log(`a ${notice.provider} notice was refused by ingest (${(error as DomainError).code})`);
          await finishNotice(deps.workerDb, notice.seq);
        }
      }
      continue;
    }
    if (notice.provider === LANDING_PAGE_CHECKOUT_PROVIDER) {
      let parsedCheckout: ReturnType<typeof zLandingPageCheckoutNotice.safeParse> | null = null;
      try {
        parsedCheckout = zLandingPageCheckoutNotice.safeParse(JSON.parse(notice.body.toString('utf8')));
      } catch {
        parsedCheckout = null;
      }
      if (!parsedCheckout?.success) {
        if (deps.runtime.installed('social')) {
          try {
            const raw = JSON.parse(notice.body.toString('utf8')) as { orgId?: unknown; submissionId?: unknown };
            const orgId = zId.safeParse(raw.orgId);
            const submissionId = zId.safeParse(raw.submissionId);
            if (orgId.success && submissionId.success) {
              await deps.runtime
                .execute(
                  'social.landing_page.submission_link',
                  { submissionId: submissionId.data, status: 'failed' },
                  { actor: SYSTEM, orgId: orgId.data },
                )
                .catch(() => {});
            }
          } catch {
            // Unparseable JSON; drop cleanly.
          }
        }
        await finishNotice(deps.workerDb, notice.seq);
        out.dropped++;
        log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
        continue;
      }
      const {
        orgId,
        submissionId,
        pageId,
        pageSlug,
        orderId,
        partyId,
        utmSource,
        utmMedium,
        utmCampaign,
        utmContent,
        referrerHost,
        clickId,
        clickIdKind,
        referralCode: checkoutReferralCode,
      } = parsedCheckout.data;
      const now = deps.now ?? (() => new Date());
      let transientFailed = false;
      try {
        let finalized: CrmSelfServiceOrderFinalizeResult | null = null;
        if (deps.runtime.installed('crm') && (await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) {
          finalized = await deps.runtime.execute<CrmSelfServiceOrderFinalizeResult | null>(
            'crm.sales_order.finalize_self_service',
            {
              orderId,
              pageId,
              pageSlug: pageSlug ?? null,
              utmSource: utmSource ?? null,
              utmMedium: utmMedium ?? null,
              utmCampaign: utmCampaign ?? null,
              utmContent: utmContent ?? null,
              referrerHost: referrerHost ?? null,
              clickId: clickId ?? null,
              clickIdKind: clickIdKind ?? null,
            },
            { actor: SYSTEM, orgId },
          );
          const cleanCheckoutRef = sanitizeReferralCode(checkoutReferralCode);
          if (cleanCheckoutRef) {
            try {
              await deps.runtime.execute(
                'crm.referral.attribute_party',
                {
                  refereePartyId: partyId,
                  referralCode: cleanCheckoutRef,
                  sourceKind: 'landing_page',
                  sourceRefId: pageSlug ?? pageId,
                  salesOrderId: orderId,
                },
                { actor: SYSTEM, orgId },
              );
            } catch (error) {
              const code = error instanceof DomainError ? error.code : 'REFERRAL_ERROR';
              log(`landing page checkout referral attribution failed (${code})`);
              // A passing fault must not lose the referral: keep the notice for the next pass (#12659).
              if (!isPermanent(error)) transientFailed = true;
            }
          }
        }
        if (deps.runtime.installed('social')) {
          await deps.runtime.execute(
            'social.landing_page.submission_link',
            {
              submissionId,
              partyId,
              salesOrderId: orderId,
              status: 'processed',
            },
            { actor: SYSTEM, orgId },
          );
        }
        if (finalized?.wake && (deps.wakeEnabled || deps.wakeSend) && finalized.grants.length > 0) {
          const wake = finalized.wake;
          const wakeCurRaw = wake.currency.trim().toLowerCase();
          const wakeCurrency = (WAKE_CURRENCIES as readonly string[]).includes(wakeCurRaw) ? wakeCurRaw : 'other';
          for (const grantId of finalized.grants) {
            const id = selfServiceOrderWakeDeliveryId(wake.orderId, grantId);
            try {
              const body = wakeEvent({
                id,
                type: SELF_SERVICE_ORDER_WAKE_TYPE,
                created_at: now().toISOString(),
                org: orgId,
                grant: grantId,
                data: {
                  order_id: wake.orderId,
                  page_id: wake.pageId,
                  placed_on: wake.placedOn,
                  amount: wake.amount,
                  currency: wakeCurrency,
                  vip_tier: wake.vipTier,
                },
              });
              const stored = await deps.runtime.execute<{ stored: boolean }>(
                'kernel.mcp.wake.enqueue',
                { id, grantId, type: SELF_SERVICE_ORDER_WAKE_TYPE, body },
                { actor: SYSTEM, orgId },
              );
              if (stored.stored && deps.wakeSend) {
                await deps.wakeSend({ orgId, id }).catch((error: unknown) => {
                  const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';
                  log(`self-service order wake ${id.slice(0, 8)} not handed over (${code}), will retry`);
                });
              }
            } catch (error) {
              const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';
              log(`self-service order wake grant ${grantId.slice(0, 8)} failed (${code})`);
              const isPermanentWakeErr =
                (error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE')) ||
                error instanceof TypeError ||
                error instanceof RangeError;
              if (!isPermanentWakeErr) {
                transientFailed = true;
              }
            }
          }
        }
        if (!transientFailed) {
          out.stored += 1;
          await finishNotice(deps.workerDb, notice.seq);
        }
      } catch (error) {
        if (isPermanent(error)) {
          log(`a ${notice.provider} notice was refused (${(error as DomainError).code})`);
          if (deps.runtime.installed('social')) {
            await deps.runtime
              .execute(
                'social.landing_page.submission_link',
                { submissionId, status: 'failed' },
                { actor: SYSTEM, orgId },
              )
              .catch(() => {});
          }
          await finishNotice(deps.workerDb, notice.seq);
        }
      }
      continue;
    }
    if (notice.provider === LANDING_PAGE_PROVIDER) {
      let parsedLp: ReturnType<typeof zLandingPageNotice.safeParse> | null = null;
      try {
        parsedLp = zLandingPageNotice.safeParse(JSON.parse(notice.body.toString('utf8')));
      } catch {
        parsedLp = null;
      }
      if (!parsedLp?.success) {
        if (deps.runtime.installed('social')) {
          try {
            const raw = JSON.parse(notice.body.toString('utf8')) as { orgId?: unknown; submissionId?: unknown };
            const orgId = zId.safeParse(raw.orgId);
            const submissionId = zId.safeParse(raw.submissionId);
            if (orgId.success && submissionId.success) {
              await deps.runtime
                .execute(
                  'social.landing_page.submission_link',
                  { submissionId: submissionId.data, status: 'failed' },
                  { actor: SYSTEM, orgId: orgId.data },
                )
                .catch(() => {});
            }
          } catch {
            // Unparseable JSON; drop notice cleanly.
          }
        }
        await finishNotice(deps.workerDb, notice.seq);
        out.dropped++;
        log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
        continue;
      }
      const { orgId, pipelineId, stageId, emailSequenceId, emailConsentTextVersion, referralCode: lpReferralCode, ...leadInput } = parsedLp.data;
      let failed = false;
      let crmFailedPermanent = false;
      try {
        const done = await deps.runtime.execute<ConversationLeadIngested>(
          'kernel.conversation.landing_page_lead_ingest',
          leadInput,
          { actor: SYSTEM, orgId },
        );
        out.stored += done.stored;
        let dealId: string | null = null;
        if (done.conversationId && done.partyId && deps.runtime.installed('crm') && (await deps.runtime.appOn(orgId, 'crm', { fresh: true }))) {
          // Landing-page lead conversations are always `sender_unverified = true`. Hold click IDs out
          // of canonical party attribution when matching an existing contact (or replaying a duplicate)
          // so an unauthenticated caller cannot overwrite a victim's ad click ID (#13167).
          const canRecordClickId = done.stored > 0 && done.partyCreated;
          try {
            await deps.runtime.execute(
              'crm.attribution.record',
              {
                partyId: done.partyId,
                sourceKind: 'landing_page',
                sourceRefId: leadInput.slug,
                utmSource: leadInput.utmSource ?? null,
                utmMedium: leadInput.utmMedium ?? null,
                utmCampaign: leadInput.utmCampaign ?? null,
                utmContent: leadInput.utmContent ?? null,
                referrerHost: leadInput.referrerHost ?? null,
                clickId: canRecordClickId ? (leadInput.clickId ?? null) : null,
                clickIdKind: canRecordClickId ? (leadInput.clickIdKind ?? null) : null,
                touchedAt: leadInput.consentedAt,
              },
              { actor: SYSTEM, orgId },
            );
          } catch (error) {
            const code = error instanceof DomainError ? error.code : 'ATTRIBUTION_ERROR';
            log(`landing page attribution record failed (${code})`);
          }
          try {
            const deal = await deps.runtime.execute<{ dealId: string; created: boolean }>(
              'crm.deal.create_from_lead',
              {
                conversationId: done.conversationId,
                partyId: done.partyId,
                formName: done.formName ?? leadInput.pageTitle,
                pipelineId: pipelineId ?? null,
                stageId: stageId ?? null,
                sourceTag: leadInput.sourceTag ?? null,
              },
              { actor: SYSTEM, orgId },
            );
            dealId = deal.dealId;
          } catch (error) {
            const code = error instanceof DomainError ? error.code : 'DEAL_ERROR';
            log(`landing page deal creation failed (${code})`);
            if (isPermanent(error)) {
              crmFailedPermanent = true;
            } else {
              failed = true;
            }
          }
          const cleanLpRef = sanitizeReferralCode(lpReferralCode);
          if (cleanLpRef) {
            try {
              await deps.runtime.execute(
                'crm.referral.attribute_party',
                {
                  refereePartyId: done.partyId,
                  referralCode: cleanLpRef,
                  sourceKind: 'landing_page',
                  sourceRefId: leadInput.slug,
                  dealId,
                },
                { actor: SYSTEM, orgId },
              );
            } catch (error) {
              const code = error instanceof DomainError ? error.code : 'REFERRAL_ERROR';
              log(`landing page referral attribution failed (${code})`);
            }
          }
        }
        let alreadyLinkedEnrollmentId: string | null = null;
        if (!failed && deps.runtime.installed('social')) {
          const initialLink = await deps.runtime.execute<{ linked: boolean; emailEnrollmentId: string | null }>(
            'social.landing_page.submission_link',
            {
              submissionId: leadInput.submissionId,
              conversationId: done.conversationId,
              partyId: done.partyId,
              dealId,
            },
            { actor: SYSTEM, orgId },
          );
          alreadyLinkedEnrollmentId = initialLink.emailEnrollmentId;
        }
        let emailContactPointId: string | null = null;
        let emailEnrollmentId: string | null = alreadyLinkedEnrollmentId;
        let emailPendingConfirmation = false;
        let emailFailedPermanent = false;
        const emailEnrollArgs =
          leadInput.emailMarketingConsent && emailSequenceId && leadInput.email && done.partyId
            ? {
                submissionId: leadInput.submissionId,
                sequenceId: emailSequenceId,
                partyId: done.partyId,
                email: leadInput.email,
                name: leadInput.name ?? null,
                consentVersion: leadInput.consentVersion,
                emailConsentTextVersion: emailConsentTextVersion ?? null,
                consentedAt: leadInput.consentedAt,
                pageSlug: leadInput.slug,
                pageTitle: leadInput.pageTitle,
              }
            : null;
        if (
          !failed &&
          !alreadyLinkedEnrollmentId &&
          emailEnrollArgs &&
          deps.runtime.installed('email') &&
          (await deps.runtime.appOn(orgId, 'email', { fresh: true }))
        ) {
          try {
            const enrolled = await deps.runtime.execute<{
              enrolled: boolean;
              pendingConfirmation: boolean;
              contactPointId: string | null;
              enrollmentId: string | null;
            }>('email.sequence.enroll_from_landing_page', emailEnrollArgs, { actor: SYSTEM, orgId });
            emailContactPointId = enrolled.contactPointId;
            emailEnrollmentId = enrolled.enrollmentId;
            emailPendingConfirmation = enrolled.pendingConfirmation;
          } catch (error) {
            const code = error instanceof DomainError ? error.code : 'EMAIL_ENROLL_ERROR';
            log(`landing page email sequence enrollment failed (${code})`);
            if (isPermanent(error)) {
              emailFailedPermanent = true;
            } else {
              failed = true;
            }
          }
        }
        if (!failed && deps.runtime.installed('social')) {
          const linked = await deps.runtime.execute<{ linked: boolean; emailEnrollmentId: string | null }>(
            'social.landing_page.submission_link',
            {
              submissionId: leadInput.submissionId,
              conversationId: done.conversationId,
              partyId: done.partyId,
              dealId,
              emailContactPointId,
              emailEnrollmentId,
              status: crmFailedPermanent || emailFailedPermanent ? 'failed' : 'processed',
            },
            { actor: SYSTEM, orgId },
          );
          if (emailPendingConfirmation && !linked.emailEnrollmentId && emailEnrollArgs && deps.runtime.installed('email')) {
            // Reconcile the narrow race window where the visitor confirmed DOI between sending the confirmation
            // mail and linking email_contact_point_id (so landing_page_subscription_sync missed this submission).
            try {
              const reconciled = await deps.runtime.execute<{
                enrolled: boolean;
                pendingConfirmation: boolean;
                contactPointId: string | null;
                enrollmentId: string | null;
              }>(
                'email.sequence.enroll_from_landing_page',
                { ...emailEnrollArgs, reconcileOnly: true },
                { actor: SYSTEM, orgId },
              );
              if (reconciled.enrollmentId) {
                await deps.runtime.execute(
                  'social.landing_page.submission_link',
                  {
                    submissionId: leadInput.submissionId,
                    emailEnrollmentId: reconciled.enrollmentId,
                  },
                  { actor: SYSTEM, orgId },
                );
              }
            } catch (error) {
              const code = error instanceof DomainError ? error.code : 'EMAIL_ENROLL_RECONCILE_ERROR';
              log(`landing page email sequence reconcile failed (${code})`);
              if (!isPermanent(error)) {
                failed = true;
              }
            }
          }
        }
        if (!failed) await finishNotice(deps.workerDb, notice.seq);
      } catch (error) {
        if (isPermanent(error)) {
          log(`a ${notice.provider} notice was refused by ingest (${(error as DomainError).code})`);
          if (deps.runtime.installed('social')) {
            await deps.runtime
              .execute(
                'social.landing_page.submission_link',
                { submissionId: leadInput.submissionId, status: 'failed' },
                { actor: SYSTEM, orgId },
              )
              .catch(() => {});
          }
          await finishNotice(deps.workerDb, notice.seq);
        }
      }
      continue;
    }
    const parse = Object.hasOwn(NOTICE_PARSERS, notice.provider) ? NOTICE_PARSERS[notice.provider] : undefined;
    let parsedList: readonly ConversationNotice[] | null = null;
    try {
      // Anchor WhatsApp forward clock-skew checks to PostgreSQL `received_at` rather than worker claim time (#5047).
      const raw =
        notice.provider === 'whatsapp'
          ? parseWhatsAppNotices(notice.body, receivedAtMs)
          : parse
            ? parse(notice.body)
            : null;
      parsedList = raw === null ? null : Array.isArray(raw) ? raw : [raw as ConversationNotice];
      // Only when the claim is later than the notice's first-seen time can the wider read differ, so a notice read at once is parsed once.
      if (notice.provider === 'whatsapp' && parsedList && Date.now() > receivedAtMs) {
        // A body that mixes an event seen before with later ones is dated by the earliest first-seen time of its events (conversation_inbound_enqueue_seen), and the parse above
        // leaves out an event dated more than the clock skew after that time. Read the same body as of now to count what the date cut off, so the loss is never silent (#5188).
        const kept = parsedList.reduce((n, p) => n + p.events.length, 0);
        const wider = parseWhatsAppNotices(notice.body, Date.now()).reduce((n, p) => n + p.events.length, 0);
        if (wider > kept) {
          skewCut.push({ seq: String(notice.seq), events: wider - kept });
          log(`notice ${notice.seq} (whatsapp): ${wider - kept} event(s) dated after its first-seen time plus the clock skew were not stored`);
        }
      }
    } catch (error) {
      if (!(error instanceof ConversationNoticeError)) throw error;
    }
    if (!parsedList) {
      // Not a notice we can read: nothing to retry, so nothing to keep.
      await finishNotice(deps.workerDb, notice.seq);
      out.dropped++;
      log(`dropped notice ${notice.seq} (${notice.provider}): unreadable, ${notice.body.byteLength} bytes`);
      continue;
    }
    // A notice that tells the connection's own state (Telegram Business, #3191) or carries Meta Lead Ads refs (#8175) counts as well as one with events.
    const nonEmpty = parsedList.filter((p) => p.events.length > 0 || p.businessState || (p.leads && p.leads.length > 0));
    // Zalo OA unfollow notices (#8182): record keyed-hash broadcast opt-out in worker system context so unfollowed users are excluded.
    if (notice.provider === 'zalo_oa' && nonEmpty.length === 0) {
      const unfollow = parseZaloUnfollowEvent(notice.body);
      if (unfollow !== null) {
        let unfollowFailed = false;
        const targets = await connectionsFor(deps.workerDb, 'zalo_oa', unfollow.accountId);
        for (const target of targets) {
          try {
            await deps.runtime.execute(
              'kernel.zalo.broadcast_opt_out_record',
              { channelConnectionId: target.connectionId, externalUserId: unfollow.userId, reason: 'unfollow' },
              { actor: SYSTEM, orgId: target.orgId },
            );
          } catch (error) {
            if (isPermanent(error)) log(`zalo unfollow opt-out refused (${(error as DomainError).code})`);
            else unfollowFailed = true;
          }
        }
        if (!unfollowFailed) await finishNotice(deps.workerDb, notice.seq);
        continue;
      }
      // Zalo OA user_submit_info notices (#8183): record Decree 13 consent and fill empty contact fields in worker system context.
      const shareInfo = parseZaloShareInfoEvent(notice.body);
      if (shareInfo !== null) {
        let shareFailed = false;
        const targets = await connectionsFor(deps.workerDb, 'zalo_oa', shareInfo.accountId);
        for (const target of targets) {
          try {
            await deps.runtime.execute(
              'kernel.conversation.zalo_share_info_ingest',
              {
                connectionId: target.connectionId,
                userId: shareInfo.userId,
                eventKey: shareInfo.eventKey,
                sharedAt: shareInfo.at,
                name: shareInfo.name,
                phone: shareInfo.phone,
                address: shareInfo.address,
              },
              { actor: SYSTEM, orgId: target.orgId },
            );
          } catch (error) {
            if (isPermanent(error)) log(`zalo share-info ingest refused (${(error as DomainError).code})`);
            else shareFailed = true;
          }
        }
        if (!shareFailed) await finishNotice(deps.workerDb, notice.seq);
        continue;
      }
    }
    // A notice with no event (Zalo's follow or seen, or a Facebook Page status/like event): nothing to store.
    if (nonEmpty.length === 0) {
      await finishNotice(deps.workerDb, notice.seq);
      continue;
    }
    let failed = false;
    for (const parsed of nonEmpty) {
      const targets = (await connectionsFor(deps.workerDb, notice.provider, parsed.accountId)).filter((t) => !parsed.connectionId || t.connectionId === parsed.connectionId);
      // Fail closed if a hook lookup ever matches more than one connection across orgs or rows (#3150 item 4): never park into either org.
      if (HOOK_PROVIDERS.has(notice.provider) && targets.length > 1) {
        log(`dropped notice ${notice.seq} (${notice.provider}): refused ambiguous hook match (${targets.length} connections)`);
        out.dropped++;
        continue;
      }
      // No active connection holds this account (expired, revoked, offboarding, or none): the platforms keep no history to pull, so the
      // notice is gone; the count says so.
      if (targets.length === 0) log(`notice ${notice.seq} (${notice.provider}) names no active connection: dropped after storing nothing`);
      for (const target of targets) {
        try {
          if (parsed.businessState) {
            const { id, userId, name, username, date, updateId, canReply, enabled } = parsed.businessState;
            await deps.runtime.execute('kernel.channel.telegram_business_record', { connectionId: target.connectionId, account: { id, userId, name: name ?? null, username: username ?? null, ...(date !== undefined ? { date } : {}), ...(updateId !== undefined ? { updateId } : {}), canReply, enabled } }, { actor: SYSTEM, orgId: target.orgId });
          }
          if (parsed.leads && parsed.leads.length > 0 && notice.provider === 'facebook_page') {
            for (const leadRef of parsed.leads) {
              const existing = await deps.runtime.query<{ exists: boolean; conversationId: string | null; partyId: string | null; formName: string | null; leadsAllowed?: boolean }>(
                'kernel.conversation.lead_exists',
                { connectionId: target.connectionId, leadgenId: leadRef.leadgenId },
                { actor: SYSTEM, orgId: target.orgId },
              );
              if (existing.leadsAllowed === false) {
                log('lead fetch skipped (LEAD_SCOPE_MISSING)');
                continue;
              }
              if (existing.exists) {
                if (existing.conversationId && existing.partyId && deps.runtime.installed('crm') && (await deps.runtime.appOn(target.orgId, 'crm', { fresh: true }))) {
                  try {
                    await deps.runtime.execute(
                      'crm.deal.create_from_lead',
                      { conversationId: existing.conversationId, partyId: existing.partyId, formName: existing.formName },
                      { actor: SYSTEM, orgId: target.orgId },
                    );
                  } catch (error) {
                    const code = error instanceof DomainError ? error.code : 'DEAL_ERROR';
                    log(`lead deal creation failed (${code})`);
                    if (!isPermanent(error)) failed = true;
                  }
                }
                continue;
              }
              if (!deps.businessLookup) {
                log('lead fetch skipped (NO_LOOKUP)');
                continue;
              }
              if (leadFetches.left <= 0) {
                failed = true;
                continue;
              }
              const adapter = deps.businessLookup.adapter('facebook_page');
              if (!adapter?.fetchLead) {
                log('lead fetch skipped (NO_ADAPTER)');
                continue;
              }
              let opened: Opened;
              try {
                opened = await open({ runtime: deps.runtime, broker: deps.businessLookup.broker }, target);
              } catch {
                failed = true;
                log('lead fetch failed (CREDENTIAL_ERROR)');
                continue;
              }
              if (opened.kind === 'refused') {
                log(`lead fetch skipped (${opened.code})`);
                continue;
              }
              leadFetches.left--;
              let fetched: ConversationLeadResult;
              try {
                fetched = await adapter.fetchLead({
                  externalAccountId: parsed.accountId,
                  secret: opened.secret,
                  leadgenId: leadRef.leadgenId,
                });
              } catch {
                failed = true;
                log('lead fetch failed (ADAPTER_ERROR)');
                continue;
              }
              if (fetched.kind === 'failed') {
                log(`lead fetch failed (${fetched.code})`);
                if (fetched.retry) failed = true;
                continue;
              }
              let done: ConversationLeadIngested;
              try {
                done = await deps.runtime.execute<ConversationLeadIngested>(
                  'kernel.conversation.lead_ingest',
                  {
                    connectionId: target.connectionId,
                    leadgenId: leadRef.leadgenId,
                    formId: fetched.lead.formId ?? leadRef.formId ?? null,
                    formName: fetched.lead.formName,
                    adId: fetched.lead.adId ?? leadRef.adId ?? null,
                    adName: fetched.lead.adName,
                    createdAt: fetched.lead.createdAt || leadRef.createdAt || new Date().toISOString(),
                    fields: fetched.lead.fields,
                    receivedAt,
                  },
                  { actor: SYSTEM, orgId: target.orgId },
                );
              } catch (error) {
                if (error instanceof DomainError && error.code === 'CHANNEL_SCOPE_MISSING') {
                  log('lead ingest skipped (LEAD_SCOPE_MISSING)');
                  continue;
                }
                throw error;
              }
              out.stored += done.stored;
              if (done.conversationId && done.partyId && deps.runtime.installed('crm') && (await deps.runtime.appOn(target.orgId, 'crm', { fresh: true }))) {
                try {
                  await deps.runtime.execute(
                    'crm.deal.create_from_lead',
                    { conversationId: done.conversationId, partyId: done.partyId, formName: done.formName },
                    { actor: SYSTEM, orgId: target.orgId },
                  );
                } catch (error) {
                  const code = error instanceof DomainError ? error.code : 'DEAL_ERROR';
                  log(`lead deal creation failed (${code})`);
                  if (!isPermanent(error)) failed = true;
                }
              }
            }
          }
          if (parsed.events.length === 0) continue;
          if (parsed.businessConnectionId && !parsed.businessState && deps.businessLookup && notice.provider === 'telegram_chat') {
            const outcome = await readBackBusinessConnection(deps, deps.businessLookup, lookups, target, parsed.businessConnectionId);
            if (outcome !== 'known' && outcome !== 'limited') log(`a telegram business connection read back: ${outcome}`);
          }
          const done = await deps.runtime.execute<{
            stored: number;
            deferred?: number;
            awayReplyCandidates?: ConversationAwayReplyEnqueue[];
            faqReplyCandidates?: ConversationFaqReplyEnqueue[];
            commentAutoCandidates?: ConversationCommentAutoCandidate[];
          }>(
            'kernel.conversation.ingest',
            {
              connectionId: target.connectionId,
              events: parsed.events,
              receivedAt,
              ...(parsed.businessConnectionId ? { businessConnectionId: parsed.businessConnectionId } : {}),
            },
            { actor: SYSTEM, orgId: target.orgId },
          );
          out.stored += done.stored;
          // Zalo OA explicit STOP / opt-out reply (#8182): record keyed-hash broadcast opt-out in worker system context.
          if (notice.provider === 'zalo_oa') {
            for (const ev of parsed.events) {
              if (ev.direction === 'in' && ev.contact?.id && typeof ev.text === 'string' && isZaloBroadcastStopText(ev.text)) {
                try {
                  await deps.runtime.execute(
                    'kernel.zalo.broadcast_opt_out_record',
                    { channelConnectionId: target.connectionId, externalUserId: ev.contact.id, reason: 'stop_request' },
                    { actor: SYSTEM, orgId: target.orgId },
                  );
                } catch (optOutError) {
                  if (isPermanent(optOutError)) log(`zalo stop opt-out refused (${(optOutError as DomainError).code})`);
                  else failed = true;
                }
              }
            }
          }
          // Facebook Page / Instagram explicit STOP / opt-out reply (#12845): record keyed-hash comment-DM opt-out fail-closed.
          let commentOptOutFailed = false;
          if (notice.provider === 'facebook_page' || notice.provider === 'instagram') {
            for (const ev of parsed.events) {
              if (
                ev.direction === 'in' &&
                !ev.fromBot &&
                !ev.removed &&
                !ev.moderation &&
                ev.contact?.id &&
                !ev.contact.id.startsWith('commenter:') &&
                typeof ev.text === 'string' &&
                isCommentDmOptOutText(ev.text)
              ) {
                try {
                  await deps.runtime.execute(
                    'kernel.conversation.comment_opt_out_record_system',
                    { channelConnectionId: target.connectionId, externalUserId: ev.contact.id, reason: 'stop_request' },
                    { actor: SYSTEM, orgId: target.orgId },
                  );
                } catch (optOutError) {
                  if (isPermanent(optOutError)) log(`comment dm stop opt-out refused (${(optOutError as DomainError).code})`);
                  else {
                    failed = true;
                    commentOptOutFailed = true;
                  }
                }
              }
            }
          }
          // Facebook Page / Instagram post-ingest comment anti-sniping auto-hide + keyword comment-to-DM funnel (#12845).
          for (const candidate of done.commentAutoCandidates ?? []) {
            try {
              await deps.runtime.execute(
                'kernel.conversation.comment_auto_hide_enqueue',
                candidate,
                { actor: SYSTEM, orgId: target.orgId },
              );
            } catch (hideError) {
              if (isPermanent(hideError)) {
                log(`comment auto-hide enqueue skipped (${notice.provider}, ${(hideError as DomainError).code})`);
              } else {
                failed = true;
                const code = hideError instanceof DomainError ? hideError.code : 'UNKNOWN';
                log(`comment auto-hide enqueue failed transiently (${notice.provider}, ${code}); will retry notice`);
              }
            }
            if (commentOptOutFailed) continue;
            try {
              await deps.runtime.execute(
                'kernel.conversation.comment_auto_dm_enqueue',
                candidate,
                { actor: SYSTEM, orgId: target.orgId },
              );
            } catch (dmError) {
              if (isPermanent(dmError)) {
                log(`comment auto-dm enqueue skipped (${notice.provider}, ${(dmError as DomainError).code})`);
              } else {
                failed = true;
                const code = dmError instanceof DomainError ? dmError.code : 'UNKNOWN';
                log(`comment auto-dm enqueue failed transiently (${notice.provider}, ${code}); will retry notice`);
              }
            }
          }
          const faqRepliedConversations = new Set<string>();
          for (const candidate of done.faqReplyCandidates ?? []) {
            try {
              const faqRes = await deps.runtime.execute<{ queued: boolean; messageId: string | null; ruleId: string | null }>(
                'kernel.conversation.faq_reply_enqueue',
                candidate,
                { actor: SYSTEM, orgId: target.orgId },
              );
              if (faqRes.queued) faqRepliedConversations.add(candidate.conversationId);
            } catch (faqError) {
              const code = faqError instanceof DomainError ? faqError.code : 'UNKNOWN';
              log(`faq auto-reply enqueue skipped (${notice.provider}, ${code})`);
            }
          }
          for (const candidate of done.awayReplyCandidates ?? []) {
            // FAQ rule already queued a fixed reply for this inbound message: suppress away reply to avoid double auto-replies.
            if (faqRepliedConversations.has(candidate.conversationId)) continue;
            try {
              await deps.runtime.execute('kernel.conversation.away_reply_enqueue', candidate, { actor: SYSTEM, orgId: target.orgId });
            } catch (awayError) {
              const code = awayError instanceof DomainError ? awayError.code : 'UNKNOWN';
              log(`away auto-reply enqueue skipped (${notice.provider}, ${code})`);
            }
          }
          // A failed status that arrived before its reply's id was recorded (#3148): the notice stays for its next lease, when the id is stored.
          if ((done.deferred ?? 0) > 0) failed = true;
        } catch (error) {
          // The notice's own fault is logged by its code only; a transient one leaves the notice to its lease.
          if (isPermanent(error)) log(`a ${notice.provider} notice was refused by ingest (${(error as DomainError).code})`);
          else failed = true;
        }
      }
    }
    if (!failed) await finishNotice(deps.workerDb, notice.seq);
  }
  if (lost.length > 0) {
    const expired = lost.filter((n) => n.reason === 'expired').length;
    opsAlert(`[conversations] ALERT ${lost.length} waiting notice(s) dropped (${expired} older than 7 days, ${lost.length - expired} that failed 5 times): ${lost.slice(0, 20).map((n) => n.seq).join(', ')}${lost.length > 20 ? ', ...' : ''}`);
  }
  if (skewCut.length > 0) {
    const events = skewCut.reduce((n, c) => n + c.events, 0);
    opsAlert(`[conversations] ALERT ${events} WhatsApp event(s) in ${skewCut.length} notice(s) not stored: dated after the notice's first-seen time plus the clock skew (a retry mixed them with an event seen earlier): ${skewCut.slice(0, 20).map((c) => c.seq).join(', ')}${skewCut.length > 20 ? ', ...' : ''}`);
  }
  return out;
}

// The sends a worker began more than ten minutes ago and never recorded (it died, or the answer was lost): reply_begin settles each as
// unclear for a person. At most once a minute, and a few at a time.
const STALE_SWEEP_MS = 60_000;
let lastStaleSweep = 0;
export async function sweepStaleReplies(deps: { workerDb: Db; runtime: Runtime; now?: () => number }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (now - lastStaleSweep < STALE_SWEEP_MS) return 0;
  lastStaleSweep = now;
  const { rows } = await sql<{ org_id: string; message_id: string }>`SELECT org_id, message_id FROM ludy_kernel.conversation_stale_sends(50::int)`.execute(deps.workerDb);
  for (const row of rows) {
    await deps.runtime.execute('kernel.conversation.reply_begin', { messageId: row.message_id }, { actor: SYSTEM, orgId: row.org_id });
  }
  return rows.length;
}

// Comment hides whose worker retries ran out (or whose worker died after hide_begin): settled so the message does not
// stay requested forever and a person can ask again. At most once a minute, paginated across ticks via cursor.
const STALE_HIDE_LIMIT = 50;
let lastStaleHideSweep = 0;
let staleHideCursor: { orgId: string; id: string } | null = null;
export async function sweepStaleHides(deps: { workerDb: Db; runtime: Runtime; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastStaleHideSweep < STALE_SWEEP_MS) return 0;
  lastStaleHideSweep = now;
  const cursor = deps.force ? null : staleHideCursor;
  const { rows } = await sql<{
    org_id: string | null;
    message_id: string | null;
    hide_attempt: number | null;
    dead_lettered: boolean | null;
    cursor_org: string | null;
    cursor_id: string | null;
  }>`
    SELECT org_id, message_id, hide_attempt, dead_lettered, cursor_org, cursor_id
    FROM ludy_kernel.conversation_stale_hides(${STALE_HIDE_LIMIT}::int, ${cursor?.orgId ?? null}::uuid, ${cursor?.id ?? null}::uuid)`.execute(deps.workerDb);
  const cursorRow = rows.find((row) => row.org_id === null && row.cursor_org !== null && row.cursor_id !== null);
  if (!deps.force) {
    staleHideCursor = cursorRow?.cursor_org && cursorRow?.cursor_id ? { orgId: cursorRow.cursor_org, id: cursorRow.cursor_id } : null;
  }
  let settled = 0;
  for (const row of rows) {
    if (!row.org_id || !row.message_id || row.hide_attempt === null) continue;
    try {
      const res = await deps.runtime.execute<{ settled: boolean }>(
        'kernel.conversation.hide_stale',
        { messageId: row.message_id, hideAttempt: row.hide_attempt, ...(row.dead_lettered ? { force: true } : {}) },
        { actor: SYSTEM, orgId: row.org_id },
      );
      if (res.settled) settled++;
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'MESSAGE_NOT_FOUND' || error.code === 'FORBIDDEN' || error.status === 404)) {
        continue;
      }
      throw error;
    }
  }
  return settled;
}

// Stale Zalo OA broadcasts whose worker crashed after transitioning to 'sending' (>15 minutes, #8182):
// reconciled to 'unknown' without ever auto-resending so a person can inspect them.
let lastStaleBroadcastSweep = 0;
export async function sweepStaleZaloBroadcasts(deps: { workerDb: Db; runtime: Runtime; now?: () => number }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (now - lastStaleBroadcastSweep < STALE_SWEEP_MS) return 0;
  lastStaleBroadcastSweep = now;
  const { rows } = await sql<{ org_id: string; broadcast_id: string }>`SELECT org_id, broadcast_id FROM ludy_kernel.zalo_broadcast_stale_sends(25::int)`.execute(deps.workerDb);
  let settled = 0;
  for (const row of rows) {
    const res = await deps.runtime.execute<{ settled: boolean }>(
      'kernel.zalo.broadcast_send_stale',
      { broadcastId: row.broadcast_id },
      { actor: SYSTEM, orgId: row.org_id },
    );
    if (res.settled) settled++;
  }
  return settled;
}

// A Zalo OA broadcast queued where this worker has no channel publisher/broker configured (#8182):
// settled cleanly to 'failed' so monthly budget and cooldown are released instead of staying queued forever.
export async function failUnsendableZaloBroadcast(runtime: Runtime, orgId: string, broadcastId: string): Promise<void> {
  await runtime.execute(
    'kernel.zalo.broadcast_send_settle',
    {
      broadcastId,
      status: 'failed',
      sentCount: 0,
      failedCount: 0,
      errorCode: 'CHANNEL_NOT_CONFIGURED',
    },
    { actor: SYSTEM, orgId },
  );
}

// A reply or a hide queued where this worker has no channel to send it through (no publisher or no credential broker): the call is
// begun and recorded as refused, so the message shows as failed, a person may send it again once the deployment has the channel,
// and nothing stays queued with no job. Nothing was sent.
export async function failUnsendable(runtime: Runtime, job: ConversationJob): Promise<void> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const result = { kind: 'rejected', error: 'bad_request', code: 'CHANNEL_NOT_CONFIGURED' };
  if (job.action === 'hide') {
    const work = await runtime.execute<{ action: string; callKey?: string }>(
      'kernel.conversation.hide_begin',
      {
        messageId: job.messageId,
        ...(job.hideAttempt !== undefined ? { hideAttempt: job.hideAttempt } : {}),
        ...(job.hideEventId ? { eventId: job.hideEventId } : {}),
      },
      options,
    );
    if (work.action === 'call' && work.callKey) await runtime.execute('kernel.conversation.hide_record', { messageId: job.messageId, callKey: work.callKey, result }, options);
    return;
  }
  const work = await runtime.execute<{ action: string; callKey?: string }>('kernel.conversation.reply_begin', { messageId: job.messageId }, options);
  if (work.action === 'call' && work.callKey) await runtime.execute('kernel.conversation.reply_record', { messageId: job.messageId, callKey: work.callKey, result }, options);
}

// ---------------------------------------------------------------------------------------------------------------------
// Telegram bot chats on and off (#3132). The webhook is set (or deleted) by a job on this queue, ids only in its data: the worker alone opens
// the bot token. The hook that makes the webhook's address, and the secret derived from it, are built here from the stored hook and the
// deployment's key, used for the one call and never logged, stored or returned.
// ---------------------------------------------------------------------------------------------------------------------

// `on`: the webhook is to be set (true) or deleted (false). One action value, so the job is a member of the queue's union that a check narrows away.
export type ConversationChatJob = { orgId: string; connectionId: string; action: 'chat'; on: boolean };

export interface ChatHookDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  // The provider's adapter (Telegram's), which makes the platform call.
  adapter: (provider: string) => ConversationAdapter | undefined;
  // The API's public origin (PUBLIC_URL, where webhooks are answered): the webhook is `<baseUrl>/api/channels/telegram/webhook/<hook>`. Telegram only takes https.
  baseUrl: string;
  // Worker DB connection for checking whether another org previously held the same Telegram bot's webhook (#3150 item 2).
  workerDb?: Db;
}

const currentKeyOfBroker = (broker: CredentialBroker): string | undefined => {
  const id = (broker as { keyId?: unknown }).keyId;
  return typeof id === 'string' && id ? id : undefined;
};

const BOT_LOCK_TTL_SECONDS = 60;
const BOT_LOCK_WAIT_MS = 20_000;
const REKEY_SWEEP_TTL_SECONDS = 120;

const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const botLockKeyOfId = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  return `bot:${/^[a-z0-9._-]{1,80}$/i.test(raw) ? raw.toLowerCase() : sha256Hex(raw).slice(0, 32)}`;
};

const validBotId = (raw: string | null | undefined): string | null => (raw && /^[0-9]{3,20}$/.test(raw) ? raw : null);

async function tryAcquireWebhookLock(workerDb: Db, lockKey: string, ownerId: string, ttlSeconds: number): Promise<boolean> {
  const { rows } = await sql<{ locked: boolean }>`
    SELECT ludy_kernel.telegram_webhook_lock_acquire(${lockKey}, ${ownerId}::uuid, ${ttlSeconds}::int) AS locked`.execute(workerDb);
  return rows[0]?.locked === true;
}

async function releaseWebhookLock(workerDb: Db, lockKey: string, ownerId: string): Promise<void> {
  await sql`SELECT ludy_kernel.telegram_webhook_lock_release(${lockKey}, ${ownerId}::uuid)`.execute(workerDb);
}

async function tryWithBotWebhookLock<T>(workerDb: Db, lockKey: string, waitMs: number, fn: (renew: () => Promise<boolean>) => Promise<T>): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const ownerId = randomUUID();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const acquired = await tryAcquireWebhookLock(workerDb, lockKey, ownerId, BOT_LOCK_TTL_SECONDS);
    if (acquired) break;
    if (Date.now() >= deadline) return { acquired: false };
    await sleepMs(40 + Math.floor(Math.random() * 60));
  }
  try {
    return { acquired: true, value: await fn(() => tryAcquireWebhookLock(workerDb, lockKey, ownerId, BOT_LOCK_TTL_SECONDS)) };
  } finally {
    await releaseWebhookLock(workerDb, lockKey, ownerId).catch(() => undefined);
  }
}

async function withBotWebhookLock<T>(workerDb: Db, lockKey: string, fn: (renew: () => Promise<boolean>) => Promise<T>, waitMs = BOT_LOCK_WAIT_MS): Promise<T> {
  const res = await tryWithBotWebhookLock(workerDb, lockKey, waitMs, fn);
  if (!res.acquired) throw new Error('TELEGRAM_BOT_LOCK_BUSY');
  return res.value;
}

// Checks whether Telegram's registered webhook URL ends on one of this connection's own hook paths, regardless of PUBLIC_URL origin (#3150).
function matchesAnyHookPath(liveUrl: string, hooks: readonly (string | undefined)[]): boolean {
  try {
    const path = new URL(liveUrl).pathname;
    return hooks.some((hook) => Boolean(hook) && path === `/api/channels/telegram/webhook/${hook}`);
  } catch {
    return false;
  }
}

// When one org registers Telegram's webhook for a bot token, Telegram replaces any webhook another org had set for the
// same bot. Mark those other orgs' connections off and notify their admins via SYSTEM without revealing which org took it (#3150 item 2).
async function displaceOtherTelegramOrgs(
  runtime: Runtime,
  workerDb: Db | undefined,
  excludeOrgId: string,
  botId: string | null | undefined,
  takenAt: string | null,
  renewLock?: () => Promise<boolean>,
): Promise<{ ok: boolean; newerOnChangedAt: string | null }> {
  if (!workerDb || !botId) return { ok: false, newerOnChangedAt: null };
  const { rows } = await sql<{ org_id: string; connection_id: string }>`
    SELECT org_id, connection_id FROM ludy_kernel.telegram_chat_other_orgs_with_bot(${botId}, ${excludeOrgId}::uuid)`.execute(workerDb);
  let ok = true;
  let newerOnChangedAt: string | null = null;
  for (const [index, other] of rows.entries()) {
    if (renewLock && index > 0 && index % 5 === 0) {
      const held = await renewLock().catch(() => false);
      if (!held) return { ok: false, newerOnChangedAt };
    }
    try {
      const res = await runtime.execute<{ displaced: boolean; conflictState?: 'on' | 'enabling' | 'disabling'; conflictChangedAt?: string }>(
        'kernel.channel.telegram_chat_displaced',
        { connectionId: other.connection_id, botId, ...(takenAt ? { takenAt } : {}) },
        { actor: SYSTEM, orgId: other.org_id },
      );
      if (!res.displaced && res.conflictState) {
        ok = false;
        if (res.conflictState === 'on' && res.conflictChangedAt && (!newerOnChangedAt || Date.parse(res.conflictChangedAt) > Date.parse(newerOnChangedAt))) {
          newerOnChangedAt = res.conflictChangedAt;
        }
      }
    } catch (error) {
      ok = false;
      console.error(`[conversations] displace ${other.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
    }
  }
  return { ok, newerOnChangedAt };
}

async function displaceAndAck(
  runtime: Runtime,
  workerDb: Db | undefined,
  orgId: string,
  connectionId: string,
  botId: string | null | undefined,
  checkedAt: string | null,
  renewLock?: () => Promise<boolean>,
): Promise<{ acked: boolean; newerOnChangedAt: string | null }> {
  if (!workerDb || !botId) return { acked: false, newerOnChangedAt: null };
  const scan = await displaceOtherTelegramOrgs(runtime, workerDb, orgId, botId, checkedAt, renewLock).catch((error: unknown) => {
    console.error(`[conversations] displace scan ${connectionId.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
    return { ok: false, newerOnChangedAt: null };
  });
  if (!scan.ok) return { acked: false, newerOnChangedAt: scan.newerOnChangedAt };
  try {
    await runtime.execute(
      'kernel.channel.telegram_chat_displaced_ack',
      { connectionId, botId, ...(checkedAt ? { checkedAt } : {}) },
      { actor: SYSTEM, orgId },
    );
    return { acked: true, newerOnChangedAt: null };
  } catch (error) {
    console.error(`[conversations] displace ack ${connectionId.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
    return { acked: false, newerOnChangedAt: null };
  }
}

const DISPLACE_SWEEP_MS = 10_000;
let lastDisplaceSweep = 0;

// Reconciles pending cross-org bot displacements independently of setWebhook so transient displacement errors recover (#3150 item 2).
export async function reconcileTelegramDisplacements(deps: { workerDb: Db; runtime: Runtime; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastDisplaceSweep < DISPLACE_SWEEP_MS) return 0;
  lastDisplaceSweep = now;
  const { rows } = await sql<{ org_id: string; connection_id: string; chat_bot_id: string; chat_changed_at: Date | null }>`
    SELECT org_id, connection_id, chat_bot_id, chat_changed_at FROM ludy_kernel.telegram_chat_displace_due(100::int)`.execute(deps.workerDb);
  let checked = 0;
  for (const row of rows) {
    const lockKey = botLockKeyOfId(row.chat_bot_id);
    if (!lockKey) continue;
    await tryWithBotWebhookLock(deps.workerDb, lockKey, 0, async (renew) => {
      const work = await deps.runtime.query<TelegramChatWork>(
        'kernel.channel.telegram_chat_work',
        { connectionId: row.connection_id, action: 'enable', rekey: true },
        { actor: SYSTEM, orgId: row.org_id },
      );
      if (work.action !== 'call' || work.expectedBotId !== row.chat_bot_id) return;
      const takenAt = work.changedAt ?? row.chat_changed_at?.toISOString() ?? null;
      const res = await displaceAndAck(deps.runtime, deps.workerDb, row.org_id, row.connection_id, row.chat_bot_id, takenAt, renew);
      // If another org legitimately went 'on' AFTER this connection's latest change, displace this stale connection instead of leaving both 'on'.
      if (!res.acked && res.newerOnChangedAt) {
        await deps.runtime
          .execute(
            'kernel.channel.telegram_chat_displaced',
            { connectionId: row.connection_id, botId: row.chat_bot_id, takenAt: res.newerOnChangedAt },
            { actor: SYSTEM, orgId: row.org_id },
          )
          .catch((error: unknown) => {
            console.error(`[conversations] self-displace ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
          });
      }
      checked += 1;
    }).catch((error: unknown) => {
      console.error(`[conversations] reconcile displace ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
    });
  }
  return checked;
}

// Sets or deletes the connection's webhook and records the outcome. The returned text is for the log: a state or a code, nothing a platform
// said and nothing of the hook. The adapter builds the address and the secret from the hook and the deployment's key and never returns them.
// Per-bot DB leases serialize concurrent enable, disable, and rekey calls on the same bot, re-reading state under the lock before Telegram is asked.
export async function runTelegramChatHook(deps: ChatHookDeps, job: ConversationChatJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const action = job.on ? ('enable' as const) : ('disable' as const);
  let usedHookFp: string | undefined;
  let last = 'none';
  for (let round = 0; round < 4; round++) {
    const preWork = await deps.runtime.query<TelegramChatWork>('kernel.channel.telegram_chat_work', { connectionId: job.connectionId, action, ...(usedHookFp ? { usedHookFp } : {}) }, options);
    if (preWork.action !== 'call' || (job.on && !preWork.hook)) return last;
    const record = (workFp: string | undefined, outcome: 'done' | 'failed', extra: { botId?: string; code?: string; hookKeyId?: string } = {}) =>
      deps.runtime.execute<{ applied: boolean; hookChanged: boolean; chatState: string | null; changedAt: string | null }>(
        'kernel.channel.telegram_chat_record',
        { connectionId: job.connectionId, action, outcome, ...(workFp ? { hookFp: workFp } : {}), ...extra },
        options,
      );
    const failed = async (workFp: string | undefined, code: string): Promise<{ text: string; again: boolean }> => {
      const recorded = await record(workFp, 'failed', { code });
      return { text: `failed:${code}`, again: recorded.hookChanged };
    };
    const adapter = deps.adapter('telegram');
    let outcome: { text: string; again: boolean };
    let activeHookFp = preWork.hookFp;
    if (!adapter?.chatHook) {
      outcome = await failed(preWork.hookFp, 'NO_ADAPTER');
    } else {
      let opened: Opened | null = null;
      try {
        opened = await open(deps, job);
      } catch {
        opened = null;
      }
      if (!opened) {
        outcome = await failed(preWork.hookFp, 'CREDENTIAL_ERROR');
      } else if (opened.kind === 'refused') {
        outcome = await failed(preWork.hookFp, opened.code);
      } else {
        const openedSecret = opened.secret;
        const lockKey = deps.workerDb ? botLockKeyOfId(adapter.chatHookBotId?.(openedSecret)) : null;
        const runLocked = async (renewLock?: () => Promise<boolean>): Promise<{ text: string; again: boolean; workFp: string | undefined }> => {
          const work = deps.workerDb && lockKey
            ? await deps.runtime.query<TelegramChatWork>('kernel.channel.telegram_chat_work', { connectionId: job.connectionId, action, ...(usedHookFp ? { usedHookFp } : {}) }, options)
            : preWork;
          if (work.action !== 'call' || (job.on && !work.hook)) return { text: last, again: false, workFp: work.hookFp };
          // If the channel reconnected with a different hook/bot between opening the token and acquiring the bot lock, re-open and re-lock for the new bot.
          if (preWork.hookFp && work.hookFp && work.hookFp !== preWork.hookFp) {
            return { text: last, again: true, workFp: usedHookFp };
          }
          // Before deleting the bot's webhook, check whether another org says 'on'; if so, verify live Telegram webhook
          // ownership so a stale peer row cannot prevent B from deleting its own webhook while another owner's webhook stays untouched.
          const lockBotId = validBotId(adapter.chatHookBotId?.(openedSecret) ?? null);
          if (!job.on && deps.workerDb && lockBotId) {
            const { rows: takers } = await sql<{ taken: boolean }>`
              SELECT ludy_kernel.telegram_chat_other_org_holds_bot(${lockBotId}, ${job.orgId}::uuid) AS taken`.execute(deps.workerDb);
            if (takers[0]?.taken === true) {
              if (adapter.chatHookInfo && work.hook) {
                if (renewLock && !(await renewLock().catch(() => false))) {
                  const res = await failed(work.hookFp, 'TELEGRAM_BOT_LOCK_BUSY');
                  return { ...res, workFp: work.hookFp };
                }
                const info = await adapter.chatHookInfo({ secret: openedSecret, hook: work.hook, baseUrl: deps.baseUrl });
                if (info.kind === 'failed') {
                  const res = await failed(work.hookFp, info.code);
                  return { ...res, workFp: work.hookFp };
                }
                const ownsLiveUrl = info.matchesHook === true || info.matchesHookPath === true || (work.alternateHook ? matchesAnyHookPath(info.url, [work.alternateHook]) : false);
                if (info.url === '' || !ownsLiveUrl) {
                  const recorded = await record(work.hookFp, 'done');
                  return { text: 'off', again: recorded.hookChanged, workFp: work.hookFp };
                }
              } else {
                const recorded = await record(work.hookFp, 'done');
                return { text: 'off', again: recorded.hookChanged, workFp: work.hookFp };
              }
            }
          }
          if (renewLock && !(await renewLock().catch(() => false))) {
            const res = await failed(work.hookFp, 'TELEGRAM_BOT_LOCK_BUSY');
            return { ...res, workFp: work.hookFp };
          }
          const derived = deps.broker.deriveKeys?.(TELEGRAM_HOOK_KEY_INFO)[0];
          let answer;
          try {
            answer = await adapter.chatHook!({ secret: openedSecret, on: job.on, hook: work.hook ?? '', baseUrl: deps.baseUrl, key: derived?.key ?? null, takenBotIds: work.takenBotIds ?? [] });
          } catch {
            answer = { kind: 'failed' as const, retry: true, code: 'ADAPTER_ERROR' };
          }
          if (answer.kind === 'failed') {
            const res = await failed(work.hookFp, answer.code);
            return { ...res, workFp: work.hookFp };
          }
          const hookKeyId = job.on ? (derived?.id ?? currentKeyOfBroker(deps.broker)) : undefined;
          const recorded = await record(work.hookFp, 'done', {
            ...(job.on && answer.botId ? { botId: answer.botId } : {}),
            ...(hookKeyId ? { hookKeyId } : {}),
          });
          if (job.on && recorded.applied && recorded.chatState === 'on') {
            await displaceAndAck(deps.runtime, deps.workerDb, job.orgId, job.connectionId, answer.botId, recorded.changedAt, renewLock);
          }
          return { text: job.on ? 'on' : 'off', again: recorded.hookChanged, workFp: work.hookFp };
        };
        try {
          const lockedResult = deps.workerDb && lockKey ? await withBotWebhookLock(deps.workerDb, lockKey, runLocked) : await runLocked();
          activeHookFp = lockedResult.workFp;
          outcome = { text: lockedResult.text, again: lockedResult.again };
        } catch (error) {
          if (error instanceof Error && error.message === 'TELEGRAM_BOT_LOCK_BUSY') {
            outcome = await failed(preWork.hookFp, 'TELEGRAM_BOT_LOCK_BUSY');
          } else {
            throw error;
          }
        }
      }
    }
    last = outcome.text;
    if (!outcome.again) return last;
    usedHookFp = activeHookFp;
  }
  return `${last}:busy`;
}

const REKEY_ACTOR = { type: 'system' as const, component: 'kernel.telegram_webhook.rekey' };
const REKEY_LOCK_KEY = 'ludy.telegram-webhook-rekey';
const REKEY_LIMIT = 200;
const REKEY_PAGES = 5;

interface RekeyCursor {
  rekeyAt: Date | null;
  orgId: string;
  id: string;
}

const rekeySweepCursors = new Map<string, RekeyCursor | null>();

export interface TelegramWebhookRekeyDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  workerDb: Db;
  adapter: (provider: string) => ConversationAdapter | undefined;
  baseUrl: string;
  maxPages?: number;
  // Tests only.
  botLockWaitMs?: number;
}

export interface TelegramWebhookRekeyOutcome {
  rekeyed: number;
  failed: number;
  leftActive: number;
  leftInactive: number;
  skipped: boolean;
  skipReason?: 'unconfigured' | 'locked';
}

const markRekeyRetry = async (runtime: Runtime, orgId: string, connectionId: string, hookFp: string): Promise<void> => {
  await runtime
    .execute('kernel.channel.telegram_chat_rekey_retry', { connectionId, hookFp }, { actor: REKEY_ACTOR, orgId })
    .catch((error: unknown) => console.error(`[telegram-webhook-rekey] mark retry ${connectionId.slice(0, 8)}`, error instanceof Error ? error.name : typeof error));
};

// Re-registers live Telegram webhooks under the current credential key after CREDENTIAL_KEY rotates (#3150 item 1).
// Uses non-blocking DB leases instead of holding pool connections across HTTP/RPC calls, checks live webhook ownership via
// getWebhookInfo before calling setWebhook, and sorts transient failures behind untouched rows so healthy channels are never starved.
export async function rekeyTelegramWebhooks(deps: TelegramWebhookRekeyDeps): Promise<TelegramWebhookRekeyOutcome> {
  const outcome: TelegramWebhookRekeyOutcome = { rekeyed: 0, failed: 0, leftActive: 0, leftInactive: 0, skipped: false };
  const adapter = deps.adapter('telegram');
  const derived = deps.broker.deriveKeys?.(TELEGRAM_HOOK_KEY_INFO)[0];
  const current = derived?.id ?? currentKeyOfBroker(deps.broker) ?? null;
  if (!adapter?.chatHook || !current || !derived?.key || !deps.baseUrl.startsWith('https://')) {
    return { ...outcome, skipped: true, skipReason: 'unconfigured' };
  }
  const lockOwner = randomUUID();
  const locked = await tryAcquireWebhookLock(deps.workerDb, REKEY_LOCK_KEY, lockOwner, REKEY_SWEEP_TTL_SECONDS);
  if (!locked) return { ...outcome, skipped: true, skipReason: 'locked' };
  try {
    await reconcileTelegramDisplacements({ workerDb: deps.workerDb, runtime: deps.runtime, force: true }).catch((error: unknown) => {
      console.error('[telegram-webhook-rekey] reconcile displace', error instanceof Error ? error.name : typeof error);
    });
    const pages = Math.max(1, Math.floor(deps.maxPages ?? REKEY_PAGES));
    let after = rekeySweepCursors.get(current) ?? null;
    const seen = new Set<string>();
    for (let page = 0; page < pages; page += 1) {
      if (!(await tryAcquireWebhookLock(deps.workerDb, REKEY_LOCK_KEY, lockOwner, REKEY_SWEEP_TTL_SECONDS))) break;
      const { rows } = await sql<{ org_id: string; connection_id: string; chat_hook_rekey_after: Date | null }>`
        SELECT org_id, connection_id, chat_hook_rekey_after
        FROM ludy_kernel.telegram_chat_hook_rekey_due(${current}, ${REKEY_LIMIT}::int, ${after?.rekeyAt ?? null}::timestamptz, ${after?.orgId ?? null}::uuid, ${after?.id ?? null}::uuid)`.execute(deps.workerDb);
      if (rows.length === 0) {
        rekeySweepCursors.set(current, null);
        break;
      }
      let wrappedToSeen = false;
      let lockLost = false;
      for (const [index, row] of rows.entries()) {
        if (seen.has(row.connection_id)) {
          wrappedToSeen = true;
          continue;
        }
        seen.add(row.connection_id);
        if (index > 0) {
          if (!(await tryAcquireWebhookLock(deps.workerDb, REKEY_LOCK_KEY, lockOwner, REKEY_SWEEP_TTL_SECONDS))) {
            lockLost = true;
            break;
          }
        }
        const result = await rekeyOneTelegramWebhook(deps, adapter, current, derived.key, row).catch((error: unknown) => {
          console.error(`[telegram-webhook-rekey] connection ${row.connection_id.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
          return 'failed' as const;
        });
        if (result === 'rekeyed') outcome.rekeyed += 1;
        else if (result === 'failed') outcome.failed += 1;
      }
      if (lockLost) break;
      const last = rows.at(-1);
      if (!last || rows.length < REKEY_LIMIT || wrappedToSeen) {
        rekeySweepCursors.set(current, null);
        break;
      }
      after = { rekeyAt: last.chat_hook_rekey_after, orgId: last.org_id, id: last.connection_id };
      rekeySweepCursors.set(current, after);
    }
    const left = await countTelegramWebhookRekeyLeft(deps.workerDb, current);
    outcome.leftActive = left.leftActive;
    outcome.leftInactive = left.leftInactive;
    return outcome;
  } finally {
    await releaseWebhookLock(deps.workerDb, REKEY_LOCK_KEY, lockOwner).catch(() => undefined);
  }
}

export async function countTelegramWebhookRekeyLeft(workerDb: Db, currentKeyId?: string): Promise<{ leftActive: number; leftInactive: number }> {
  const { rows: counts } = await sql<{ key_id: string; active: string; inactive: string }>`
    SELECT key_id, active, inactive FROM ludy_kernel.telegram_chat_hook_rekey_counts()`.execute(workerDb);
  let leftActive = 0;
  let leftInactive = 0;
  for (const c of counts) {
    if (currentKeyId && c.key_id === currentKeyId) continue;
    leftActive += Number(c.active);
    leftInactive += Number(c.inactive);
  }
  return { leftActive, leftInactive };
}

const rekeyErrorLabel = (error: unknown): string =>
  error instanceof Error ? (error.message === 'TELEGRAM_BOT_LOCK_BUSY' ? 'TELEGRAM_BOT_LOCK_BUSY' : error.name) : typeof error;

async function rekeyOneTelegramWebhook(
  deps: TelegramWebhookRekeyDeps,
  adapter: ConversationAdapter,
  currentKeyId: string,
  derivedKey: Buffer,
  row: { org_id: string; connection_id: string },
): Promise<'rekeyed' | 'failed' | 'skipped'> {
  if (!adapter.chatHook) return 'skipped';
  const options = { actor: REKEY_ACTOR, orgId: row.org_id };
  const preWork = await deps.runtime.query<TelegramChatWork>('kernel.channel.telegram_chat_work', { connectionId: row.connection_id, action: 'enable', rekey: true }, options);
  if (preWork.action !== 'call' || !preWork.hook || !preWork.hookFp) return 'skipped';
  const preHookFp = preWork.hookFp;
  const failRetry = async (hookFp: string, reason?: string): Promise<'failed'> => {
    if (reason) console.error(`[telegram-webhook-rekey] connection ${row.connection_id.slice(0, 8)} ${reason}`);
    await markRekeyRetry(deps.runtime, row.org_id, row.connection_id, hookFp);
    return 'failed';
  };
  let opened: Opened;
  try {
    opened = await open({ runtime: deps.runtime, broker: deps.broker }, { orgId: row.org_id, connectionId: row.connection_id });
  } catch (error) {
    return failRetry(preHookFp, rekeyErrorLabel(error));
  }
  if (opened.kind === 'refused') return failRetry(preHookFp);
  try {
    const rawBotId = adapter.chatHookBotId?.(opened.secret) ?? null;
    const lockKey = botLockKeyOfId(rawBotId);
    const runLocked = async (renewLock?: () => Promise<boolean>): Promise<'rekeyed' | 'failed' | 'skipped'> => {
      const work = await deps.runtime.query<TelegramChatWork>('kernel.channel.telegram_chat_work', { connectionId: row.connection_id, action: 'enable', rekey: true }, options);
      if (work.action !== 'call' || !work.hook || !work.hookFp) return 'skipped';
      if (work.hookFp !== preHookFp || (work.expectedBotId && rawBotId && rawBotId !== work.expectedBotId)) {
        return 'skipped';
      }
      if (adapter.chatHookInfo) {
        const checkedAt = new Date().toISOString();
        let info: Awaited<ReturnType<NonNullable<ConversationAdapter['chatHookInfo']>>>;
        try {
          info = await adapter.chatHookInfo({ secret: opened.secret, hook: work.hook, baseUrl: deps.baseUrl });
        } catch (error) {
          return failRetry(work.hookFp, rekeyErrorLabel(error));
        }
        if (info.kind === 'failed') return failRetry(work.hookFp, info.code);
        if (info.url !== '' && info.matchesHook === false && info.matchesHookPath !== true) {
          const botId = validBotId(rawBotId);
          if (botId) {
            await deps.runtime.execute('kernel.channel.telegram_chat_displaced', { connectionId: row.connection_id, botId, takenAt: checkedAt }, { actor: SYSTEM, orgId: row.org_id });
          }
          return 'skipped';
        }
        if (renewLock) {
          let renewed: boolean;
          try {
            renewed = await renewLock();
          } catch (error) {
            return failRetry(work.hookFp, rekeyErrorLabel(error));
          }
          if (!renewed) return 'skipped';
        }
      }
      let answer: Awaited<ReturnType<NonNullable<ConversationAdapter['chatHook']>>>;
      try {
        answer = await adapter.chatHook!({ secret: opened.secret, on: true, hook: work.hook, baseUrl: deps.baseUrl, key: derivedKey, takenBotIds: work.takenBotIds ?? [] });
      } catch (error) {
        return failRetry(work.hookFp, rekeyErrorLabel(error));
      }
      if (answer.kind === 'failed') return failRetry(work.hookFp, answer.code);
      const recorded = await deps.runtime.execute<{ applied: boolean; displaceAt: string | null }>(
        'kernel.channel.telegram_chat_rekey_record',
        { connectionId: row.connection_id, hookFp: work.hookFp, hookKeyId: currentKeyId, ...(answer.botId ? { botId: answer.botId } : {}) },
        options,
      );
      if (recorded.applied) {
        await displaceAndAck(deps.runtime, deps.workerDb, row.org_id, row.connection_id, answer.botId, recorded.displaceAt, renewLock);
        return 'rekeyed';
      }
      return 'skipped';
    };
    return await (lockKey ? withBotWebhookLock(deps.workerDb, lockKey, runLocked, deps.botLockWaitMs) : runLocked());
  } catch (error) {
    return failRetry(preHookFp, rekeyErrorLabel(error));
  }
}

// A chat switch queued where this worker has no channel to make the call through: the attempt is recorded as failed, so the screen says so and
// nothing stays enabling with no job.
export async function failChatHook(runtime: Runtime, job: ConversationChatJob): Promise<void> {
  await runtime.execute('kernel.channel.telegram_chat_record', { connectionId: job.connectionId, action: job.on ? 'enable' : 'disable', outcome: 'failed', code: 'CHANNEL_NOT_CONFIGURED' }, { actor: SYSTEM, orgId: job.orgId });
}

// The jobs that read from a platform beyond the webhook (CV5b, #2329), on the same queue as a reply: ids only, never a name or a message.
export type ConversationSyncJob = { orgId: string; connectionId: string; action: 'history' } | { orgId: string; connectionId: string; action: 'profile'; identityId: string };

// The most chats one history read goes through, and the events one ingest call takes.
const HISTORY_CHATS = 20;
const INGEST_CHUNK = 200;

const PROFILE_TOKEN_EXPIRED_CODES: ReadonlySet<string> = new Set(['META_TOKEN_EXPIRED', 'TELEGRAM_TOKEN_REFUSED', 'ZALO_TOKEN']);
const PROFILE_NO_TOKEN_CODES: ReadonlySet<string> = new Set(['NO_PAGE_TOKEN', 'TELEGRAM_NO_TOKEN', 'ZALO_NO_TOKEN']);

// Reads one platform call's worth of what the webhook did not bring: the account's recent history (stored through the same idempotent
// ingest, with a gap recorded when it could not reach back far enough) or a customer's name. A refused credential is left for the
// reconnect; a failure worth trying again throws so the queue retries; nothing a platform said is logged, only counts and ids.
export async function runConversationSync(deps: SendDeps, job: ConversationSyncJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  if (job.action === 'profile') {
    const work = await deps.runtime.execute<ProfileWork>('kernel.conversation.profile_begin', { identityId: job.identityId, connectionId: job.connectionId }, options);
    if (work.action !== 'call' || !work.provider || !work.contactId) return 'none';
    const adapter = deps.adapter(work.provider);
    if (!adapter?.profile) return 'no_adapter';
    const opened = await open(deps, job);
    if (opened.kind === 'refused') {
      if (opened.expired && work.connectionVersion) {
        await expire(deps, { orgId: job.orgId, connectionId: job.connectionId }, 'owner_left', work.connectionVersion);
      }
      return 'refused';
    }
    let answer: Awaited<ReturnType<NonNullable<ConversationAdapter['profile']>>>;
    try {
      const telegramFileFetch =
        work.provider === 'telegram'
          ? egressFetch({
              httpsOnly: true,
              maxRedirects: 0,
              timeoutMs: AVATAR_FETCH_TIMEOUT_MS,
              maxBytes: AVATAR_RAW_DATA_URL_FIT_BYTES,
              overLimit: 'fail',
              ...deps.avatarEgress,
              hostAllowed: (h) => h.trim().toLowerCase().replace(/\.+$/, '') === 'api.telegram.org',
            })
          : undefined;
      answer = await adapter.profile({
        externalAccountId: opened.externalAccountId,
        secret: opened.secret,
        contactId: work.contactId,
        avatarMaxBytes: AVATAR_RAW_DATA_URL_FIT_BYTES,
        ...(telegramFileFetch ? { fileFetch: telegramFileFetch } : {}),
      });
    } catch {
      answer = { kind: 'failed', retry: true, code: 'ADAPTER_ERROR' };
    }
    if (answer.kind === 'ok') {
      let avatarDataUrl: string | null = null;
      let avatarRetry = false;
      if (answer.avatarBytes && answer.avatarBytes.byteLength > 0) {
        avatarDataUrl = encodeVerifiedAvatarBytes(answer.avatarBytes);
      } else if (typeof answer.avatarUrl === 'string' && answer.avatarUrl.trim() !== '') {
        const fetched = await fetchChannelAvatarResult(answer.avatarUrl, {
          ...(deps.avatarFetch ? { fetch: deps.avatarFetch } : {}),
          ...(deps.avatarEgress ? { egress: deps.avatarEgress } : {}),
        });
        if (fetched.kind === 'ok') avatarDataUrl = fetched.dataUrl;
        else if (fetched.kind === 'transient') avatarRetry = true;
      }
      await deps.runtime.execute(
        'kernel.conversation.profile_apply',
        {
          identityId: job.identityId,
          displayName: answer.displayName,
          avatarDataUrl,
          retry: false,
          ...(avatarRetry ? { avatarRetry: true } : {}),
        },
        options,
      );
      return answer.displayName ? 'named' : avatarDataUrl ? 'avatar' : avatarRetry ? 'avatar_retry' : 'no_name';
    }
    // Expired or missing connection credentials must never permanently stamp profile_checked_at / avatar_synced_at
    // and must expire the connection so it stops spinning sync_request every 10 minutes until reconnected (#11991).
    if (!answer.retry && answer.code && (PROFILE_TOKEN_EXPIRED_CODES.has(answer.code) || PROFILE_NO_TOKEN_CODES.has(answer.code))) {
      if (work.connectionVersion) {
        await expire(deps, { orgId: job.orgId, connectionId: job.connectionId }, 'token_expired', work.connectionVersion);
      }
      return 'refused';
    }
    // A refusal that asking again will not change is final (the customer is marked checked); the rest is asked again later.
    await deps.runtime.execute('kernel.conversation.profile_apply', { identityId: job.identityId, displayName: null, avatarDataUrl: null, retry: answer.retry }, options);
    return answer.retry ? 'retry' : 'failed';
  }
  const work = await deps.runtime.execute<HistoryWork>('kernel.conversation.history_begin', { connectionId: job.connectionId }, options);
  if (work.action !== 'call' || !work.provider || !work.since) return 'none';
  const adapter = deps.adapter(work.provider);
  if (!adapter?.history) return 'no_adapter';
  const opened = await open(deps, job);
  if (opened.kind === 'refused') return 'refused';
  let answer: Awaited<ReturnType<NonNullable<ConversationAdapter['history']>>>;
  const observedAt = work.observedAt ?? new Date().toISOString();
  try {
    answer = await adapter.history({
      externalAccountId: opened.externalAccountId,
      secret: opened.secret,
      since: new Date(work.since),
      maxChats: HISTORY_CHATS,
      ...(work.scopes ? { scopes: work.scopes } : {}),
      ...(work.uncertainComments ? { uncertainComments: work.uncertainComments } : {}),
      ...(work.uncertainPages ? { uncertainPages: work.uncertainPages } : {}),
      ...(work.uncertainPagesVersion ? { uncertainPagesVersion: work.uncertainPagesVersion } : {}),
    });
  } catch {
    answer = { kind: 'failed', retry: true, code: 'ADAPTER_ERROR' };
  }
  const uncertainRecord =
    answer.uncertainCheckedUntil !== undefined || answer.uncertainPages !== undefined || answer.uncheckableTargets !== undefined
      ? {
          uncertain: {
            ...(answer.uncertainCheckedUntil !== undefined ? { lastMessageId: answer.uncertainCheckedUntil } : {}),
            ...(answer.uncertainPages !== undefined ? { pages: answer.uncertainPages } : {}),
            ...(work.uncertainPagesVersion ? { expectedPagesVersion: work.uncertainPagesVersion } : {}),
            ...(work.observedAt ? { checkedAt: work.observedAt } : {}),
            ...(answer.uncheckableTargets !== undefined ? { uncheckableTargets: answer.uncheckableTargets } : {}),
          },
        }
      : {};
  if (answer.kind === 'failed') {
    // A provider that meters or adaptively schedules its polling (YouTube #3134, Google Business #6827) records its outcome and next poll,
    // and is never read again by the job's own retry: asking again at once would spend more of a quota or rate limit that is the failure.
    if (work.provider === 'youtube' || work.provider === 'google_business' || work.provider === 'tiktok_shop') {
      await deps.runtime.execute(
        'kernel.conversation.history_record',
        {
          connectionId: job.connectionId,
          complete: false,
          gapFrom: null,
          gapTo: null,
          quota: { units: Math.min(answer.units ?? 0, 1000), outcome: answer.retry ? 'retry' : 'final', newMessages: 0, blockedUntil: answer.quotaUntil ? answer.quotaUntil.toISOString() : null },
          ...uncertainRecord,
        },
        options,
      );
      return 'failed';
    }
    // Asked again by the job's retry, then by the next pass after an hour; a refusal that will not change waits for the reconnect.
    if (answer.retry) throw new Error('history read failed');
    return 'failed';
  }
  let stored = 0;
  const INGEST_RETRY_MAX = 3;
  try {
    for (let i = 0; i < answer.events.length; i += INGEST_CHUNK) {
      const chunk = answer.events.slice(i, i + INGEST_CHUNK);
      for (let attempt = 1; ; attempt++) {
        try {
          const ingested = await deps.runtime.execute<{ stored: number }>('kernel.conversation.ingest', { connectionId: job.connectionId, events: chunk, observedAt }, options);
          stored += ingested.stored;
          break;
        } catch (error) {
          if (error instanceof DomainError && error.code === 'RETRY' && attempt <= INGEST_RETRY_MAX) continue;
          throw error;
        }
      }
    }
  } catch (error) {
    if (work.provider !== 'youtube' && work.provider !== 'google_business' && work.provider !== 'tiktok_shop') throw error;
    // The platform was asked and its units are spent whatever happens after: they are counted, and the poll comes back by its own interval, never by the
    // job's retry (which would ask Google again, uncounted, while the store is failing).
    await deps.runtime.execute(
      'kernel.conversation.history_record',
      {
        connectionId: job.connectionId,
        complete: false,
        gapFrom: null,
        gapTo: null,
        quota: {
          units: Math.min(answer.units ?? 0, 1000),
          outcome: 'retry',
          newMessages: 0,
          blockedUntil: answer.quotaUntil ? answer.quotaUntil.toISOString() : null,
        },
      },
      options,
    );
    return 'failed';
  }
  await deps.runtime.execute(
    'kernel.conversation.history_record',
    {
      connectionId: job.connectionId,
      complete: answer.complete,
      gapFrom: answer.complete ? null : work.since,
      gapTo: answer.complete ? null : answer.oldest,
      ...(work.provider === 'youtube' || work.provider === 'google_business' || work.provider === 'tiktok_shop'
        ? { quota: { units: Math.min(answer.units ?? 0, 1000), outcome: 'ok' as const, newMessages: stored, blockedUntil: answer.quotaUntil ? answer.quotaUntil.toISOString() : null } }
        : {}),
      ...uncertainRecord,
    },
    options,
  );
  return answer.complete ? 'complete' : 'gap';
}

// The work the relay hands out each pass (ludy_kernel.conversation_sync_due, the worker login's): which connections' history is due,
// and which customers have no name yet, for the providers whose adapters can read them.
export async function dueConversationSync(workerDb: Db, providers: { history: string[]; profile: string[] }, limit = 50): Promise<ConversationSyncJob[]> {
  if (providers.history.length === 0 && providers.profile.length === 0) return [];
  const { rows } = await sql<{ kind: string; org_id: string; connection_id: string; identity_id: string | null }>`
    SELECT kind, org_id, connection_id, identity_id FROM ludy_kernel.conversation_sync_due(${providers.history}::text[], ${providers.profile}::text[], 60, ${limit})`.execute(workerDb);
  return rows.map((r) => (r.kind === 'history' ? { orgId: r.org_id, connectionId: r.connection_id, action: 'history' as const } : { orgId: r.org_id, connectionId: r.connection_id, action: 'profile' as const, identityId: r.identity_id as string }));
}

// Hands each due piece of work to the worker's queue through the command that marks it handed out and emits its event.
export async function requestConversationSync(runtime: Runtime, jobs: readonly ConversationSyncJob[]): Promise<number> {
  let queued = 0;
  for (const job of jobs) {
    const input = job.action === 'profile' ? { action: job.action, connectionId: job.connectionId, identityId: job.identityId } : { action: job.action, connectionId: job.connectionId };
    const result = await runtime.execute<{ queued: boolean }>('kernel.conversation.sync_request', input, { actor: SYSTEM, orgId: job.orgId });
    if (result.queued) queued++;
  }
  return queued;
}

// ---------------------------------------------------------------------------------------------------------------------
// Customers' images (CV5c, #2357). A message that carries an image is stored at once with its placeholder text and a pending
// conversation_attachment row holding the platform's address; the relay hands each pending row to this queue (ids only in the job), the job
// fetches the image through the egress guard and records the bytes, and the row's blob is deleted by the sweep below when the row goes.
// Nothing the platform sent (the address, a byte of the image) is logged, put in a job, an audit row or an event.
// ---------------------------------------------------------------------------------------------------------------------

export type ConversationAttachmentJob = { orgId: string; connectionId: string; action: 'attachment'; attachmentId: string };

export interface AttachmentDeps {
  runtime: Runtime;
  store: BlobStore;
  // The deployment's own list of media hosts (CHANNEL_ZALO_MEDIA_HOSTS); unset, each provider's own.
  hosts?: readonly string[] | undefined;
  // The deployment's own list of another provider's media hosts (CHANNEL_WHATSAPP_MEDIA_HOSTS, #3131); an empty list is the provider's own.
  providerHosts?: Readonly<Record<string, readonly string[]>> | undefined;
  // For an image given by a reference (#3131): the credential broker that opens the connection's token inside this job, and the provider's adapter that turns the
  // reference into bytes with it. Without them such an image is dropped (nothing can fetch it).
  broker?: CredentialBroker | undefined;
  adapter?: ((provider: string) => ConversationAdapter | undefined) | undefined;
  // Tests only: the egress guard's resolver, address check and port.
  egress?: FetchConversationImageOptions['egress'];
  // When true (production worker), enqueue Dy voice-note transcript / document summary after storing audio/file attachments (#9833).
  attachmentAiEnabled?: boolean;
}

// Fetches one pending image and records what came of it: 'stored', 'dropped' (the image will never be fetched), 'retry' (asked again by the
// relay after a few minutes, up to five tries), 'none' (nothing to do: the row is gone, stored, or its connection is not active), or
// 'ATTACHMENT_CONNECTION_MISMATCH' (wrong connection id in job, leaving the pending row untouched for its owning connection's job). The
// outcome string is for the log and carries no platform text.
export async function runConversationAttachment(deps: AttachmentDeps, job: ConversationAttachmentJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const source = await deps.runtime.query<AttachmentSource | null>('kernel.conversation.attachment_source', { attachmentId: job.attachmentId }, options);
  if (!source) return 'none';
  // Fail closed without deleting or mutating the pending attachment owned by source.connectionId when a job carries a different connectionId (#3152).
  if (source.connectionId !== job.connectionId) return 'ATTACHMENT_CONNECTION_MISMATCH';
  const failed = async (retry: boolean, code: string, keepRefusal = false): Promise<string> => {
    await deps.runtime.execute(
      'kernel.conversation.attachment_record',
      { outcome: 'failed', attachmentId: job.attachmentId, retry, code, ...(keepRefusal ? { keepRefusal: true } : {}) },
      options,
    );
    return retry ? 'retry' : keepRefusal ? 'failed' : 'dropped';
  };
  const hosts = mediaHostsOf(source.provider, deps.hosts, deps.providerHosts);
  const mediaKind = source.mediaKind ?? 'image';
  let got: Awaited<ReturnType<typeof fetchConversationAttachmentUrl>>;
  if (source.sourceUrl !== null) {
    got = await fetchConversationAttachmentUrl(source.sourceUrl, { hosts, mediaKind, ...(deps.egress ? { egress: deps.egress } : {}) });
  } else if (source.mediaRef !== null) {
    // The reference is turned into bytes by the adapter with the connection's sealed token, opened here and nowhere else; nothing of it is logged or put in a job.
    const adapter = deps.adapter?.(source.provider);
    if (!adapter?.media || !deps.broker) return failed(false, 'NO_MEDIA_ADAPTER');
    let opened: Opened;
    try {
      opened = await open({ runtime: deps.runtime, broker: deps.broker }, job);
    } catch {
      return failed(true, 'CREDENTIAL_ERROR');
    }
    if (opened.kind === 'refused') return failed(false, opened.code);
    // Defence in depth (#3152): refuse if the opened connection's provider disagrees with the attachment's provider before egress.
    if (opened.provider !== source.provider) return failed(false, 'ATTACHMENT_PROVIDER_MISMATCH');
    got = await fetchConversationAttachmentMedia(adapter, {
      externalAccountId: opened.externalAccountId,
      secret: opened.secret,
      mediaRef: source.mediaRef,
      hosts,
      mediaKind,
      ...(deps.egress ? { egress: deps.egress } : {}),
    });
  } else {
    return 'none';
  }
  if (got.kind === 'failed') return failed(got.retry, got.code, got.keepRefusal === true);
  const sha256 = sha256Hex(got.bytes);
  let generation: string;
  try {
    generation = await putFile(deps.store, source.storageKey, got.bytes, got.contentType, sha256);
  } catch (error) {
    // The key was reserved for these bytes alone, so other bytes under it mean the same key was written twice with different answers (a
    // retry of a job that already ran): the attachment is dropped and its blob deleted with the row. Anything else is the store failing.
    return failed(!(error instanceof BlobConflictError), error instanceof BlobConflictError ? 'STORE_CONFLICT' : 'STORE_ERROR');
  }
  const done = await deps.runtime.execute<{ recorded: boolean }>(
    'kernel.conversation.attachment_record',
    {
      outcome: 'stored',
      attachmentId: job.attachmentId,
      mediaKind: got.mediaKind,
      sha256,
      sizeBytes: got.bytes.byteLength,
      contentType: got.contentType,
      generation,
      width: got.width,
      height: got.height,
    },
    options,
  );
  if (done.recorded && deps.attachmentAiEnabled && (got.mediaKind === 'audio' || got.mediaKind === 'file')) {
    await deps.runtime.execute('kernel.conversation.attachment_ai_enqueue', { attachmentId: job.attachmentId }, options).catch((err) => {
      const code = err instanceof DomainError ? err.code : 'UNKNOWN';
      console.warn(`[conversations] attachment_ai_enqueue failed (${code})`);
    });
  }
  // A row that went while the bytes were being fetched (the customer was erased) recorded nothing; its blob is queued by its deletion.
  return done.recorded ? 'stored' : 'none';
}

// The pending images the relay hands out each pass (ludy_kernel.conversation_attachment_due, the worker login's). The same call drops the
// images that will never be fetched: older than six days, or tried five times.
export const ATTACHMENT_RETRY_SECONDS = 300;
export const ATTACHMENT_BATCH = 50;
export async function dueConversationAttachments(workerDb: Db): Promise<Array<{ orgId: string; connectionId: string; attachmentId: string }>> {
  const { rows } = await sql<{ org_id: string; attachment_id: string; connection_id: string }>`
    SELECT org_id, attachment_id, connection_id FROM ludy_kernel.conversation_attachment_due(${ATTACHMENT_BATCH}::int, ${ATTACHMENT_RETRY_SECONDS}::int)`.execute(workerDb);
  return rows.map((r) => ({ orgId: r.org_id, connectionId: r.connection_id, attachmentId: r.attachment_id }));
}

// Hands each due image to the queue through the command that marks it handed out and emits its event.
export async function requestConversationAttachments(runtime: Runtime, due: ReadonlyArray<{ orgId: string; attachmentId: string }>): Promise<number> {
  let queued = 0;
  for (const row of due) {
    const result = await runtime.execute<{ queued: boolean }>('kernel.conversation.attachment_request', { attachmentId: row.attachmentId }, { actor: SYSTEM, orgId: row.orgId });
    if (result.queued) queued++;
  }
  return queued;
}

// Deletes from the store the blobs whose rows are gone (ludy_kernel.conversation_blob_doomed: every path that deletes a row queued its
// key in the same transaction), then tells the database which are done. A key that could not be deleted stays leased for five minutes and
// is claimed again. At most once a minute, a batch at a time; `force` skips the wait (tests, and a purge that wants its blobs now).
// Returns how many blobs were deleted. A missing object is a success (the store's delete says nothing of it).
const BLOB_SWEEP_MS = 60_000;
const BLOB_SWEEP_BATCH = 200;
let lastBlobSweep = 0;
export async function sweepConversationBlobs(deps: { workerDb: Db; store: BlobStore; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastBlobSweep < BLOB_SWEEP_MS) return 0;
  lastBlobSweep = now;
  try {
    await sql`SELECT ludy_kernel.conversation_outbound_staging_sweep(100::int)`.execute(deps.workerDb);
  } catch (error) {
    const pgCode = (error as { code?: string } | null)?.code;
    // Ignore only undefined_function during rolling upgrades before migration applies.
    if (pgCode !== '42883') {
      console.error('[conversations-worker] staging sweep failed', pgCode ?? (error instanceof Error ? error.name : 'error'));
    }
  }
  let deleted = 0;
  for (let pass = 0; pass < 10; pass++) {
    const { rows } = await sql<{ blob_key: string }>`SELECT blob_key FROM ludy_kernel.conversation_blob_claim(${BLOB_SWEEP_BATCH}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;
    const done: string[] = [];
    for (const { blob_key: key } of rows) {
      try {
        await deps.store.delete(key);
        done.push(key);
      } catch {
        // Left to its lease; nothing of the key or the error goes to the log, only the count below.
      }
    }
    if (done.length > 0) await sql`SELECT ludy_kernel.conversation_blob_done(${done}::text[])`.execute(deps.workerDb);
    deleted += done.length;
    if (done.length < rows.length) {
      console.error(`[conversations] ${rows.length - done.length} blob(s) not deleted; claimed again after the lease`);
      break;
    }
    if (rows.length < BLOB_SWEEP_BATCH) break;
  }
  return deleted;
}

export interface ConversationJob {
  orgId: string;
  messageId: string;
  connectionId: string;
  action: 'reply' | 'hide';
  hideAttempt?: number;
  hideEventId?: string;
}

export interface SendDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  adapter: (provider: string) => ConversationAdapter | undefined;
  // Blob store used to read verified outbound reply attachments before sending (#13812).
  store?: BlobStore;
  // Optional overrides for customer avatar CDN fetches in profile sync tests (#11991).
  avatarFetch?: FetchAvatarDeps['fetch'];
  avatarEgress?: FetchAvatarDeps['egress'];
}

interface SealedChannelCredential {
  provider: string;
  externalAccountId: string;
  keyId: string;
  envelope: string;
}

type Opened = { kind: 'ok'; provider: string; externalAccountId: string; secret: string } | { kind: 'refused'; code: string; expired: boolean };

// The credential of a connection, opened here and nowhere else. kernel.channel.credential refuses once the member who connected
// the account may no longer use it or the connection is not active.
async function open(deps: Pick<SendDeps, 'runtime' | 'broker'>, job: { orgId: string; connectionId: string }): Promise<Opened> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  let sealed: SealedChannelCredential;
  try {
    sealed = await deps.runtime.query<SealedChannelCredential>('kernel.channel.credential', { connectionId: job.connectionId }, options);
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'CHANNEL_OWNER_LEFT' || error.code === 'CHANNEL_NOT_ACTIVE' || error.code === 'CHANNEL_NOT_FOUND')) {
      return { kind: 'refused', code: error.code, expired: error.code === 'CHANNEL_OWNER_LEFT' };
    }
    throw error;
  }
  const secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId: job.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId });
  return { kind: 'ok', provider: sealed.provider, externalAccountId: sealed.externalAccountId, secret };
}

const expire = async (deps: SendDeps, job: { orgId: string; connectionId: string }, reason: string, version: string): Promise<void> => {
  await deps.runtime.execute('kernel.channel.mark_expired', { connectionId: job.connectionId, reason, ifVersion: version }, { actor: SYSTEM, orgId: job.orgId });
};

// Sends one reply or hide. Returns what became of it, for the log: the message id is not text, but nothing else is logged.
export async function runConversationJob(deps: SendDeps, job: ConversationJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  if (job.action === 'hide') return runHide(deps, job);
  const work = await deps.runtime.execute<ReplyWork>('kernel.conversation.reply_begin', { messageId: job.messageId }, options);
  if (work.action !== 'call' || !work.callKey || !work.provider || !work.connectionId || !work.connectionVersion || !work.kind || !work.threadId || !work.contactId || work.text === undefined) return work.reason ?? 'none';
  const target = { orgId: job.orgId, connectionId: work.connectionId };
  const record = (result: unknown) => deps.runtime.execute('kernel.conversation.reply_record', { messageId: job.messageId, callKey: work.callKey, result }, options);
  // The call is begun, so a failure to open the credential must not leave the message sending: nothing went out yet, so it is a
  // failed call a person may send again.
  let opened: Opened;
  try {
    opened = await open(deps, target);
  } catch {
    await record({ kind: 'rejected', error: 'transient', code: 'CREDENTIAL_ERROR' });
    return 'credential_error';
  }
  if (opened.kind === 'refused') {
    await record({ kind: 'rejected', error: 'permission', code: opened.code });
    if (opened.expired) await expire(deps, target, 'owner_left', work.connectionVersion);
    return 'refused';
  }
  const adapter = deps.adapter(work.provider);
  if (!adapter) {
    await record({ kind: 'rejected', error: 'bad_request', code: 'NO_ADAPTER' });
    return 'no_adapter';
  }
  let outboundAttachments: OutboundConversationAttachment[] | undefined;
  if (work.attachments && work.attachments.length > 0) {
    if (!deps.store) {
      await record({ kind: 'rejected', error: 'bad_request', code: 'ATTACHMENT_STORE_MISSING' });
      return 'attachment_store_missing';
    }
    try {
      const loaded: OutboundConversationAttachment[] = [];
      for (const att of work.attachments) {
        const bytes = await readVerified(deps.store, { key: att.storageKey, generation: att.generation, sha256: att.sha256 }, att.sizeBytes);
        if (sniffConversationAttachment(bytes, att.mediaKind) !== att.contentType) {
          await record({ kind: 'rejected', error: 'bad_request', code: 'ATTACHMENT_TYPE_MISMATCH' });
          return 'attachment_type_mismatch';
        }
        loaded.push({ kind: att.mediaKind, contentType: att.contentType, fileName: att.fileName, bytes });
      }
      outboundAttachments = loaded;
    } catch {
      await record({ kind: 'rejected', error: 'transient', code: 'ATTACHMENT_READ_FAILED' });
      return 'attachment_read_failed';
    }
  }
  // A throw out of an adapter says nothing of whether the platform got the message: unclear, a person settles it.
  let answer;
  try {
    answer = await adapter.reply({
      externalAccountId: opened.externalAccountId,
      secret: opened.secret,
      kind: work.kind,
      threadId: work.threadId,
      postId: work.postId ?? null,
      contactId: work.contactId,
      lastInboundAt: work.lastInboundAt ?? null,
      text: work.text,
      ...(outboundAttachments ? { attachments: outboundAttachments } : {}),
      callKey: work.callKey,
      ...(work.isAutoReply ? { isAutoReply: true } : {}),
      ...(work.shareInfoCard ? { shareInfoCard: work.shareInfoCard } : {}),
    });
  } catch {
    answer = { kind: 'unknown' as const, code: 'ADAPTER_ERROR' };
  }
  await record(
    answer.kind === 'accepted'
      ? {
          kind: 'accepted',
          externalId: answer.externalId,
          ...(answer.externalIds ? { externalIds: [...answer.externalIds] } : {}),
          ...(answer.recipientId ? { recipientId: answer.recipientId } : {}),
        }
      : answer.kind === 'rejected'
        ? { kind: 'rejected', error: answer.error, ...(answer.code ? { code: answer.code } : {}), ...(answer.retryAt ? { retryAt: answer.retryAt.toISOString() } : {}) }
        : {
            kind: 'unknown',
            ...(answer.code ? { code: answer.code } : {}),
            ...(answer.externalIds ? { externalIds: [...answer.externalIds] } : {}),
          },
  );
  if (answer.kind === 'rejected' && answer.error === 'token_expired') await expire(deps, target, 'token_expired', work.connectionVersion);
  return answer.kind;
}

async function runHide(deps: SendDeps, job: ConversationJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const work = await deps.runtime.execute<HideWork>(
    'kernel.conversation.hide_begin',
    {
      messageId: job.messageId,
      ...(job.hideAttempt !== undefined ? { hideAttempt: job.hideAttempt } : {}),
      ...(job.hideEventId ? { eventId: job.hideEventId } : {}),
    },
    options,
  );
  if (work.action !== 'call' || !work.callKey || !work.provider || !work.connectionId || !work.connectionVersion || !work.externalMessageId || work.hidden === undefined) return 'none';
  const target = { orgId: job.orgId, connectionId: work.connectionId };
  const record = (result: unknown) => deps.runtime.execute('kernel.conversation.hide_record', { messageId: job.messageId, callKey: work.callKey, result }, options);
  // A credential that cannot be opened is a failed call a person may try again, not a hide left pending with no code.
  let opened: Opened;
  try {
    opened = await open(deps, target);
  } catch {
    await record({ kind: 'rejected', error: 'transient', code: 'CREDENTIAL_ERROR' });
    return 'credential_error';
  }
  if (opened.kind === 'refused') {
    await record({ kind: 'rejected', error: 'permission', code: opened.code });
    if (opened.expired) await expire(deps, target, 'owner_left', work.connectionVersion);
    return 'refused';
  }
  const adapter = deps.adapter(work.provider);
  if (!adapter?.hide) {
    await record({ kind: 'rejected', error: 'bad_request', code: 'NO_ADAPTER' });
    return 'no_adapter';
  }
  let answer;
  try {
    answer = await adapter.hide({ externalAccountId: opened.externalAccountId, secret: opened.secret, externalMessageId: work.externalMessageId, hidden: work.hidden, callKey: work.callKey });
  } catch {
    answer = { kind: 'unknown' as const, code: 'ADAPTER_ERROR' };
  }
  await record(
    answer.kind === 'done'
      ? { kind: 'done' }
      : answer.kind === 'rejected'
        ? { kind: 'rejected', error: answer.error, ...(answer.code ? { code: answer.code } : {}), ...(answer.retryAt ? { retryAt: answer.retryAt.toISOString() } : {}) }
        : { kind: 'unknown', ...(answer.code ? { code: answer.code } : {}) },
  );
  if (answer.kind === 'rejected' && answer.error === 'token_expired') await expire(deps, target, 'token_expired', work.connectionVersion);
  // Hiding is idempotent: an unclear answer is asked again by the job's retry, which begins the same call once more.
  if (answer.kind === 'unknown') throw new Error('hide outcome unknown');
  return answer.kind;
}

// The batches of threads one org's purge may take in one daily run, and the orgs one run reaches: a backlog (a long retention just
// shortened, a first run on old data) is worked off over days rather than in one long transaction chain.
const PURGE_ORGS = 200;
const PURGE_BATCHES_PER_ORG = 25;
const PURGE_BATCH = 200;

// The daily retention purge of the conversation core (CV6): each org that holds a resolved thread past its retention (an owner's choice of
// 6, 12 or 24 months, or none; the deployment default is 24; open/unresolved threads stay exempt, #6019), an erase tombstone older than 30 days, or an identity no thread or message names any more (#4381) gets the purge command in its own system context, in batches. A failing
// org is logged by name of the error and left for the next run, so one org cannot hold the others behind it. Returns the threads
// deleted. Nothing a customer wrote is read or logged: only counts.
export async function purgeExpiredConversations(deps: { runtime: Runtime; workerDb: Db }): Promise<number> {
  const { rows } = await sql<{ org_id: string }>`SELECT org_id FROM ludy_kernel.conversation_purge_due(${PURGE_ORGS}::int)`.execute(deps.workerDb);
  let threads = 0;
  for (const { org_id: orgId } of rows) {
    try {
      for (let batch = 0; batch < PURGE_BATCHES_PER_ORG; batch++) {
        const out = await deps.runtime.execute<{ threads: number; more: boolean }>('kernel.conversation.purge_expired', { limit: PURGE_BATCH }, { actor: SYSTEM, orgId });
        threads += out.threads;
        if (!out.more) break;
      }
    } catch (error) {
      console.error(`[conversations] retention purge of org ${orgId.slice(0, 8)} failed`, error instanceof Error ? error.name : 'error');
    }
  }
  return threads;
}

// The requests of Meta's data deletion callback that name conversations (ludy_kernel.conversation_deletion_*): for each open
// request that is due, the connections its keyed hash names are closed (as a platform's deletion closes them: the credential is
// forgotten) and their conversations erased, each in the connection's own org, then the request is completed. A request that names
// no connection is completed with none. Every step is idempotent, so a pass that dies half way is run again whole; a request that
// fails is put off five minutes in the database. Returns how many requests it completed.
export async function runConversationDeletions(deps: { runtime: Runtime; workerDb: Db }): Promise<number> {
  const { rows } = await sql<{ code: string; org_id: string | null; connection_id: string | null }>`
    SELECT code, org_id, connection_id FROM ludy_kernel.conversation_deletion_claim(50::int)`.execute(deps.workerDb);
  const byCode = new Map<string, Array<{ orgId: string; connectionId: string }>>();
  for (const row of rows) {
    const connections = byCode.get(row.code) ?? [];
    if (row.org_id && row.connection_id) connections.push({ orgId: row.org_id, connectionId: row.connection_id });
    byCode.set(row.code, connections);
  }
  let completed = 0;
  for (const [code, connections] of byCode) {
    try {
      for (const c of connections) {
        const options = { actor: SYSTEM, orgId: c.orgId };
        await deps.runtime.execute('kernel.channel.revoke_by_platform', { connectionId: c.connectionId }, options);
        await deps.runtime.execute('kernel.conversation.erase_connection', { connectionId: c.connectionId }, options);
      }
      await sql`SELECT ludy_kernel.conversation_deletion_complete(${code}, ${connections.length}::int)`.execute(deps.workerDb);
      completed++;
    } catch (error) {
      // By code only: nothing of the request or the connections goes to the log.
      console.error(`[conversations] deletion request ${code.slice(0, 8)} not completed`, error instanceof Error ? error.name : 'error');
      await sql`SELECT ludy_kernel.conversation_deletion_defer(${code})`.execute(deps.workerDb).catch(() => undefined);
    }
  }
  return completed;
}

// ---------------------------------------------------------------------------------------------------------------------
// Vy's drafts (CV8, #2310). The relay asks ludy_kernel.conversation_draft_due which new conversations to draft for, and hands each through
// kernel.conversation.draft_enqueue (a row requested and the event the draft queue takes, ids only); a member's "Vy soạn" makes the same event. The job
// reads the end of the thread (customer text: tainted), calls the model in packages/agent and records the answer as a system command, so the draft is the
// system's text, always tainted, and no org-chart agent writes anything. Nothing the customer or Vy wrote is logged or put in a job: ids and codes only.
// ---------------------------------------------------------------------------------------------------------------------

export type ConversationDraftJob = { orgId: string; draftId: string; conversationId: string };

export interface DraftDeps {
  runtime: Runtime;
  writer: Pick<ConversationWriter, 'draft'>;
  // The org's daily limits and the model's price (the extraction's): over the AI cost limit a draft is not asked for.
  limits?: UsageLimits | undefined;
  // The AI budget meter (#2382) the draft's model call counts against, as the system: the meter records each call, so this job records no cost of its own.
  meter?: AiMeter | undefined;
  // The existing per-minute budget of AI drafting (ai-draft-limit.ts): a model call is made only when it allows one for the org; no counter of this job's own.
  budget?: DraftBudget | undefined;
}

// Half of a decimal amount ("20" is "10.000000", "0.000003" is "0.000001"), rounded down at six decimals
// via decimal.js so a draft cap never exceeds half the org's daily AI cost limit.
export function halfOf(amount: string): string {
  const half = money(amount).div(2);
  if (half.isNegative()) return '0.000000';
  return half.toFixed(6, Decimal.ROUND_DOWN);
}

// Writes one requested draft: what became of it, as a short word for the log ('written', 'none', 'limit', 'error', or 'gone' when the draft was decided
// or went stale while the job waited). A failure of the model call, a refusal and a draft the checks refused leave no draft (the person writes the reply
// or asks again): they are not retried, so a failing endpoint costs one call per message, not a loop.
export async function runConversationDraft(deps: DraftDeps, job: ConversationDraftJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const none = (code: string) => deps.runtime.execute('kernel.conversation.draft_record', { outcome: 'none', draftId: job.draftId, code }, options);
  const source = await deps.runtime.query<DraftSource | null>('kernel.conversation.draft_source', { draftId: job.draftId }, options);
  if (!source) return 'gone';
  if (deps.limits) {
    // Drafts stop at half the org's daily AI cost limit, so a customer who writes a lot cannot use up what the org's invoice reading needs.
    const res = await deps.runtime.execute<UsageReserveResult>(
      'kernel.usage.reserve',
      { entries: [{ metric: 'ai_cost', limit: halfOf(deps.limits.ai_cost), amount: '0' }] },
      options,
    );
    if (!res.reserved) {
      await none('AI_LIMIT');
      return 'limit';
    }
  }
  // The org's per-minute budget of AI drafts (a draft a member asked for was already rationed per member by the API): over it, no draft now, and the
  // person can ask again. The ticket is per draft, so the per-member part never refuses an automatic draft.
  const ticket = deps.budget?.take(job.orgId, `vy:${job.draftId}`);
  if (ticket && !ticket.allowed) {
    await none('RATE_LIMITED');
    return 'rate';
  }
  let result: ReplyDraftResult | null = null;
  let budgetSpent = false;
  try {
    const request = {
      messages: source.messages,
      customerName: source.customerName,
      language: 'vi' as const,
      maxChars: source.maxChars,
      savedReplies: source.savedReplies,
      orgName: source.orgName,
      ...(source.postContext ? { postContext: source.postContext } : {}),
    };
    // The call counts against the org's AI budget of the month (the meter records its cost, so it still counts toward the daily cost limit above).
    result = deps.meter ? await withAiScope({ orgId: job.orgId, meter: deps.meter }, () => deps.writer.draft(request)) : await deps.writer.draft(request);
  } catch (error) {
    // The org's budget is spent (#2382): no draft now; the person writes the reply, and the books and everything that needs no AI go on.
    budgetSpent = error instanceof AiBudgetExhaustedError;
    // Any other failure (the model, the endpoint, the network): nothing of the error (it may quote the prompt) goes to the log.
  } finally {
    ticket?.release();
  }
  if (budgetSpent) {
    await none('AI_BUDGET');
    return 'budget';
  }
  if (!result) {
    await none('AI_ERROR');
    return 'error';
  }
  if (result.kind === 'none') {
    await none(result.code);
    return 'none';
  }
  const done = await deps.runtime.execute<{ recorded: boolean }>('kernel.conversation.draft_record', { outcome: 'written', draftId: job.draftId, body: result.body }, options);
  return done.recorded ? 'written' : 'gone';
}

// A draft asked for where this worker has no model (no AI endpoint is configured): settled at once as none, so the thread shows no waiting draft and
// nothing stays requested with no job.
export async function failUndraftable(runtime: Runtime, job: ConversationDraftJob): Promise<void> {
  await runtime.execute('kernel.conversation.draft_record', { outcome: 'none', draftId: job.draftId, code: 'AI_OFF' }, { actor: SYSTEM, orgId: job.orgId });
}

// ---------------------------------------------------------------------------------------------------------------------
// Dy's voice-note transcript & PDF/Office file summary (#9833). Shares QUEUES.conversationsDraft (`provider:ai` egress)
// with reply drafts. Reads stored bytes from BlobStore, verifies SHA-256, runs either ConversationAudioReader (metered
// by audio seconds) or sandbox text extraction + ConversationWriter.summarizeAttachment (metered by tokens), and records
// a tainted note or short error code via kernel.conversation.attachment_ai_record.
// ---------------------------------------------------------------------------------------------------------------------

export type ConversationAttachmentAiJob = {
  orgId: string;
  attachmentId: string;
  conversationId: string;
  mediaKind: 'audio' | 'file';
  action: 'attachment_ai';
  retry?: boolean;
};

export interface AttachmentAiDeps {
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
  writer?: Partial<Pick<ConversationWriter, 'summarizeAttachment'>> | null;
  transcribe?: { provider: TranscribeConfig; measurer?: MediaMeasurer | undefined } | null;
  limits?: UsageLimits | undefined;
  meter?: AiMeter | undefined;
  budget?: DraftBudget | undefined;
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

async function extractAttachmentText(extract: ExtractClient, contentType: string, bytes: Uint8Array): Promise<{ ok: true; text: string } | { ok: false; code: string }> {
  if (contentType === 'application/pdf') {
    const res = await extract.extract('pdf_text', bytes);
    return res.ok ? { ok: true, text: res.text } : { ok: false, code: 'EXTRACT_FAILED' };
  }
  if (contentType === DOCX_MIME) {
    const res = await extract.extract('docx_text', bytes);
    return res.ok ? { ok: true, text: res.text } : { ok: false, code: 'EXTRACT_FAILED' };
  }
  if (contentType === XLSX_MIME) {
    const res = await extract.extract('xlsx_text', bytes);
    return res.ok ? { ok: true, text: res.text } : { ok: false, code: 'EXTRACT_FAILED' };
  }
  if (contentType === PPTX_MIME) {
    const res = await extract.extract('pptx_pages_text', bytes);
    if (!res.ok) return { ok: false, code: 'EXTRACT_FAILED' };
    const joined = res.pages
      .filter((page) => !page.hidden)
      .map((page) => [page.text.trim(), page.notes.trim()].filter((part) => part !== '').join('\n'))
      .filter((part) => part !== '')
      .join('\n\n');
    return { ok: true, text: joined };
  }
  return { ok: false, code: 'UNSUPPORTED_FORMAT' };
}

async function measureAudioSeconds(source: AttachmentAiSource, bytes: Uint8Array, measurer?: MediaMeasurer): Promise<number> {
  if (measurer?.configured) {
    try {
      const seconds = await measurer.measureBytes('audio', bytes);
      if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
    } catch {
      // Fall back to metadata or conservative byte-rate estimate when media probe cannot read the container.
    }
  }
  const byteRateEstimate = Math.max(1, Math.min(3_600, Math.ceil(source.sizeBytes / 16_000)));
  if (source.durationSeconds && source.durationSeconds > 0) {
    return Math.min(3_600, Math.max(source.durationSeconds, byteRateEstimate));
  }
  return byteRateEstimate;
}

export async function runConversationAttachmentAi(deps: AttachmentAiDeps, job: ConversationAttachmentAiJob): Promise<string> {
  const options = { actor: SYSTEM, orgId: job.orgId };
  const fail = (code: string) =>
    deps.runtime.execute('kernel.conversation.attachment_ai_record', { outcome: 'failed', attachmentId: job.attachmentId, code }, options);
  const source = await deps.runtime.execute<AttachmentAiSource | null>(
    'kernel.conversation.attachment_ai_begin',
    { attachmentId: job.attachmentId, ...(job.retry ? { retry: true } : {}) },
    options,
  );
  if (!source) return 'gone';
  if (source.mediaKind === 'audio' && !deps.transcribe?.provider) {
    await fail('AI_OFF');
    return 'ai_off';
  }
  if (source.mediaKind === 'file' && !deps.writer?.summarizeAttachment) {
    await fail('AI_OFF');
    return 'ai_off';
  }
  if (deps.limits) {
    const res = await deps.runtime.execute<UsageReserveResult>(
      'kernel.usage.reserve',
      { entries: [{ metric: 'ai_cost', limit: halfOf(deps.limits.ai_cost), amount: '0' }] },
      options,
    );
    if (!res.reserved) {
      await fail('AI_LIMIT');
      return 'limit';
    }
  }
  const ticket = deps.budget?.take(job.orgId, `dy-att:${job.attachmentId}`);
  if (ticket && !ticket.allowed) {
    await fail('RATE_LIMITED');
    return 'rate';
  }
  let bytes: Uint8Array | null = null;
  try {
    try {
      bytes = await readVerified(
        deps.store,
        { key: source.storageKey, generation: source.generation, sha256: source.sha256 },
        conversationAttachmentMaxBytes(source.mediaKind),
      );
    } catch {
      await fail('BLOB_UNAVAILABLE');
      return 'blob_error';
    }

    if (source.mediaKind === 'audio') {
      const transcribe = deps.transcribe!;
      const lengthSeconds = await measureAudioSeconds(source, bytes, transcribe.measurer);
      const reader = new ConversationAudioReader(transcribe.provider);
      let transcript = '';
      try {
        const out = deps.meter
          ? await withAiScope({ orgId: job.orgId, meter: deps.meter }, () =>
              reader.readVoiceNote({ audio: bytes!, mimeType: source.contentType, language: 'vi', lengthSeconds, offsetSeconds: 0 }),
            )
          : await reader.readVoiceNote({ audio: bytes, mimeType: source.contentType, language: 'vi', lengthSeconds, offsetSeconds: 0 });
        transcript = out.transcript;
      } catch (error) {
        if (error instanceof AiBudgetExhaustedError) {
          await fail('AI_BUDGET');
          return 'budget';
        }
        if (error instanceof TranscriptionError && error.kind === 'invalid_request') {
          await fail('UNSUPPORTED_FORMAT');
          return 'unsupported';
        }
        await fail('AI_ERROR');
        return 'error';
      }
      if (transcript.trim() === '') {
        await fail('EMPTY_TRANSCRIPT');
        return 'empty';
      }
      const done = await deps.runtime.execute<{ recorded: boolean }>(
        'kernel.conversation.attachment_ai_record',
        { outcome: 'ready', attachmentId: job.attachmentId, note: transcript },
        options,
      );
      return done.recorded ? 'ready' : 'gone';
    }

    let extracted: { ok: true; text: string } | { ok: false; code: string };
    try {
      extracted = await extractAttachmentText(deps.extract, source.contentType, bytes);
    } catch {
      await fail('EXTRACT_FAILED');
      return 'extract_error';
    }
    if (!extracted.ok) {
      await fail(extracted.code);
      return 'extract_failed';
    }
    if (extracted.text.trim() === '') {
      await fail('EMPTY_DOCUMENT');
      return 'empty';
    }
    let summaryResult: AttachmentSummaryResult;
    try {
      const writer = deps.writer!;
      const request = { text: extracted.text, fileName: source.fileName, contentType: source.contentType, language: 'vi' as const };
      summaryResult = deps.meter
        ? await withAiScope({ orgId: job.orgId, meter: deps.meter }, () => writer.summarizeAttachment!(request))
        : await writer.summarizeAttachment!(request);
    } catch (error) {
      if (error instanceof AiBudgetExhaustedError) {
        await fail('AI_BUDGET');
        return 'budget';
      }
      await fail('AI_ERROR');
      return 'error';
    }
    if (summaryResult.kind === 'none') {
      await fail(summaryResult.code === 'EMPTY' ? 'EMPTY_DOCUMENT' : 'SUMMARY_REFUSED');
      return 'refused';
    }
    const done = await deps.runtime.execute<{ recorded: boolean }>(
      'kernel.conversation.attachment_ai_record',
      { outcome: 'ready', attachmentId: job.attachmentId, note: summaryResult.summary },
      options,
    );
    return done.recorded ? 'ready' : 'gone';
  } finally {
    bytes?.fill(0);
    ticket?.release();
  }
}

export async function failAttachmentAiUnconfigured(runtime: Runtime, job: Pick<ConversationAttachmentAiJob, 'orgId' | 'attachmentId'>): Promise<void> {
  await runtime.execute(
    'kernel.conversation.attachment_ai_record',
    { outcome: 'failed', attachmentId: job.attachmentId, code: 'AI_OFF' },
    { actor: SYSTEM, orgId: job.orgId },
  );
}

export async function resetAttachmentAiUnconfigured(runtime: Runtime, job: Pick<ConversationAttachmentAiJob, 'orgId' | 'attachmentId'>): Promise<void> {
  await runtime.execute(
    'kernel.conversation.attachment_ai_record',
    { outcome: 'reset', attachmentId: job.attachmentId },
    { actor: SYSTEM, orgId: job.orgId },
  );
}

// Drafts that outlived their time (ludy_kernel.conversation_draft_sweep, the worker login's): a request the job never answered is settled after 15
// minutes, and a live draft nobody opened loses its text after 7 days. The relay runs it whether or not a model is configured: the text of a draft is
// customer-derived, and it must not outlive its week in a deployment that switched the model off (ADR-0041). Not more often than every ten seconds.
export async function sweepConversationDrafts(deps: { workerDb: Db; now?: () => number; force?: boolean }): Promise<{ settled: number; expired: number }> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastDraftSweep < DRAFT_DUE_MS) return { settled: 0, expired: 0 };
  lastDraftSweep = now;
  const { rows } = await sql<{ settled: number; expired: number }>`SELECT settled, expired FROM ludy_kernel.conversation_draft_sweep()`.execute(deps.workerDb);
  return rows[0] ?? { settled: 0, expired: 0 };
}

// The "you are replying" markers that expired more than five minutes ago (ludy_kernel.conversation_composing_sweep, the worker login's, CV3): readers
// ignore a marker after its 60 seconds, so this only keeps the table small. Not more often than every ten seconds; runs in every deployment.
let lastComposingSweep = 0;
export async function sweepConversationComposing(deps: { workerDb: Db; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastComposingSweep < DRAFT_DUE_MS) return 0;
  lastComposingSweep = now;
  const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.conversation_composing_sweep() AS n`.execute(deps.workerDb);
  return rows[0]?.n ?? 0;
}

// The durable first-seen keys of WhatsApp webhook events past their 8 days (7 days of event age plus the clock skew; ludy_kernel.conversation_inbound_first_seen_purge, the worker login's, #5085): a key
// only matters while a retry or an unparked notice of its event can still arrive. A batch at a time, not more often than every ten seconds; runs in every deployment.
let lastFirstSeenPurge = 0;
export async function purgeInboundFirstSeen(deps: { workerDb: Db; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastFirstSeenPurge < DRAFT_DUE_MS) return 0;
  lastFirstSeenPurge = now;
  const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.conversation_inbound_first_seen_purge(1000::int) AS n`.execute(deps.workerDb);
  return rows[0]?.n ?? 0;
}

// The new conversations to draft for (ludy_kernel.conversation_draft_due, the worker login's), at most a few at a time and not more often than every
// ten seconds: each costs a model call.
const DRAFT_DUE_MS = 10_000;
let lastDraftSweep = 0;
const DRAFT_BATCH = 5;
let lastDraftDue = 0;
export async function requestDueConversationDrafts(deps: { runtime: Runtime; workerDb: Db; now?: () => number; force?: boolean }): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastDraftDue < DRAFT_DUE_MS) return 0;
  lastDraftDue = now;
  const { rows } = await sql<{ org_id: string; conversation_id: string }>`SELECT org_id, conversation_id FROM ludy_kernel.conversation_draft_due(${DRAFT_BATCH}::int)`.execute(deps.workerDb);
  let queued = 0;
  for (const row of rows) {
    const result = await deps.runtime.execute<{ queued: boolean }>('kernel.conversation.draft_enqueue', { conversationId: row.conversation_id }, { actor: SYSTEM, orgId: row.org_id });
    if (result.queued) queued++;
  }
  return queued;
}
