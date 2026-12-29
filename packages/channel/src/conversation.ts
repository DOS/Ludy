// SPDX-License-Identifier: AGPL-3.0-only
// Conversations on a channel (issue #2303, plan docs/plan/conversations.md sections 6 and 7): what a platform's notice says
// in the core's own words, and how a reply or a hide goes out. A provider's adapter parses its signed notice into events
// and answers a reply with accepted, rejected (typed) or unknown. No platform send call has an idempotency key, so a reply
// is never retried by the caller after an unknown answer.
import { randomBytes } from 'node:crypto';
import type { WhatsAppTemplateSendInput, WhatsAppTemplateSendResult } from './whatsapp-conversation.ts';

export type ConversationKindId = 'comment_thread' | 'direct' | 'email' | 'lead';
export type ConversationAttachmentKind = 'image' | 'audio' | 'video' | 'file';

export type InboundConversationAttachment = (
  | { kind: ConversationAttachmentKind; url: string }
  | { kind: ConversationAttachmentKind; mediaRef: string }
) & {
  fileName?: string | undefined;
  durationSeconds?: number | undefined;
};

// A Meta Lead Ads webhook reference (#8175): ids and timestamp only; zero form answers travel in the webhook or job payload.
export interface InboundLeadRef {
  leadgenId: string;
  pageId: string;
  formId?: string | undefined;
  adId?: string | undefined;
  createdAt: string;
}

// One thing a notice told us. `contact` is the customer of the thread; `direction` out is the org's own message seen from
// the platform's inbox (an echo).
export interface InboundConversationEvent {
  kind: ConversationKindId;
  threadId: string;
  postId?: string | undefined;
  messageId: string;
  direction: 'in' | 'out';
  contact: { id: string; name?: string | undefined };
  text: string;
  at: string;
  removed?: boolean | undefined;
  // A comment edited or hidden on the platform (CV2, #2307: Meta's feed webhook verbs `edited`, `hide` and `unhide`, and `is_hidden` on reconcile).
  edited?: boolean | undefined;
  hidden?: boolean | undefined;
  // A hide or unhide notice that carried no comment text: updates an existing comment when found, and never creates a blank one when not.
  hiddenOnly?: boolean | undefined;
  // Explicit comment moderation verb (`hide` or `unhide`) from the platform, even when the webhook echoes the comment text:
  // never re-triggers inbound comment automation (anti-sniping auto-hide or keyword comment-to-DM).
  moderation?: boolean | undefined;
  // A reply fetched from a deferred thread outside the main poll pages: attaches only when the thread still exists in storage,
  // so a thread erased since the poll deferred it is never recreated by a co-commenter's reply.
  existingOnly?: boolean | undefined;
  // The images the message carries (CV5c, #2357): by the platform's address, or, where the bytes need the connection's token (WhatsApp's media id,
  // #3131), by a provider-scoped reference that is not a URL and holds no token (exactly one of `url` and `mediaRef`). Either is personal data the worker
  // uses once and the core clears, so it is never logged, never put in a job and never kept past the fetch (six days at the most).
  attachments?: InboundConversationAttachment[] | undefined;
  // The platform says a message the org sent did not reach the customer (WhatsApp's status `failed`, #3131): the stored outbound message with this id is
  // marked failed with this short code. Carries no text and never creates a message.
  deliveryFailed?: { code: string } | undefined;
  // How long the platform lets this thread be answered after the customer's last message, when that differs from the provider's own rule
  // (Telegram Business: 24 hours for a business chat, none for a bot chat; #3191). Whole hours, 1 to 720.
  replyWindowHours?: number | undefined;
  // Meta Click-to-Message ad id from an inbound messaging referral (#6825): opaque validated id, inbound-only, never sent back to Meta.
  referralAdId?: string | undefined;
  // Whether the platform marked this inbound sender/message as a bot or app (#6830): prevents away auto-reply loops.
  fromBot?: boolean | undefined;
  // Read-only marketplace order reference when a buyer chat thread concerns a TikTok Shop order (#8186): validated order id only, zero buyer PII.
  marketplaceOrderNo?: string | undefined;
}

// A change in a business account's connection to a bot (Telegram Business, #3191), as the platform told it. The id is the platform's
// business connection id and `userId` the account's own user; `canReply` is the bot's right to send and `enabled` whether the connection is active.
export interface ConversationBusinessState {
  id: string;
  userId: string;
  name?: string | undefined;
  // The account's @username (unique on Telegram), so an owner can tell their own account from a stranger who wears the same name.
  username?: string | undefined;
  // Telegram's event timestamp in Unix seconds, used as fallback ordering when no update_id is present.
  date?: number | undefined;
  // Monotonic Telegram Update.update_id, used to order business_connection changes even when BusinessConnection.date is unchanged.
  updateId?: number | undefined;
  canReply: boolean;
  enabled: boolean;
}

// A verified notice: the platform's own account id (a Page, an Instagram account, an OA), from which the worker finds the
// connections, and the events. The org never comes from a notice.
export interface ConversationNotice {
  accountId: string;
  events: InboundConversationEvent[];
  // The sandbox only: the one connection its notice is for. Its account id is a key a member chose, so two orgs may pick the
  // same one, and a demo comment must reach only the connection it was made on. A platform's notice never has it.
  connectionId?: string | undefined;
  // Telegram Business (#3191): the business connection the events came through, so the core stores them only while its stored state lists that
  // connection as enabled; and a change of that state, which the worker records through the connection's own command, never by itself.
  businessConnectionId?: string | undefined;
  businessState?: ConversationBusinessState | undefined;
  // Meta Lead Ads webhook references (#8175): ids and timestamp only; worker fetches full form answers via Graph API.
  leads?: InboundLeadRef[] | undefined;
}

export class ConversationNoticeError extends Error {
  readonly reason: 'malformed' | 'signature';
  constructor(reason: 'malformed' | 'signature') {
    super(reason);
    this.name = 'ConversationNoticeError';
    this.reason = reason;
  }
}

export type ConversationErrorKind = 'token_expired' | 'permission' | 'bad_request' | 'rate_limited' | 'transient';

export type ConversationCallResult =
  // `recipientId`: for a comment private reply, the customer's PSID/IGSID returned by the platform so follow-up DMs link to the thread.
  // `externalIds`: all platform message IDs produced by a multi-part reply (text + attachments) for echo dedupe and partial failure tracking (#13812).
  | { kind: 'accepted'; externalId: string; externalIds?: readonly string[]; recipientId?: string }
  | { kind: 'rejected'; error: ConversationErrorKind; code?: string; retryAt?: Date }
  | { kind: 'unknown'; code?: string; externalIds?: readonly string[] };

export interface OutboundConversationAttachment {
  kind: 'image' | 'file' | 'video';
  contentType: string;
  fileName: string | null;
  bytes: Uint8Array;
}

export interface ConversationReplyInput {
  externalAccountId: string;
  // The opened credential (the provider's own JSON); never logged or stored by the adapter.
  secret: string;
  kind: ConversationKindId;
  // The thread's platform id, the post it is under (comment threads) and the person it is with.
  threadId: string;
  postId: string | null;
  contactId: string;
  text: string;
  // Validated outbound attachments uploaded and stored in ludy_kernel.conversation_attachment (#13812).
  attachments?: readonly OutboundConversationAttachment[] | undefined;
  // When the customer last sent a message in this thread (ISO 8601), so a direct-message adapter can pick standard vs human-agent messaging.
  lastInboundAt?: string | null | undefined;
  // The deterministic key of the call, for the platform's own record and the tests.
  callKey: string;
  // Whether this outbound message is an automated away reply (#6830): enforces strict standard window (never HUMAN_AGENT).
  isAutoReply?: boolean | undefined;
  // Fixed Zalo OA share-info card payload (#8183): owner-configured title/subtitle (never AI text), sent via request_user_info template inside the active free window.
  shareInfoCard?: { title: string; subtitle: string } | undefined;
}

export interface ConversationHideInput {
  externalAccountId: string;
  secret: string;
  // The comment's platform id.
  externalMessageId: string;
  hidden: boolean;
  callKey: string;
}

export type ConversationHideResult =
  | { kind: 'done' }
  | { kind: 'rejected'; error: ConversationErrorKind; code?: string; retryAt?: Date }
  | { kind: 'unknown'; code?: string };

// The name and optional avatar a platform gives a customer (CV5b #2329, #11991). Read once per customer, never again once known or definitively absent.
export interface ConversationProfileInput {
  externalAccountId: string;
  secret: string;
  contactId: string;
  // Maximum raw avatar bytes accepted when an adapter downloads the image directly with its connection credential (Telegram, #11991).
  avatarMaxBytes?: number | undefined;
  // Optional egress-guarded fetch (DNS-pinned public IP, no redirects, byte cap) used for credentialed avatar file downloads (Telegram, #11991).
  fileFetch?: ((input: string, init?: RequestInit) => Promise<Response>) | undefined;
}
export type ConversationProfileResult =
  // `displayName` is null when the platform has no name for the person (a definitive answer: it is not asked again).
  // `avatarUrl` is a public CDN HTTPS URL for the worker's SSRF-guarded downloader; `avatarBytes` carries raw image bytes when the download URL contains a credential (Telegram).
  | { kind: 'ok'; displayName: string | null; avatarUrl?: string | null | undefined; avatarBytes?: Uint8Array | null | undefined }
  // `retry`: worth asking again later (a network failure, a rate limit); else a refusal that asking again will not change.
  | { kind: 'failed'; retry: boolean; code?: string };

export interface ConversationDeferredThread {
  id: string;
  videoId: string;
  since: string;
  // Where the thread's replies stopped (#3143): the next page of the replies list, read first at the next poll.
  pageToken?: string;
}

// Pagination cursor state carried across polls for adapters whose moderation status checks span multiple pages (YouTube, #2331).
export interface ConversationUncertainPageState {
  heldPageToken?: string;
  targets?: Record<string, string>;
  preferTargets?: boolean;
  deferredThreads?: ConversationDeferredThread[];
}

// The recent history of the account's chats, read to fill what the webhook did not bring (CV5b, #2329).
export interface ConversationHistoryInput {
  externalAccountId: string;
  secret: string;
  // Nothing older than this is read or returned: a message of an erased customer must not come back (the erase tombstone lasts longer
  // than this window), and the platform's own media and retries are shorter-lived than it.
  since: Date;
  // The most chats read in one pass.
  maxChats: number;
  // Granted OAuth scopes of the connection, when the adapter uses them to scope webhook re-subscription or skip comment reads on DM-only grants.
  scopes?: readonly string[] | undefined;
  // Comment ids on this connection currently in hide_uncertain so adapters that default list endpoints to
  // published comments (YouTube) can check confirmed moderationStatus by id within the poll budget.
  uncertainComments?: readonly { messageId: string; threadId: string; postId: string | null }[] | undefined;
  // Saved pageTokens from prior polls when uncertain comments or heldForReview exceed one page (#2331).
  uncertainPages?: ConversationUncertainPageState | undefined;
  uncertainPagesVersion?: string | undefined;
}
export interface ConversationUncheckableTarget {
  target: string;
  messageIds: string[];
  permanent: boolean;
}
export type ConversationHistoryResult =
  // `complete`: every chat read reached back to `since` (or its beginning), so no gap is left; `oldest` is the date of the oldest
  // message that was read (null when none).
  // `units`: the platform's quota units the pass spent, for a provider that meters its API (YouTube, #3134); the kernel counts them against the day's budget.
  // `quotaUntil`: when a partial pass hit YouTube's quota mid-way after reading events, keep the events and block further calls until reset.
  | {
      kind: 'ok';
      events: InboundConversationEvent[];
      complete: boolean;
      oldest: string | null;
      units?: number;
      quotaUntil?: Date;
      uncertainCheckedUntil?: string | null;
      uncertainPages?: ConversationUncertainPageState;
      uncheckableTargets?: ConversationUncheckableTarget[];
    }
  // `quotaUntil`: the platform refused for its quota, which resets at that time; nothing is asked before it.
  | {
      kind: 'failed';
      retry: boolean;
      code?: string;
      units?: number;
      quotaUntil?: Date;
      uncertainCheckedUntil?: string | null;
      uncertainPages?: ConversationUncertainPageState;
      uncheckableTargets?: ConversationUncheckableTarget[];
    };

// Turning a provider's chats on or off at the platform (Telegram bot chats, #3132): the webhook is pointed at the deployment or taken away. The
// adapter builds the webhook's address and secret from the connection's hook, the deployment's public address and the key the broker derives for
// the purpose, and logs and returns none of them; the worker only hands them over.
export interface ConversationChatHookInput {
  // The opened credential (the provider's own JSON).
  secret: string;
  on: boolean;
  hook: string;
  baseUrl: string;
  key: Buffer | null;
  // The bots the org's other connections already answer chats with (one bot has one webhook).
  takenBotIds: readonly string[];
}
export type ConversationChatHookResult =
  // `botId`: the bot's public number, kept on the connection so a second connection of the same bot is refused.
  | { kind: 'done'; botId: string | null }
  | { kind: 'failed'; retry: boolean; code: string };
export type ConversationChatHookInfoResult = { kind: 'ok'; url: string; matchesHook?: boolean; matchesHookPath?: boolean } | { kind: 'failed'; retry: boolean; code: string };

// The bytes of an image the platform gave only by a reference (`mediaRef`, #3131), read with the connection's sealed credential inside the fetch job.
export interface ConversationMediaInput {
  externalAccountId: string;
  secret: string;
  // The reference the notice carried: a provider-scoped id, never a URL and never a token.
  mediaRef: string;
  // The fetch the bytes call goes through: the kernel's egress guard (public addresses, the connection pinned to the checked address, the platform's media
  // hosts only, https only, no redirect followed, a byte cap). An adapter sends its token only through it, and only to a host of its own list.
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  // The most bytes the guard lets through; the adapter refuses a declared size above it before the call.
  maxBytes: number;
  // The hosts the platform's media may be fetched from (a suffix of a host name, matched on a label boundary): the adapter refuses an address outside them
  // before it sends its token anywhere, and the guard checks the same list on its side.
  hosts: readonly string[];
}
export type ConversationMediaResult =
  | { kind: 'ok'; bytes: Uint8Array }
  // retry: asking again may succeed (a timeout, the platform's error, a rate limit); else the image is dropped for good. `code` is a short code, never a platform's words.
  | { kind: 'failed'; retry: boolean; code: string };

// Reading one Telegram Business connection back from Telegram (#3224): a business message named a connection Ludy never recorded (the owner added the chatbot in
// Telegram before turning chats on in Ludy), so the worker asks once. The answer is the same state a `business_connection` update would have brought.
export interface ConversationBusinessLookupInput {
  // The opened credential (the provider's own JSON).
  secret: string;
  // The business connection id the message named.
  businessConnectionId: string;
}
export type ConversationBusinessLookupResult =
  | { kind: 'ok'; state: ConversationBusinessState }
  // `retry` is for the log only: the worker asks again no sooner than its window, whatever the answer. `code` is a short code, never a platform's words or an address.
  | { kind: 'failed'; retry: boolean; code: string };

// One tainted question/answer pair from a Meta Lead Ads form submission (#8175).
export interface ConversationLeadField {
  name: string;
  values: string[];
}
export interface ConversationLeadData {
  leadgenId: string;
  createdAt: string | null;
  formId: string | null;
  formName: string | null;
  adId: string | null;
  adName: string | null;
  fields: ConversationLeadField[];
}
export interface ConversationLeadInput {
  externalAccountId: string;
  // The opened credential (the provider's own JSON); never logged or stored by the adapter.
  secret: string;
  leadgenId: string;
}
export type ConversationLeadResult =
  | { kind: 'ok'; lead: ConversationLeadData }
  // `code` is a short code, never Meta's message text or customer PII.
  | { kind: 'failed'; retry: boolean; code: string };

// What a provider can do with a conversation. Hide is idempotent on the platforms that have it, so it may be repeated.
export interface ConversationAdapter {
  readonly provider: string;
  reply(input: ConversationReplyInput): Promise<ConversationCallResult>;
  hide?(input: ConversationHideInput): Promise<ConversationHideResult>;
  profile?(input: ConversationProfileInput): Promise<ConversationProfileResult>;
  history?(input: ConversationHistoryInput): Promise<ConversationHistoryResult>;
  // An image the platform gave by a reference (#3131): the adapter turns it into bytes with the credential; the caller checks the bytes (type, size) itself.
  media?(input: ConversationMediaInput): Promise<ConversationMediaResult>;
  chatHook?(input: ConversationChatHookInput): Promise<ConversationChatHookResult>;
  chatHookInfo?(input: { secret: string; hook?: string; baseUrl?: string }): Promise<ConversationChatHookInfoResult>;
  chatHookBotId?(secret: string): string | null;
  // A Telegram Business connection Ludy has no record of, read back with the bot's own token (#3224).
  businessConnection?(input: ConversationBusinessLookupInput): Promise<ConversationBusinessLookupResult>;
  // Fetches full Meta Lead Ads submission details (`GET /{leadgen_id}`) with the Page's sealed token (#8175).
  fetchLead?(input: ConversationLeadInput): Promise<ConversationLeadResult>;
  // Sends one pre-approved WhatsApp Business outbound template message (#9795).
  sendTemplate?(input: WhatsAppTemplateSendInput): Promise<WhatsAppTemplateSendResult>;
}

const MAX_NOTICE_BYTES = 262_144;

// The sandbox's notice: `{"v":1,"accountId":"sandbox-x","events":[...]}`. It is unsigned (it never leaves the deployment: the
// API makes it for a demo comment a member asked for), and the events are checked again by the kernel command.
export function parseSandboxNotice(body: Uint8Array): ConversationNotice {
  if (body.byteLength === 0 || body.byteLength > MAX_NOTICE_BYTES) throw new ConversationNoticeError('malformed');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw new ConversationNoticeError('malformed');
  }
  const notice = parsed as { v?: unknown; accountId?: unknown; connectionId?: unknown; events?: unknown };
  if (notice.v !== 1 || typeof notice.accountId !== 'string' || notice.accountId.length === 0 || !Array.isArray(notice.events)) {
    throw new ConversationNoticeError('malformed');
  }
  return { accountId: notice.accountId, events: notice.events as InboundConversationEvent[], ...(typeof notice.connectionId === 'string' ? { connectionId: notice.connectionId } : {}) };
}

export function sandboxNoticeBody(notice: ConversationNotice): Buffer {
  return Buffer.from(JSON.stringify({ v: 1, accountId: notice.accountId, ...(notice.connectionId ? { connectionId: notice.connectionId } : {}), events: notice.events }), 'utf8');
}

function sandboxToken(secret: string): boolean {
  try {
    const accessToken = (JSON.parse(secret) as { accessToken?: unknown }).accessToken;
    return typeof accessToken === 'string' && accessToken.startsWith('sbx_');
  } catch {
    return false;
  }
}

export interface SandboxReply {
  callKey: string;
  externalAccountId: string;
  threadId: string;
  text: string;
  attachmentCount?: number;
  id: string;
}

// The sandbox platform for conversations: replies and hides live in this process's memory, so the whole flow runs on a laptop
// and in tests. A reply to a comment thread or a private chat is accepted for any thread of an account with a sandbox token.
export class SandboxConversations implements ConversationAdapter {
  readonly provider = 'sandbox' as const;
  readonly replies: SandboxReply[] = [];
  readonly hidden = new Set<string>();

  async reply(input: ConversationReplyInput): Promise<ConversationCallResult> {
    if (!sandboxToken(input.secret)) return { kind: 'rejected', error: 'token_expired', code: 'SANDBOX_TOKEN' };
    const attachmentCount = input.attachments?.length ?? 0;
    if (input.text.length === 0 && attachmentCount === 0) return { kind: 'rejected', error: 'bad_request', code: 'EMPTY' };
    const id = `sbx_reply_${randomBytes(9).toString('base64url')}`;
    this.replies.push({ callKey: input.callKey, externalAccountId: input.externalAccountId, threadId: input.threadId, text: input.text, ...(attachmentCount > 0 ? { attachmentCount } : {}), id });
    // A sandbox that runs for weeks keeps only the latest thousand.
    if (this.replies.length > 1000) this.replies.splice(0, this.replies.length - 1000);
    return { kind: 'accepted', externalId: id };
  }

  async hide(input: ConversationHideInput): Promise<ConversationHideResult> {
    if (!sandboxToken(input.secret)) return { kind: 'rejected', error: 'token_expired', code: 'SANDBOX_TOKEN' };
    if (input.hidden) this.hidden.add(input.externalMessageId);
    else this.hidden.delete(input.externalMessageId);
    return { kind: 'done' };
  }
}
