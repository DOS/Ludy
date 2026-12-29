// SPDX-License-Identifier: AGPL-3.0-only
// The conversation core (issue #2303, plan docs/plan/conversations.md, ADR-0041): what customers write to an org on a
// connected channel, a comment under a post or a private message, and how the org answers. The kernel owns the store;
// Social shows the comment threads under its posts and in its comment inbox, Service will show the private messages.
//
// A platform's notice is turned by its adapter (@ludy/channel) into the events below, which are the only thing the intake
// command takes: the org comes from the stored connection, never from an event. Text in an event is tainted external text.
import { z } from 'zod';
import { isMailAddress } from './mail-address.ts';
import { phoneKey } from './phone.ts';
import { zId, zTaskStatus } from './schemas.ts';
import { ATTRIBUTION_CLICK_ID_KINDS } from './crm-attribution.ts';
import { zConversationCommentAutoCandidate } from './conversation-comment-automation.ts';

export const CONVERSATION_KINDS = ['comment_thread', 'direct', 'email', 'lead'] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];
export const CONVERSATION_STATUSES = ['new', 'pending', 'resolved'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];
// The intent a person applies to a conversation (CV3, #2306): the same five as the database's check and the AI reader's labels (a test compares the
// three). What the AI coworker suggests is never stored; only a person's decision is.
export const CONVERSATION_INTENTS = ['question', 'order_or_price', 'complaint', 'invoice_request', 'spam'] as const;
export type ConversationIntent = (typeof CONVERSATION_INTENTS)[number];
// An outbound message: queued (a member wrote it), sending (the worker is making the call), sent, failed (the platform
// refused it, nothing went out) or unknown (the call may have gone through; never sent again blindly).
export const MESSAGE_SEND_STATES = ['queued', 'sending', 'sent', 'failed', 'unknown'] as const;
export type MessageSendState = (typeof MESSAGE_SEND_STATES)[number];
export const MESSAGE_DIRECTIONS = ['in', 'out'] as const;
export const MESSAGE_AUTHOR_KINDS = ['contact', 'member', 'system'] as const;
export const HIDE_REQUESTS = ['hide', 'unhide'] as const;

export const CONVERSATION_BODY_MAX = 20_000;
export const CONVERSATION_REPLY_MAX = 8_000;
export const CONVERSATION_FACEBOOK_DIRECT_MAX = 2_000;
export const CONVERSATION_INSTAGRAM_COMMENT_MAX = 2_200;
export const CONVERSATION_INSTAGRAM_DIRECT_MAX = 1_000;
// WhatsApp Business (Cloud API) text body limit [M until the live check, docs/runbooks/whatsapp-conversations-live-check.md].
export const CONVERSATION_WHATSAPP_REPLY_MAX = 4_096;
// Maximum forward clock skew allowed on upstream WhatsApp webhook timestamps relative to DB `received_at` (#5047).
export const CONVERSATION_WHATSAPP_CLOCK_SKEW_MS = 10 * 60_000;
// Threads' own limit of 500 characters a post applies to a reply [U until the live check and the official page settle it] (#3133, plan section 4.4).
export const CONVERSATION_THREADS_REPLY_MAX = 500;
// Google Business Profile (Google Maps) review reply limit (#6827, plan docs/plan/conversations-channels.md section 4.7).
export const CONVERSATION_GOOGLE_BUSINESS_REPLY_MAX = 4_096;
// TikTok Shop buyer chat text reply limit (#8186, plan docs/plan/conversations-channels.md section 4.6).
export const CONVERSATION_TIKTOK_SHOP_REPLY_MAX = 2_000;
export const TIKTOK_SHOP_CS_READ_SCOPE = 'seller.cs.read';
export const TIKTOK_SHOP_CS_WRITE_SCOPE = 'seller.cs.write';
export const TIKTOK_SHOP_RETENTION_DAYS = 90;
export const CONVERSATION_NOTE_MAX = 5_000;
export const CONVERSATION_NOTE_MENTIONS_MAX = 20;
export const CONVERSATION_EVENTS_MAX = 1_000;
export const CONVERSATION_LIST_MAX = 100;
export const CONVERSATION_BULK_MAX = 50;
export const CONVERSATION_SEARCH_MAX = 100;
// The posts one list asks about at most (the post page lists the threads of all its channels).
export const CONVERSATION_POSTS_MAX = 20;
export const CONVERSATION_POST_EXCERPT_MAX = 500;
export const CONVERSATION_POST_PERMALINK_MAX = 2000;

function hasPostControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Validates a social post permalink as a safe https: URL with no embedded credentials, whitespace or control chars (#13677).
export function safeConversationPostPermalink(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > CONVERSATION_POST_PERMALINK_MAX) return null;
  if (hasPostControlChars(trimmed) || /\s/u.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (!parsed.hostname) return null;
  const normalized = parsed.toString();
  return normalized.length <= CONVERSATION_POST_PERMALINK_MAX ? normalized : null;
}

// Picks the stored canonical https: permalink when valid; for facebook_page falls back safely to facebook.com/<encoded postId>.
export function resolveConversationPostPermalink(args: {
  provider: string;
  postId: string | null | undefined;
  storedPermalink?: string | null | undefined;
}): string | null {
  const canonical = safeConversationPostPermalink(args.storedPermalink);
  if (canonical) return canonical;
  if (args.provider !== 'facebook_page' || typeof args.postId !== 'string') return null;
  const trimmedId = args.postId.trim();
  if (trimmedId === '' || trimmedId.length > 300 || hasPostControlChars(trimmedId)) return null;
  return safeConversationPostPermalink(`https://www.facebook.com/${encodeURIComponent(trimmedId)}`);
}

// Collapses whitespace and clips a post caption/excerpt without splitting surrogate pairs or exceeding UTF-16 max length.
export function clipConversationPostExcerpt(raw: string | null | undefined, max = CONVERSATION_POST_EXCERPT_MAX): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.replace(/\s+/gu, ' ').trim();
  if (normalized === '') return undefined;
  if (normalized.length <= max) return normalized;
  let out = '';
  for (const ch of normalized) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  const clipped = out.trimEnd();
  return clipped === '' ? undefined : clipped;
}

export const zConversationPostContext = z.strictObject({
  excerpt: z.string().min(1).max(CONVERSATION_POST_EXCERPT_MAX).optional(),
  permalink: z
    .string()
    .min(1)
    .max(CONVERSATION_POST_PERMALINK_MAX)
    .refine((value) => safeConversationPostPermalink(value) !== null, 'https URL only')
    .optional(),
});
export type ConversationPostContext = z.infer<typeof zConversationPostContext>;
// The posts one post-count read asks about at most: a page of the post list or a month of the calendar.
export const CONVERSATION_POST_COUNTS_MAX = 200;
// A message shown in a list is cut to this many characters.
export const CONVERSATION_PREVIEW_CHARS = 140;
// A customer's media attachment stored with its message (CV5c #2357, #9833): at most this many per message, per-kind size caps,
// and only types verified from leading bytes (never from what the platform or sender declared).
export const CONVERSATION_ATTACHMENTS_MAX = 5;
export const CONVERSATION_ATTACHMENT_KINDS = ['image', 'audio', 'video', 'file'] as const;
export type ConversationAttachmentKind = (typeof CONVERSATION_ATTACHMENT_KINDS)[number];
export const CONVERSATION_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CONVERSATION_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
export const CONVERSATION_FILE_MAX_BYTES = 15 * 1024 * 1024;
export const CONVERSATION_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
export const CONVERSATION_WHATSAPP_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
export const CONVERSATION_ZALO_IMAGE_MAX_BYTES = 1 * 1024 * 1024;
export const CONVERSATION_ZALO_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const CONVERSATION_OUTBOUND_MEDIA_KINDS = ['image', 'file', 'video'] as const;
export type ConversationOutboundMediaKind = (typeof CONVERSATION_OUTBOUND_MEDIA_KINDS)[number];
export const CONVERSATION_OUTBOUND_FILE_TYPES = ['application/pdf'] as const;
export type ConversationOutboundFileType = (typeof CONVERSATION_OUTBOUND_FILE_TYPES)[number];
const CONVERSATION_ATTACHMENT_MAX_BYTES = CONVERSATION_VIDEO_MAX_BYTES;
export const CONVERSATION_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;
export type ConversationImageType = (typeof CONVERSATION_IMAGE_TYPES)[number];
export const CONVERSATION_AUDIO_TYPES = ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/webm', 'audio/amr'] as const;
export type ConversationAudioType = (typeof CONVERSATION_AUDIO_TYPES)[number];
export const CONVERSATION_VIDEO_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp'] as const;
export type ConversationVideoType = (typeof CONVERSATION_VIDEO_TYPES)[number];
export const CONVERSATION_FILE_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
] as const;
export type ConversationFileType = (typeof CONVERSATION_FILE_TYPES)[number];
export const CONVERSATION_OUTBOUND_TYPES = [
  ...CONVERSATION_IMAGE_TYPES,
  ...CONVERSATION_OUTBOUND_FILE_TYPES,
  ...CONVERSATION_VIDEO_TYPES,
] as const;
export type ConversationOutboundType = (typeof CONVERSATION_OUTBOUND_TYPES)[number];
export const CONVERSATION_ATTACHMENT_TYPES = [
  ...CONVERSATION_IMAGE_TYPES,
  ...CONVERSATION_AUDIO_TYPES,
  ...CONVERSATION_VIDEO_TYPES,
  ...CONVERSATION_FILE_TYPES,
] as const;
export type ConversationAttachmentType = (typeof CONVERSATION_ATTACHMENT_TYPES)[number];

export type ConversationOutboundMediaUnsupportedReason = 'comment_thread' | 'lead' | 'unsupported_channel';
export interface ConversationOutboundMediaRules {
  readonly supported: boolean;
  readonly kinds: readonly ConversationOutboundMediaKind[];
  readonly maxBytes: Readonly<Record<ConversationOutboundMediaKind, number>>;
  readonly allowedTypes?: Readonly<Record<ConversationOutboundMediaKind, readonly ConversationOutboundType[]>>;
  readonly reason: ConversationOutboundMediaUnsupportedReason | null;
}
const DEFAULT_OUTBOUND_MAX_BYTES: Readonly<Record<ConversationOutboundMediaKind, number>> = {
  image: CONVERSATION_IMAGE_MAX_BYTES,
  file: CONVERSATION_FILE_MAX_BYTES,
  video: CONVERSATION_VIDEO_MAX_BYTES,
};
const NO_OUTBOUND_MAX_BYTES: Readonly<Record<ConversationOutboundMediaKind, number>> = {
  image: 0,
  file: 0,
  video: 0,
};
const INSTAGRAM_OUTBOUND_ALLOWED_TYPES: Readonly<Record<ConversationOutboundMediaKind, readonly ConversationOutboundType[]>> = {
  image: ['image/jpeg', 'image/png', 'image/gif'],
  file: [],
  video: CONVERSATION_VIDEO_TYPES,
};
const WHATSAPP_OUTBOUND_ALLOWED_TYPES: Readonly<Record<ConversationOutboundMediaKind, readonly ConversationOutboundType[]>> = {
  image: ['image/jpeg', 'image/png'],
  file: ['application/pdf'],
  video: ['video/mp4', 'video/3gpp'],
};
const ZALO_OUTBOUND_ALLOWED_TYPES: Readonly<Record<ConversationOutboundMediaKind, readonly ConversationOutboundType[]>> = {
  image: ['image/jpeg', 'image/png'],
  file: ['application/pdf'],
  video: [],
};
const OUTBOUND_MEDIA_BY_PROVIDER: Readonly<Record<string, Omit<ConversationOutboundMediaRules, 'reason'>>> = {
  sandbox: { supported: true, kinds: ['image', 'file', 'video'], maxBytes: DEFAULT_OUTBOUND_MAX_BYTES },
  web_chat: { supported: true, kinds: ['image', 'file', 'video'], maxBytes: DEFAULT_OUTBOUND_MAX_BYTES },
  facebook_page: { supported: true, kinds: ['image', 'file', 'video'], maxBytes: DEFAULT_OUTBOUND_MAX_BYTES },
  instagram: {
    supported: true,
    kinds: ['image', 'video'],
    maxBytes: { image: CONVERSATION_IMAGE_MAX_BYTES, file: 0, video: CONVERSATION_VIDEO_MAX_BYTES },
    allowedTypes: INSTAGRAM_OUTBOUND_ALLOWED_TYPES,
  },
  whatsapp: {
    supported: true,
    kinds: ['image', 'file', 'video'],
    maxBytes: { image: CONVERSATION_IMAGE_MAX_BYTES, file: CONVERSATION_FILE_MAX_BYTES, video: CONVERSATION_WHATSAPP_VIDEO_MAX_BYTES },
    allowedTypes: WHATSAPP_OUTBOUND_ALLOWED_TYPES,
  },
  telegram: { supported: true, kinds: ['image', 'file', 'video'], maxBytes: DEFAULT_OUTBOUND_MAX_BYTES },
  zalo_oa: {
    supported: true,
    kinds: ['image', 'file'],
    maxBytes: { image: CONVERSATION_ZALO_IMAGE_MAX_BYTES, file: CONVERSATION_ZALO_FILE_MAX_BYTES, video: 0 },
    allowedTypes: ZALO_OUTBOUND_ALLOWED_TYPES,
  },
};

export function conversationOutboundMediaRules(provider: string, kind: ConversationKind): ConversationOutboundMediaRules {
  if (kind === 'lead') return { supported: false, kinds: [], maxBytes: NO_OUTBOUND_MAX_BYTES, reason: 'lead' };
  if (kind === 'comment_thread' && provider !== 'sandbox') {
    return { supported: false, kinds: [], maxBytes: NO_OUTBOUND_MAX_BYTES, reason: 'comment_thread' };
  }
  const rules = Object.hasOwn(OUTBOUND_MEDIA_BY_PROVIDER, provider) ? OUTBOUND_MEDIA_BY_PROVIDER[provider] : undefined;
  if (!rules) return { supported: false, kinds: [], maxBytes: NO_OUTBOUND_MAX_BYTES, reason: 'unsupported_channel' };
  return { ...rules, reason: null };
}

export function isConversationOutboundType(contentType: string): contentType is ConversationOutboundType {
  return (CONVERSATION_OUTBOUND_TYPES as readonly string[]).includes(contentType);
}

export function conversationAttachmentMaxBytes(kind: ConversationAttachmentKind): number {
  if (kind === 'image') return CONVERSATION_IMAGE_MAX_BYTES;
  if (kind === 'audio') return CONVERSATION_AUDIO_MAX_BYTES;
  if (kind === 'file') return CONVERSATION_FILE_MAX_BYTES;
  return CONVERSATION_VIDEO_MAX_BYTES;
}

export function conversationAttachmentKindOfType(contentType: ConversationAttachmentType): ConversationAttachmentKind {
  if ((CONVERSATION_IMAGE_TYPES as readonly string[]).includes(contentType)) return 'image';
  if ((CONVERSATION_AUDIO_TYPES as readonly string[]).includes(contentType)) return 'audio';
  if ((CONVERSATION_VIDEO_TYPES as readonly string[]).includes(contentType)) return 'video';
  return 'file';
}
// The calls a reply or a hide makes are a person's, so a stale started call (a worker that died mid-call) is settled by them.
export const CONVERSATION_CALL_STALE_MS = 10 * 60_000;

// What each provider lets a reply do: static capability data, not a hard-coded truth (a provider's rule changes; the live-check
// runbook of its issue confirms it). windowHours: the platform's free-reply window counted from the customer's last message.
export interface ConversationProviderRules {
  readonly kinds: readonly ConversationKind[];
  readonly replyMax: number;
  readonly canHide: boolean;
  readonly windowHours: number | null;
}
export const CONVERSATION_PROVIDER_RULES: Readonly<Record<string, ConversationProviderRules>> = {
  sandbox: { kinds: ['comment_thread', 'direct'], replyMax: 2000, canHide: true, windowHours: null },
  // Facebook Page comments, Messenger, and Meta Lead Ads (CV2 #2307, CV4 #2308, #8175): public comment threads under Page posts (up to 8000
  // characters, reversible hide/unhide, no reply window), Messenger direct messages (up to 2000 characters, 24-hour standard window
  // plus 7-day HUMAN_AGENT window = 168 hours), and read-only Meta Lead Ads submissions (no reply path).
  facebook_page: { kinds: ['comment_thread', 'direct', 'lead'], replyMax: CONVERSATION_REPLY_MAX, canHide: true, windowHours: 168 },
  // Instagram Business comments and direct messages (CV7 #2309, plan section 6.4): public comment threads under Instagram media (up to
  // 2200 characters, reversible hide/unhide, no reply window) and Instagram direct messages (up to 1000 characters, 24-hour standard
  // window plus 7-day HUMAN_AGENT window = 168 hours).
  instagram: { kinds: ['comment_thread', 'direct'], replyMax: CONVERSATION_INSTAGRAM_COMMENT_MAX, canHide: true, windowHours: 168 },
  // Threads replies to the business's own posts (#3133, plan docs/plan/conversations-channels.md section 4.4): public comment threads, one
  // per top-level reply, no reply window. No private-message API was found. `canHide` stays false until the live check confirms that
  // `POST /{reply-id}/manage_reply` hides a top-level reply (docs/runbooks/threads-conversations-live-check.md, row 8); the adapter has the
  // call already, so confirming it is a one-word change here. `replyMax` 500 is Threads' post limit [U].
  threads: { kinds: ['comment_thread'], replyMax: CONVERSATION_THREADS_REPLY_MAX, canHide: false, windowHours: null },
  // Zalo OA (#2304): private chats only (no comment API found); 2000 characters a message and a 48-hour free window from the customer's
  // last message [S, U until the live check settles them].
  zalo_oa: { kinds: ['direct'], replyMax: 2000, canHide: false, windowHours: 48 },
  // WhatsApp Business, Cloud API (#3131, plan docs/plan/conversations-channels.md section 4.1): private chats only, 4096 characters a message,
  // and a free-form reply only inside 24 hours of the customer's last message [S, live]. Past the window the Send button is disabled with the
  // reason: Ludy sends no template and no business-initiated message (a paid message the business did not mean to buy).
  whatsapp: { kinds: ['direct'], replyMax: CONVERSATION_WHATSAPP_REPLY_MAX, canHide: false, windowHours: 24 },
  // Telegram bot chats (#3132, plan section 4.2): private chats only (a group is out of v1), up to 4096 characters (TELEGRAM_TEXT_MAX of
  // @ludy/channel) and no reply window: a bot may answer a user who wrote to it at any time. A blocked bot is refused as `permission`.
  telegram: { kinds: ['direct'], replyMax: 4096, canHide: false, windowHours: null },
  // YouTube comments on the business's own channel (#3134, plan docs/plan/conversations-channels.md section 4.5): public comment threads, one per
  // top-level comment, no reply window. YouTube's own comment limit is 10,000 characters [U] and the core's reply is at most CONVERSATION_REPLY_MAX,
  // so that is the rule here. `canHide` is true since #3808 (`comments.setModerationStatus`: hide is `heldForReview`, show again is `published`, so it
  // is reversible; the official page says a rejected comment cannot be published again). It holds for a connection only while the grant has the comment
  // scope (YOUTUBE_COMMENT_SCOPE): the kernel checks that on the connection, and the thread's `hideAllowed` tells the screen.
  youtube: { kinds: ['comment_thread'], replyMax: CONVERSATION_REPLY_MAX, canHide: true, windowHours: null },
  // Google Business Profile (Google Maps) reviews per location (#6827, plan docs/plan/conversations-channels.md section 4.7): public review threads,
  // no reply window, and no hide (Google Maps reviews cannot be hidden by the business).
  google_business: { kinds: ['comment_thread'], replyMax: CONVERSATION_GOOGLE_BUSINESS_REPLY_MAX, canHide: false, windowHours: null },
  // TikTok Shop buyer chat (#8186, plan docs/plan/conversations-channels.md section 4.6): direct buyer chats, text replies only,
  // 90-day retention default, automatic deletion on disconnect, read-only order reference.
  tiktok_shop: { kinds: ['direct'], replyMax: CONVERSATION_TIKTOK_SHOP_REPLY_MAX, canHide: false, windowHours: null },
  // An email reply is as long as any other reply the core takes (CONVERSATION_REPLY_MAX), so the input, the box and the channel agree.
  email: { kinds: ['email'], replyMax: CONVERSATION_REPLY_MAX, canHide: false, windowHours: null },
  // Bio page inquiry form (#6828): direct inquiry from the public link-in-bio page. No external platform behind it,
  // so replies are drafted and sent by hand through the customer's phone or linked channel, with no reply window or hide action.
  bio_inquiry: { kinds: ['direct'], replyMax: CONVERSATION_REPLY_MAX, canHide: false, windowHours: null },
  // Campaign landing page lead form (#12123): read-only lead intake from public /p/<slug> pages, feeding CRM pipelines and waking Dy.
  landing_page: { kinds: ['lead'], replyMax: 0, canHide: false, windowHours: null },
  // Website live chat widget (#12307, Wave E5): two-way direct chat embedded on /p/<slug>, /b/<slug>, and allowed external origins.
  // Visitor sessions stay active for 7 days (168h) after the last visitor message, so replies close once the session expires.
  web_chat: { kinds: ['direct'], replyMax: CONVERSATION_REPLY_MAX, canHide: false, windowHours: 168 },
  // Help Center website inquiry form (#13308): direct inquiry from /-/help/:orgSlug or embedded widget. No external platform behind it,
  // so human staff follow up via the customer's email/phone or linked channel, with no reply window or hide action.
  web_inquiry: { kinds: ['direct'], replyMax: CONVERSATION_REPLY_MAX, canHide: false, windowHours: null },
};
// Customer email (#2439, plan section 6.7): a conversation channel with no platform behind it, so no reply window and nothing to hide; a
// reply goes out through the kernel mail pipeline, not an adapter. The connection is made when the first mail arrives.
export const EMAIL_PROVIDER = 'email';
// Public bio page inquiry form (#6828, owner decision 2026-12-06): virtual direct channel created on first inquiry.
export const BIO_INQUIRY_PROVIDER = 'bio_inquiry';
// Public Help Center escalation inquiry form (#13308): virtual direct channel created on first inquiry.
export const WEB_INQUIRY_PROVIDER = 'web_inquiry';
// Public campaign landing page lead form (#12123): virtual lead channel created on first submission.
export const LANDING_PAGE_PROVIDER = 'landing_page';
// Public landing page mini-catalog checkout (#12504, Wave G1): zero-PII worker intake notice for attribution & Dy wake.
export const LANDING_PAGE_CHECKOUT_PROVIDER = 'landing_page_checkout';
// Consent wording version stored on each ludy_social.bio_inquiry row. Final Vietnamese consent wording is pending lawyer review (#62).
export const BIO_INQUIRY_CONSENT_VERSION = 'v1-draft-pending-62';
export const BIO_INQUIRY_CONSENT_LINE_VI = 'Tôi đồng ý gửi tên, số điện thoại và nội dung tin nhắn này để cửa hàng liên hệ tư vấn.';
// Consent wording version stored on each ludy_crm.help_center_inquiry row. Final Vietnamese consent wording is pending lawyer review (#62).
export const WEB_INQUIRY_CONSENT_VERSION = 'v1-draft-pending-62';
export const WEB_INQUIRY_CONSENT_LINE_VI = 'Tôi đồng ý gửi tên, thông tin liên hệ và nội dung yêu cầu này để doanh nghiệp phản hồi hỗ trợ.';
// Consent wording version stored on each ludy_social.landing_page_submission row. Final Vietnamese consent wording is pending lawyer review (#62).
export const LANDING_PAGE_CONSENT_VERSION = 'v1-draft-pending-62';
export const LANDING_PAGE_CONSENT_LINE_VI = 'Tôi đồng ý gửi thông tin liên hệ trên biểu mẫu này để doanh nghiệp liên hệ tư vấn.';
// A customer's reply names earlier Message-IDs; at most this many are kept and looked up.
export const EMAIL_REFS_MAX = 50;
export const EMAIL_SUBJECT_MAX = 300;
// The org's conversation address (#2439): its own token, apart from the document address, issued once and rotated by the owner.
export const zConversationAddress = z.strictObject({ conversationAddress: z.string().nullable() });
export type ConversationAddressView = z.infer<typeof zConversationAddress>;
export const conversationRules = (provider: string): ConversationProviderRules | null =>
  Object.hasOwn(CONVERSATION_PROVIDER_RULES, provider) ? (CONVERSATION_PROVIDER_RULES[provider] ?? null) : null;
// The channels whose unclear send (`unknown`) a person may not send again with a button: no platform history can say whether it arrived, so a second send may
// reach the customer twice (WhatsApp, #3131). The person looks on the platform and marks it sent. An email is the same by its own rule.
const NO_RESEND_WHEN_UNKNOWN: readonly string[] = ['whatsapp'];
export const conversationCanResendUnknown = (provider: string, kind: string): boolean => kind !== 'email' && !NO_RESEND_WHEN_UNKNOWN.includes(provider);

// Text the database can store: PostgreSQL refuses a NUL character in text, which would fail a whole notice.
const noNul = (value: string) => !value.includes('\u0000');
const zText = (max: number) => z.string().max(max).refine(noNul, 'NUL character');
const zThreadId = z.string().min(1).max(300).refine(noNul, 'NUL character');
export const zConversationKind = z.enum(CONVERSATION_KINDS);
export const zConversationStatus = z.enum(CONVERSATION_STATUSES);
export const zConversationIntent = z.enum(CONVERSATION_INTENTS);

// A media attachment the platform says a customer's message carries, by the address it can be fetched from (personal data: kept only
// until fetched, at most six days, and never in an audit row, an event, a log or a job). https only; the fetch itself is limited to
// the platform's media hosts and verified from the bytes.
const zAttachmentFileName = z.string().trim().min(1).max(255).refine(noNul, 'NUL character');
const zAttachmentDuration = z.number().int().min(1).max(86_400);
const zConversationEventAttachmentUrl = z.strictObject({
  kind: z.enum(CONVERSATION_ATTACHMENT_KINDS),
  url: z.string().min(1).max(2000).refine(noNul, 'NUL character').refine((value) => value.startsWith('https://'), 'https only'),
  fileName: zAttachmentFileName.optional(),
  durationSeconds: zAttachmentDuration.optional(),
});
// A media attachment whose bytes need the connection's token (WhatsApp's media id, Telegram's file_id; #3131, #9833): a
// provider-scoped reference that is not a URL and holds no token. Exactly one of `url` and `mediaRef` (the union of two strict objects).
// Personal data: lives in `source_ref` (class pii) only until the bytes are stored or permanently refused, never in a job or audit row.
export const CONVERSATION_MEDIA_REF_PATTERN = /^[A-Za-z0-9._:=-]{1,300}$/;
const zConversationEventAttachmentRef = z.strictObject({
  kind: z.enum(CONVERSATION_ATTACHMENT_KINDS),
  mediaRef: z.string().regex(CONVERSATION_MEDIA_REF_PATTERN),
  fileName: zAttachmentFileName.optional(),
  durationSeconds: zAttachmentDuration.optional(),
});
export const zConversationEventImage = z.union([zConversationEventAttachmentUrl, zConversationEventAttachmentRef]);
export type ConversationEventAttachment = z.infer<typeof zConversationEventImage>;

const zMailAttachmentSpec = z.strictObject({
  mediaKind: z.enum(CONVERSATION_ATTACHMENT_KINDS),
  fileName: zAttachmentFileName.optional(),
  durationSeconds: zAttachmentDuration.optional(),
  failureCode: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional(),
});

// Opaque Meta Click-to-Message referral ad id (#6825): trimmed ASCII alphanumeric, underscore, or hyphen, capped at 64 chars.
export const REFERRAL_AD_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Read-only marketplace order reference linked to a TikTok Shop buyer chat thread (#8186): 1..64 safe identifier chars, zero buyer PII.
export const MARKETPLACE_ORDER_NO = /^[A-Za-z0-9._-]{1,64}$/;

const AUTO_REPLY_PRECEDENCE_VALUES = new Set(['bulk', 'junk', 'list', 'auto_reply']);

export const zConversationAutoReplyHeader = z.strictObject({
  key: z.string().regex(/^(?:auto-submitted|precedence|x-auto-response-suppress)$/i),
  value: z.string().max(120).refine(noNul, 'NUL character'),
});
export type ConversationAutoReplyHeader = z.infer<typeof zConversationAutoReplyHeader>;

// Deterministic auto-reply header matcher shared across email intake, conversation ingest, and Dy bundle gate (#9691).
export function hasAutoReplyHeaders(headers: ReadonlyArray<{ key: string; value: string }> | undefined): boolean {
  if (!headers || headers.length === 0) return false;
  for (const h of headers) {
    const key = h.key.trim().toLowerCase();
    const value = h.value.trim().toLowerCase();
    if (key === 'auto-submitted' && value !== '' && value !== 'no') return true;
    if (key === 'precedence' && AUTO_REPLY_PRECEDENCE_VALUES.has(value.replace(/\([^()]*\)/g, '').trim())) return true;
    if (key === 'x-auto-response-suppress' && value !== '' && value !== 'none') return true;
  }
  return false;
}

// One thing a notice told us, in the core's own words. `contact` is the customer of the thread (the commenter, or the
// person writing to the page, also when the event is the page's own message seen as an echo); `direction` out is the
// org's own message, written from the platform's own inbox.
export const zConversationEvent = z.strictObject({
  kind: zConversationKind,
  threadId: zThreadId,
  // A comment thread: the post or media it is under. A reply under a comment names its top-level comment as the thread.
  postId: z.string().min(1).max(300).refine(noNul, 'NUL character').optional(),
  messageId: zThreadId,
  direction: z.enum(MESSAGE_DIRECTIONS),
  contact: z.strictObject({ id: z.string().min(1).max(200).refine(noNul, 'NUL character'), name: z.string().trim().min(1).max(200).refine(noNul, 'NUL character').optional() }),
  text: zText(CONVERSATION_BODY_MAX),
  // The platform's time of the message.
  at: z.iso.datetime({ offset: true }),
  // The platform says the message was removed: the body is blanked (plan section 10).
  removed: z.boolean().optional(),
  // A comment edited or hidden on the platform (CV2, #2307: Meta's `feed` webhook verbs `edited`, `hide` and `unhide`, and `is_hidden` on reconcile).
  edited: z.boolean().optional(),
  hidden: z.boolean().optional(),
  hiddenOnly: z.boolean().optional(),
  moderation: z.boolean().optional(),
  existingOnly: z.boolean().optional(),
  // The images the customer's message carries (CV5c, #2357); each is fetched later by the worker and shown beside the message's text.
  attachments: z.array(zConversationEventImage).max(CONVERSATION_ATTACHMENTS_MAX).optional(),
  // The platform says a message the org sent did not reach the customer (WhatsApp's status `failed`, #3131): the stored outbound message with this platform id
  // becomes `failed` with this short code, which the screen words for a person. An outbound event only, with no text; it never creates a message or a thread.
  deliveryFailed: z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/) }).optional(),
  // How long the platform lets this thread be answered after the customer's last message, when that differs from the provider's rule (Telegram
  // Business, #3191: 24 hours for a business chat). Whole hours; it only ever narrows what a person may send, never widens what the platform allows.
  replyWindowHours: z.number().int().min(1).max(720).optional(),
  // Email only (#2439): the subject line, and the Message-IDs the mail names in In-Reply-To and References, which decide the thread.
  subject: z.string().trim().min(1).max(EMAIL_SUBJECT_MAX).refine(noNul, 'NUL character').optional(),
  refs: z.array(zThreadId).max(EMAIL_REFS_MAX).optional(),
  // Email only: the mail server that received it vouched for the sender's domain (SPF, DKIM or DMARC pass, read from its Authentication-Results). A mail
  // that is not verified does not join a thread by its References and brings no contact link with it.
  verified: z.boolean().optional(),
  // Email only (#2758, #9833): how many attachments the worker found in the mail (bytes verified and held to per-kind caps). The core
  // reserves a row with a blob key for each storable attachment and hands the keys back; the worker writes the bytes outside the event.
  mailImages: z.number().int().min(1).max(CONVERSATION_ATTACHMENTS_MAX).optional(),
  // Email only (#9833): optional per-attachment metadata (mediaKind, fileName, durationSeconds, or immediate failureCode for refusals).
  mailAttachments: z.array(zMailAttachmentSpec).min(1).max(CONVERSATION_ATTACHMENTS_MAX).optional(),
  // Email only: the total bytes of those attachments, counted in the org's day of attachment bytes (checked at a quarter of its limit).
  mailImageBytes: z.number().int().min(1).max(CONVERSATION_ATTACHMENTS_MAX * CONVERSATION_ATTACHMENT_MAX_BYTES).optional(),
  // Meta Click-to-Message referral ad id (#6825): opaque validated id, inbound-only, never sent back to Meta.
  referralAdId: z.string().regex(REFERRAL_AD_ID).optional(),
  // Whether the platform marked this inbound sender/message as a bot or app (#6830): prevents away auto-reply loops.
  fromBot: z.boolean().optional(),
  // Whether inbound email headers or upstream intake marked this message as an auto-reply / auto-response suppressed (#9691).
  isAutoReply: z.boolean().optional(),
  // Bounded auto-reply headers (Auto-Submitted, Precedence, X-Auto-Response-Suppress) carried from email intake (#9691).
  autoReplyHeaders: z.array(zConversationAutoReplyHeader).max(12).optional(),
  // Read-only marketplace order reference when a buyer chat thread concerns a TikTok Shop order (#8186): validated order id only, zero buyer PII.
  marketplaceOrderNo: z.string().regex(MARKETPLACE_ORDER_NO).optional(),
});
export type ConversationEvent = z.infer<typeof zConversationEvent>;

export const zConversationIngest = z.strictObject({
  connectionId: zId,
  events: z.array(zConversationEvent).min(1).max(CONVERSATION_EVENTS_MAX),
  // Telegram Business (#3191): the business connection the events came through. They are stored only while the connection's own state lists it as
  // enabled (an unknown or disabled one stores nothing and counts as ignored), and never when the contact is the business account's own user.
  businessConnectionId: z.string().min(1).max(100).refine(noNul, 'NUL character').optional(),
  // Database timestamp when the pending inbound notice was parked (`ludy_kernel.conversation_inbound_pending.received_at`, #5047).
  receivedAt: z.iso.datetime({ offset: true }).optional(),
  // Worker timestamp captured right before polling current state from the platform (history sync), used to
  // reconcile uncertain hide states only from observations strictly newer than the last settled hide call.
  observedAt: z.iso.datetime({ offset: true }).optional(),
});
export type ConversationIngestInput = z.infer<typeof zConversationIngest>;
// What the mail worker hands the core for one customer mail (#2439): the org is the worker's (found from the stored address), the events are
// email events only (the core finds or makes the org's email connection). Everything else of the notice stays with the worker.
export const zConversationEmailIngest = z.strictObject({
  events: z.array(zConversationEvent.refine((event) => event.kind === 'email', 'email events only')).min(1).max(CONVERSATION_EVENTS_MAX),
  // Set by the worker when it already reserved these daily metrics via kernel.usage.reserve (#7271).
  conversationEmailReserved: z.boolean().optional(),
  attachmentBytesReserved: z.boolean().optional(),
});
export type ConversationEmailIngestInput = z.infer<typeof zConversationEmailIngest>;
// What the conversations worker hands the core for one public bio page inquiry (#6828): the org was resolved strictly
// from the published bio page by ludy_social.bio_page_inquiry_submit, never from visitor input.
export const zConversationBioInquiryIngest = z.strictObject({
  inquiryId: zId,
  pageId: zId,
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/),
  name: zText(100).pipe(z.string().min(1)),
  phone: zText(30).pipe(z.string().min(6)),
  message: zText(2000).pipe(z.string().min(1)),
  consentVersion: zText(64).pipe(z.string().min(1)),
  consentedAt: z.iso.datetime({ offset: true }),
  utmSource: zText(120).nullable().optional(),
  utmMedium: zText(120).nullable().optional(),
  utmCampaign: zText(120).nullable().optional(),
  utmContent: zText(120).nullable().optional(),
  referrerHost: zText(253).nullable().optional(),
  clickId: zText(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
});
export type ConversationBioInquiryIngestInput = z.infer<typeof zConversationBioInquiryIngest>;
// What the conversations worker hands the core for one public Help Center contact inquiry (#13308): the org was resolved
// strictly from the enabled Help Center portal by ludy_crm.help_center_public_inquiry_submit, never from visitor input.
export const zConversationWebInquiryIngest = z
  .strictObject({
    inquiryId: zId,
    orgSlug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(60),
    name: zText(100).pipe(z.string().min(1)),
    email: zText(254).nullable().optional(),
    phone: zText(30).nullable().optional(),
    message: zText(2000).pipe(z.string().min(1)),
    consentVersion: zText(64).pipe(z.string().min(1)),
    consentedAt: z.iso.datetime({ offset: true }),
  })
  .refine(
    (v) => Boolean((v.email && v.email.trim().length > 0) || (v.phone && v.phone.trim().length > 0)),
    'At least one contact method (email or phone) is required',
  );
export type ConversationWebInquiryIngestInput = z.infer<typeof zConversationWebInquiryIngest>;
// What the conversations worker hands the core for one public campaign landing page lead submission (#12123): the org was resolved
// strictly from the published landing page by ludy_social.landing_page_submit, never from visitor input.
export const zConversationLandingPageLeadIngest = z.strictObject({
  submissionId: zId,
  pageId: zId,
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/),
  pageTitle: zText(120).pipe(z.string().min(1)),
  sourceTag: zText(80).nullable().optional(),
  name: zText(120).nullable().optional(),
  email: zText(254).nullable().optional(),
  phone: zText(30).nullable().optional(),
  company: zText(160).nullable().optional(),
  note: zText(2000).nullable().optional(),
  consentVersion: zText(64).pipe(z.string().min(1)),
  consentedAt: z.iso.datetime({ offset: true }),
  emailMarketingConsent: z.boolean().default(false),
  utmSource: zText(120).nullable().optional(),
  utmMedium: zText(120).nullable().optional(),
  utmCampaign: zText(120).nullable().optional(),
  utmContent: zText(120).nullable().optional(),
  utmTerm: zText(120).nullable().optional(),
  referrerHost: zText(253).nullable().optional(),
  clickId: zText(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
  promoCode: zText(32).nullable().optional(),
  promoCodeId: zId.nullable().optional(),
});
export type ConversationLandingPageLeadIngestInput = z.infer<typeof zConversationLandingPageLeadIngest>;
// Meta Lead Ads (#8175): one read-only `lead` thread per leadgen submission, with form answers stored as one tainted
// inbound message, form/ad names as context, deterministic contact match/create, and an auto-opened first-stage deal.
export const LEAD_DEAL_DEFAULT_TITLE = 'Khách để lại thông tin';
export const LEAD_CONTACT_DEFAULT_NAME = 'Khách từ Meta Lead Ads';
export const zConversationLeadField = z.strictObject({
  name: zText(100).pipe(z.string().min(1)),
  values: z.array(zText(1000).pipe(z.string().min(1))).min(1).max(20),
});
export type ConversationLeadFieldInput = z.infer<typeof zConversationLeadField>;
export const zConversationLeadIngest = z.strictObject({
  connectionId: zId,
  leadgenId: z.string().regex(/^\d{1,32}$/),
  formId: z.string().regex(REFERRAL_AD_ID).nullable().optional(),
  formName: zText(300).nullable().optional(),
  adId: z.string().regex(REFERRAL_AD_ID).nullable().optional(),
  adName: zText(300).nullable().optional(),
  createdAt: z.iso.datetime({ offset: true }),
  fields: z.array(zConversationLeadField).max(50),
  receivedAt: z.iso.datetime({ offset: true }).optional(),
});
export type ConversationLeadIngestInput = z.infer<typeof zConversationLeadIngest>;
export const zConversationLeadIngested = z.strictObject({
  stored: z.number().int().min(0),
  duplicates: z.number().int().min(0),
  conversationId: zId.nullable(),
  partyId: zId.nullable(),
  partyCreated: z.boolean(),
  formName: z.string().nullable(),
});
export type ConversationLeadIngested = z.infer<typeof zConversationLeadIngested>;
export const zConversationLeadExists = z.strictObject({
  connectionId: zId,
  leadgenId: z.string().regex(/^\d{1,32}$/),
});
export type ConversationLeadExistsInput = z.infer<typeof zConversationLeadExists>;

const LEAD_FIELD_LABELS: Readonly<Record<string, string>> = {
  full_name: 'Họ tên',
  first_name: 'Tên',
  last_name: 'Họ',
  phone_number: 'Số điện thoại',
  phone: 'Số điện thoại',
  email: 'Email',
  work_email: 'Email công việc',
  city: 'Tỉnh/Thành phố',
  company_name: 'Công ty',
  job_title: 'Chức vụ',
};

const normalizeLeadKey = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('_');

const cleanLeadLine = (value: string, max: number): string =>
  value
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

// Deterministically extracts contact name, phone, and email from tainted Meta Lead Ads fields (no model, AI off safe).
export function extractLeadContact(fields: readonly ConversationLeadFieldInput[]): {
  name: string | null;
  phone: string | null;
  email: string | null;
} {
  let fullName: string | null = null;
  let firstName: string | null = null;
  let lastName: string | null = null;
  let phone: string | null = null;
  let email: string | null = null;
  for (const field of fields) {
    const key = normalizeLeadKey(field.name);
    const firstVal = field.values.map((v) => cleanLeadLine(v, 200)).find((v) => v !== '') ?? null;
    if (!firstVal) continue;
    if (!fullName && (key === 'full_name' || key === 'ho_ten' || key === 'ho_va_ten' || key === 'name')) {
      fullName = firstVal;
    } else if (!firstName && (key === 'first_name' || key === 'ten')) {
      firstName = firstVal;
    } else if (!lastName && (key === 'last_name' || key === 'ho')) {
      lastName = firstVal;
    } else if (!phone && (key === 'phone_number' || key === 'phone' || key === 'so_dien_thoai' || key === 'sdt' || key === 'mobile' || key === 'work_phone_number')) {
      const cleaned = firstVal.replace(/[^+\d\s().-]/g, '').trim().slice(0, 30);
      const digits = cleaned.replace(/\D/g, '');
      if (digits.length >= 7 && cleaned !== '' && /^[+\d][\d\s().-]{0,29}$/.test(cleaned) && phoneKey(cleaned) !== null) phone = cleaned;
    } else if (!email && (key === 'email' || key === 'work_email')) {
      const candidate = firstVal.trim().toLowerCase();
      if (candidate.length <= 254 && isMailAddress(candidate) && z.email().safeParse(candidate).success) email = candidate;
    }
  }
  const combinedName = fullName ?? ([lastName, firstName].filter(Boolean).join(' ').trim() || null);
  return { name: combinedName ? combinedName.slice(0, 200) : null, phone, email };
}

// Renders tainted Meta Lead Ads answers as one clean, bounded inbound message body.
export function formatLeadBody(fields: readonly ConversationLeadFieldInput[]): string {
  const lines: string[] = [];
  for (const field of fields) {
    const key = normalizeLeadKey(field.name);
    const label = LEAD_FIELD_LABELS[key] ?? cleanLeadLine(field.name.replace(/_/g, ' '), 100);
    const val = field.values
      .map((v) => cleanLeadLine(v, 1000))
      .filter((v) => v !== '')
      .join(', ');
    if (label && val) lines.push(`${label}: ${val}`);
  }
  const joined = lines.join('\n').slice(0, CONVERSATION_BODY_MAX);
  return joined !== '' ? joined : '(không có nội dung)';
}
export const zConversationAwayReplyEnqueue = z.strictObject({
  conversationId: zId,
  connectionId: zId,
  provider: z.string().min(1).max(64),
  conversationKind: z.string().min(1).max(32),
  direction: z.enum(['in', 'out']),
  fromBot: z.boolean(),
  isHistorySync: z.boolean(),
  messageSentAt: z.iso.datetime({ offset: true }),
  removed: z.boolean(),
  edited: z.boolean(),
  hiddenOnly: z.boolean(),
  predatesResolution: z.boolean(),
});
export type ConversationAwayReplyEnqueue = z.infer<typeof zConversationAwayReplyEnqueue>;
export const zConversationFaqReplyEnqueue = zConversationAwayReplyEnqueue.extend({
  inboundMessageId: zId,
});
export type ConversationFaqReplyEnqueue = z.infer<typeof zConversationFaqReplyEnqueue>;
export const zConversationIngested = z.strictObject({
  stored: z.number().int().min(0),
  duplicates: z.number().int().min(0),
  ignored: z.number().int().min(0),
  // A WhatsApp failed status that came before its reply's platform id was recorded (#3148): the worker keeps the notice and reads it again.
  deferred: z.number().int().min(0).optional(),
  // Email images whose bytes the worker still has to write (#2758): the reserved rows of the mail's message, new or left by a worker that died.
  images: z.array(z.strictObject({ attachmentId: zId, storageKey: z.string().min(1).max(200) })).optional(),
  // Live inbound direct messages that may qualify for an away auto-reply via the R2/external system command kernel.conversation.away_reply_enqueue (#6830).
  awayReplyCandidates: z.array(zConversationAwayReplyEnqueue).optional(),
  // Live inbound direct messages that may qualify for an owner-approved fixed keyword/FAQ auto-reply via kernel.conversation.faq_reply_enqueue (#12306).
  faqReplyCandidates: z.array(zConversationFaqReplyEnqueue).optional(),
  // Live inbound FB/IG comments that may qualify for anti-sniping phone auto-hide and/or keyword comment-to-DM private reply (#12845).
  commentAutoCandidates: z.array(zConversationCommentAutoCandidate).optional(),
});
export type ConversationIngested = z.infer<typeof zConversationIngested>;

// Verified inline raster customer avatar data URL bounds (#11991): mirrors #9013 channel avatar CHECK
// constraint (PNG/JPEG/WebP binary magic bytes only, never SVG or HTML, <= 96 KiB raw / <= 128 KiB data URL).
export const CONVERSATION_AVATAR_MAX_BYTES = 131_072;
export const CONVERSATION_AVATAR_RAW_MAX_BYTES = 98_304;
const CONVERSATION_AVATAR_DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

/** Validates an inline raster customer avatar data URL (PNG/JPEG/WebP magic bytes, canonical base64, bounded bytes). */
export function isValidConversationAvatarDataUrl(url: string): boolean {
  if (url.length > CONVERSATION_AVATAR_MAX_BYTES) return false;
  const match = CONVERSATION_AVATAR_DATA_URL_RE.exec(url);
  if (!match) return false;
  const mime = match[1] as 'image/png' | 'image/jpeg' | 'image/webp';
  const data = match[2] as string;
  if (data.length < 16) return false;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const rawBytes = (data.length / 4) * 3 - padding;
  if (rawBytes <= 0 || rawBytes > CONVERSATION_AVATAR_RAW_MAX_BYTES) return false;
  let head: string;
  try {
    head = atob(data.slice(0, 16));
  } catch {
    return false;
  }
  const b = Uint8Array.from(head, (ch) => ch.charCodeAt(0));
  if (mime === 'image/png') {
    return b.byteLength >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  }
  if (mime === 'image/jpeg') {
    return b.byteLength >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  }
  return (
    b.byteLength >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  );
}

// What a thread's customer looks like on screen: the platform's name when it gave one, else a short tail of its id.
export const zConversationContact = z.strictObject({
  identityId: zId.nullable(),
  displayName: z.string().nullable(),
  // Verified inline raster customer avatar cached server-side (#11991), populated on thread detail (`conversation.get`) and null on lightweight list responses (`conversation.list`).
  avatarDataUrl: z.string().nullable().optional(),
  // Cache-busting version token (`avatar_synced_at` ISO timestamp) when an active non-erased avatar exists (#11991); list rows fetch missing avatars once via `conversations.avatars`.
  avatarVersion: z.string().nullable().optional(),
  idTail: z.string(),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  // Who linked the thread to that customer (#8188): a person, or a connected AI app (a grant). A link of an AI app is shown so a person can confirm it; only a person's link lets a
  // customer's message stand as their acceptance of a quote. Absent when the thread has no customer.
  partyLinkedBy: z.enum(['person', 'grant']).optional(),
  // An email thread's sender address (#2439), shown beside the name, which the sender chose: null for every other kind.
  address: z.string().nullable().optional(),
});
export type ConversationContact = z.infer<typeof zConversationContact>;

export const zConversationSummary = z.strictObject({
  id: zId,
  kind: zConversationKind,
  status: zConversationStatus,
  channel: z.strictObject({ connectionId: zId, provider: z.string(), displayName: z.string() }),
  postId: z.string().nullable(),
  contact: zConversationContact,
  assigneeUserId: zId.nullable(),
  lastSeq: z.number().int(),
  lastMessageAt: z.iso.datetime({ offset: true }).nullable(),
  lastInboundAt: z.iso.datetime({ offset: true }).nullable(),
  replyWindowUntil: z.iso.datetime({ offset: true }).nullable(),
  preview: z.string(),
  unread: z.boolean(),
  // The other members who are typing a reply to this thread now (CV3, #2306): their markers have not expired. Never the reader's own.
  composing: z.array(zId),
  // The intent a person applied (CV3, #2306), or null. Never what the AI coworker suggests: that is read apart and shown as a suggestion.
  intent: zConversationIntent.nullable(),
  // An email thread's subject line (#2439): the sender's own words, shown in the thread header; null for every other kind.
  subject: z.string().nullable().optional(),
  // An email thread that was opened by a mail whose sender the receiving server did not vouch for (#2439): shown with a mark.
  senderUnverified: z.boolean().optional(),
  // Meta Lead Ads context (#8175): form and ad names for read-only `lead` threads; absent for every other kind.
  lead: z
    .strictObject({
      formName: z.string().nullable(),
      adName: z.string().nullable(),
      formId: z.string().nullable(),
    })
    .optional(),
  // Read-only marketplace order reference for a linked TikTok Shop buyer chat thread (#8186); null or absent otherwise.
  marketplaceOrderNo: z.string().nullable().optional(),
  // Email campaign attribution (#9834): set when a verified inbound email reply matched an outbound campaign mail.
  campaign: z
    .strictObject({
      id: zId,
      name: z.string().nullable(),
      mailMessageId: zId.nullable(),
    })
    .nullable()
    .optional(),
});
export type ConversationSummary = z.infer<typeof zConversationSummary>;

// A stored or permanently refused media attachment of a message (#2357, #9833): stored bytes are read through the authenticated
// attachment route, never rendered inline as HTML.
export const CONVERSATION_ATTACHMENT_AI_STATES = ['none', 'requested', 'ready', 'failed'] as const;
export type ConversationAttachmentAiState = (typeof CONVERSATION_ATTACHMENT_AI_STATES)[number];
export const CONVERSATION_ATTACHMENT_AI_NOTE_MAX = 8_000;

export const zConversationAttachmentView = z.strictObject({
  id: zId,
  mediaKind: z.enum(CONVERSATION_ATTACHMENT_KINDS),
  state: z.enum(['stored', 'failed']),
  contentType: z.enum(CONVERSATION_ATTACHMENT_TYPES).nullable(),
  fileName: z.string().nullable(),
  sizeBytes: z.number().int().nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationSeconds: z.number().int().nullable(),
  failureCode: z.string().nullable(),
  aiState: z.enum(CONVERSATION_ATTACHMENT_AI_STATES),
  aiNote: z.string().nullable(),
  aiTainted: z.boolean(),
  aiErrorCode: z.string().nullable(),
});
export type ConversationAttachmentView = z.infer<typeof zConversationAttachmentView>;

export const zConversationMessage = z.strictObject({
  id: zId,
  seq: z.number().int(),
  direction: z.enum(MESSAGE_DIRECTIONS),
  authorKind: z.enum(MESSAGE_AUTHOR_KINDS),
  authorUserId: zId.nullable(),
  // The customer who wrote it, by the name the platform gave or the tail of their id: in a comment thread each reply has its own author,
  // who is not always the thread's contact. Null for the org's own messages.
  authorName: z.string().nullable(),
  authorTail: z.string().nullable(),
  // Identity id of the customer who authored this message, used to look up deduplicated avatars on ConversationDetail.authorAvatars (#11991).
  authorIdentityId: zId.nullable().optional(),
  body: z.string(),
  attachments: z.array(zConversationAttachmentView),
  sentAt: z.iso.datetime({ offset: true }),
  sendState: z.enum(MESSAGE_SEND_STATES).nullable(),
  sendErrorCode: z.string().nullable(),
  hidden: z.boolean(),
  hideRequest: z.enum(HIDE_REQUESTS).nullable(),
  hideErrorCode: z.string().nullable(),
  hideUncertain: z.boolean().optional(),
  hideRejected: z.boolean().optional(),
  removed: z.boolean(),
  // Fixed Zalo OA share-info card template marker (#8183) when this outbound message is a share-info card.
  templateKind: z.enum(['zalo_share_info']).nullable().optional(),
  // Auto-reply metadata (#6830, #12306, #12845) so the thread timeline clearly marks owner-approved fixed automated replies.
  isAutoReply: z.boolean().optional(),
  autoReplyKind: z.enum(['away', 'faq', 'comment_keyword']).nullable().optional(),
  autoReplyRuleId: zId.nullable().optional(),
  // Reason a comment was automatically hidden by anti-sniping automation (#12845), cleared on manual unhide.
  autoHiddenReason: z.enum(['vn_phone']).nullable().optional(),
  // The private-reply conversation started from this comment (CV4, #2308), when the reader may see it.
  privateReplyConversationId: zId.nullable().optional(),
});
export type ConversationMessage = z.infer<typeof zConversationMessage>;

// `actorOrigin` 'mcp' and `tainted`: a connected AI app wrote the note under the name of the person who connected it; the screen says so (#4149).
export const zConversationNote = z.strictObject({
  id: zId,
  authorUserId: zId,
  body: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
  actorOrigin: z.enum(['ui', 'mcp']),
  tainted: z.boolean(),
  mentionedUserIds: z.array(zId).max(CONVERSATION_NOTE_MENTIONS_MAX).optional(),
});
export type ConversationNote = z.infer<typeof zConversationNote>;

// Vy's draft of a reply (CV8, #2310) and privacy-safe human-approved outcome measurement (#7951).
// Always tainted: a model wrote it from a customer's text, so the screen says so and a person reads it, edits it and sends it.
export const CONVERSATION_DRAFT_STATES = ['requested', 'live', 'used', 'discarded', 'stale'] as const;
export const CONVERSATION_DRAFT_EDIT_BANDS = ['unchanged', 'minor_edit', 'major_edit'] as const;
export type ConversationDraftEditBand = (typeof CONVERSATION_DRAFT_EDIT_BANDS)[number];
export const CONVERSATION_DRAFT_DISCARD_REASONS = ['dismissed', 'retried', 'manual_reply', 'system_none'] as const;
export type ConversationDraftDiscardReason = (typeof CONVERSATION_DRAFT_DISCARD_REASONS)[number];
export const CONVERSATION_REPLY_ASSIST_MODES = ['ai_draft', 'saved_reply', 'manual'] as const;
export type ConversationReplyAssistMode = (typeof CONVERSATION_REPLY_ASSIST_MODES)[number];
// Active handling time is capped at 30 minutes per reply to prevent idle-tab distortion; elapsed time matches the 7-day draft TTL.
export const CONVERSATION_REPLY_ACTIVE_MS_MAX = 30 * 60_000;
export const CONVERSATION_REPLY_ELAPSED_MS_MAX = 7 * 24 * 60 * 60_000;
export const CONVERSATION_DRAFT_OUTCOMES_WINDOWS = [7, 30, 90] as const;
export type ConversationDraftOutcomesWindow = (typeof CONVERSATION_DRAFT_OUTCOMES_WINDOWS)[number];
// Minimum timed human replies in both AI-assisted and manual groups before reporting a net active handling time delta.
export const CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE = 10;

// Deterministic coarse edit band from normalized diff size: unchanged (0), minor_edit (<= 25%), major_edit (> 25%).
// Uses integer arithmetic (editSize * 4 <= base) to match the SQL fallback expression with zero floating-point drift.
export function classifyDraftEditBand(editSize: number, draftLength: number, finalLength: number): ConversationDraftEditBand {
  const safeEdit = Math.max(0, Math.trunc(editSize));
  if (safeEdit === 0) return 'unchanged';
  const base = Math.max(Math.trunc(draftLength), Math.trunc(finalLength), 1);
  return safeEdit * 4 <= base ? 'minor_edit' : 'major_edit';
}

// Clamps optional client-reported reply handling durations into safe non-negative integer bounds with activeMs <= elapsedMs.
export function clampReplyTiming(input: { activeMs?: number | null | undefined; elapsedMs?: number | null | undefined }): {
  activeMs: number | null;
  elapsedMs: number | null;
} {
  const elapsedMs =
    typeof input.elapsedMs === 'number' && Number.isFinite(input.elapsedMs)
      ? Math.max(0, Math.min(CONVERSATION_REPLY_ELAPSED_MS_MAX, Math.trunc(input.elapsedMs)))
      : null;
  const rawActive =
    typeof input.activeMs === 'number' && Number.isFinite(input.activeMs)
      ? Math.max(0, Math.min(CONVERSATION_REPLY_ACTIVE_MS_MAX, Math.trunc(input.activeMs)))
      : null;
  const activeMs = rawActive === null ? null : elapsedMs !== null ? Math.min(rawActive, elapsedMs) : rawActive;
  return { activeMs, elapsedMs };
}

export const zConversationDraftView = z.strictObject({
  id: zId,
  state: z.enum(['requested', 'live']),
  source: z.enum(['auto', 'asked']),
  // Null while requested.
  body: z.string().nullable(),
  tainted: z.literal(true),
});
export type ConversationDraftView = z.infer<typeof zConversationDraftView>;

// A saved reply as the reply box offers it beside the draft: matched by the words of the customer's last message.
export const SAVED_REPLY_TITLE_MAX = 100;
export const SAVED_REPLY_BODY_MAX = 2000;
export const SAVED_REPLY_KEYWORDS_MAX = 20;
export const SAVED_REPLY_KEYWORD_MAX = 40;
export const SAVED_REPLIES_MAX = 200;
// How many of the thread's last messages a draft reads.
export const CONVERSATION_DRAFT_MESSAGES = 12;
export const zSavedReplyView = z.strictObject({ id: zId, title: z.string(), body: z.string(), keywords: z.array(z.string()), useCount: z.number().int() });
export type SavedReplyView = z.infer<typeof zSavedReplyView>;

// Placeholders a saved reply may hold (#3102, #9086, plan docs/plan/conversations.md section 5.6): filled in the reply
// box when picked so a person reads the final plain text before pressing Send. `hasNamePlaceholder` and `fillNamePlaceholder`
// remain focused on `{tên}` so existing send guards and AI draft checks keep their exact behaviour.
export const SAVED_REPLY_NAME_PLACEHOLDER = '{tên}';
export const SAVED_REPLY_COMPANY_PLACEHOLDER = '{công_ty}';
export const SAVED_REPLY_BOOKING_PLACEHOLDER = '{lịch_hẹn}';
export const SAVED_REPLY_DEAL_PLACEHOLDER = '{cơ_hội}';
export const SAVED_REPLY_PORTAL_URL_PLACEHOLDER = '{{party.portal_url}}';
export const SAVED_REPLY_PLACEHOLDERS = [
  SAVED_REPLY_NAME_PLACEHOLDER,
  SAVED_REPLY_COMPANY_PLACEHOLDER,
  SAVED_REPLY_BOOKING_PLACEHOLDER,
  SAVED_REPLY_DEAL_PLACEHOLDER,
  SAVED_REPLY_PORTAL_URL_PLACEHOLDER,
] as const;
// One or two braces each side ("{tên}", "{{tên}}", "{{party.portal_url}}"): bounded, so a text of many braces cannot make the match slow.
const NAME_PLACEHOLDER = /\{{1,2}[^\S\n]*t[eê]n[^\S\n]*\}{1,2}/giu;
const MERGE_PLACEHOLDERS = /\{{1,2}[^\S\n]*(?:(t[eê]n)|(c[oô]ng[ \t_]+ty|company(?:[ \t_]+name)?)|(l[iị]ch[ \t_]+h[eẹ]n|(?:next[ \t_]+)?booking)|(c[oơ][ \t_]+h[oộ]i|(?:open[ \t_]+)?deal)|(party\.portal_url|c[oổ]ng[ \t_]+kh[aá]ch[ \t_]+h[aà]ng))[^\S\n]*\}{1,2}/giu;
// The longest merge value put into a reply: untrusted CRM/platform text of any length is sanitized to one line of plain text.
const FILLED_NAME_MAX = 100;
const FILLED_DEAL_MAX = 120;
const FILLED_PORTAL_URL_MAX = 240;
const PORTAL_URL_HASH_RE = /^(?:https?:\/\/[^\s/?#]+\/-\/customer#[A-Za-z0-9_-]{43}|\/-\/customer#[A-Za-z0-9_-]{43})$/;
const MISSING_MARK = '\uE000';

/** Picks the contact name used to fill `{tên}`: the linked contact's name first, else the name the platform gave, or null when neither is usable. */
export function contactNameOf(contact: { partyName: string | null | undefined; displayName: string | null | undefined }): string | null {
  return contact.partyName?.trim() || contact.displayName?.trim() || null;
}

/** Whether the text still holds the contact-name placeholder (a reply with one is refused by the send command). */
export function hasNamePlaceholder(text: string): boolean {
  return new RegExp(NAME_PLACEHOLDER.source, NAME_PLACEHOLDER.flags).test(text.normalize('NFC'));
}

// One line of plain text, no control or invisible characters, no braces (so substituted text can never write a placeholder),
// bounded to `maxLen` Unicode code points. Null when nothing is left.
function usableMergeValue(value: string | null | undefined, maxLen = FILLED_NAME_MAX): string | null {
  if (!value) return null;
  const cleaned = Array.from(
    value
      .normalize('NFC')
      .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  )
    .slice(0, maxLen)
    .join('')
    .trim();
  return cleaned === '' ? null : cleaned;
}

// Each missing placeholder becomes `MISSING_MARK`, and only adjacent spaces/empty parens/punctuation marks are tidied.
function tidyDroppedMarkers(text: string): string {
  return text
    .replace(/\([^\S\n]*\uE000[^\S\n]*\)/gu, MISSING_MARK)
    .replace(/\[[^\S\n]*\uE000[^\S\n]*\]/gu, MISSING_MARK)
    .replace(/\uE000(?:[^\S\n]*\uE000)+/gu, MISSING_MARK)
    .replace(/(^|\n)[^\S\n]*\uE000[^\S\n]*(?:[,;:]+[^\S\n]*)?/gu, '$1')
    .replace(/[,;:][^\S\n]*\uE000(?=[,.!?…])/gu, '')
    .replace(/([([])[^\S\n]*\uE000[^\S\n]*/gu, '$1')
    .replace(/[^\S\n]*\uE000(?=[,.;:!?…)\]])/gu, '')
    .replace(/[^\S\n]*\uE000[^\S\n]*(?=\n|$)/gu, '')
    .replace(/[^\S\n]*\uE000[^\S\n]*/gu, ' ')
    .trim();
}

/** Fills `{tên}` of a saved reply (or of a draft that kept it) with the contact's name. With no usable name the placeholder is dropped and the text
 * around it tidied (no double space, no space or stray comma before a mark), so no `{tên}` ever stays. A text with no placeholder comes back unchanged. */
export function fillNamePlaceholder(text: string, name: string | null | undefined): string {
  const body = text.normalize('NFC');
  if (!hasNamePlaceholder(body)) return text;
  const filled = usableMergeValue(name, FILLED_NAME_MAX);
  if (filled !== null) return body.replace(NAME_PLACEHOLDER, () => filled);
  return tidyDroppedMarkers(body.replaceAll(MISSING_MARK, '').replace(NAME_PLACEHOLDER, MISSING_MARK));
}

export interface SavedReplyMergeValues {
  contactName?: string | null | undefined;
  companyName?: string | null | undefined;
  nextBookingTime?: string | null | undefined;
  openDealTitle?: string | null | undefined;
  portalUrl?: string | null | undefined;
}

function usablePortalUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > FILLED_PORTAL_URL_MAX) return null;
  return PORTAL_URL_HASH_RE.test(trimmed) ? trimmed : null;
}

/** Fills all saved reply merge fields (`{tên}`, `{công_ty}`, `{lịch_hẹn}`, `{cơ_hội}`, `{{party.portal_url}}`) as plain text with safe fallbacks for missing values. */
export function fillSavedReplyPlaceholders(text: string, values: SavedReplyMergeValues): string {
  const body = text.normalize('NFC');
  const contact = usableMergeValue(values.contactName, FILLED_NAME_MAX);
  const company = usableMergeValue(values.companyName, FILLED_NAME_MAX);
  const booking = usableMergeValue(values.nextBookingTime, FILLED_NAME_MAX);
  const deal = usableMergeValue(values.openDealTitle, FILLED_DEAL_MAX);
  const portalUrl = usablePortalUrl(values.portalUrl);
  let matched = false;
  let hasMissing = false;
  const replaced = body
    .replaceAll(MISSING_MARK, '')
    .replace(
      MERGE_PLACEHOLDERS,
      (_m: string, gName?: string, gCompany?: string, gBooking?: string, gDeal?: string, gPortal?: string) => {
        matched = true;
        const val =
          gName !== undefined
            ? contact
            : gCompany !== undefined
              ? company
              : gBooking !== undefined
                ? booking
                : gDeal !== undefined
                  ? deal
                  : gPortal !== undefined
                    ? portalUrl
                    : null;
        if (val !== null) return val;
        hasMissing = true;
        return MISSING_MARK;
      },
    );
  if (!matched) return text;
  return hasMissing ? tidyDroppedMarkers(replaced) : replaced;
}

// Another thread of the same customer, as the contact panel lists it: what it is and where it stands.
export const CONVERSATION_OTHERS_MAX = 10;
// How much of another thread's last message the contact panel shows to tell the threads apart (#3722, Engage audit IN-13).
export const CONVERSATION_OTHER_PREVIEW_CHARS = 40;
export const zConversationOther = z.strictObject({
  id: zId,
  kind: zConversationKind,
  status: zConversationStatus,
  channel: z.strictObject({ connectionId: zId, provider: z.string(), displayName: z.string() }),
  lastMessageAt: z.iso.datetime({ offset: true }).nullable(),
  // What tells the threads apart in the Inbox's contact panel (#3722): an email thread's subject, the first CONVERSATION_OTHER_PREVIEW_CHARS characters of
  // the last message (the list's preview rule, as the reader's own row-level security shows it), and whether the reader has not read it. Only
  // kernel.conversation.get fills them; the CRM's lists of a contact's threads carry no text and leave them out.
  subject: z.string().nullable().optional(),
  preview: z.string().max(CONVERSATION_OTHER_PREVIEW_CHARS).optional(),
  unread: z.boolean().optional(),
});
export type ConversationOther = z.infer<typeof zConversationOther>;

// Zalo OA share-info card (#8183, owner decision 2026-12-12): fixed Ludy template with owner-editable title & subtitle (never AI text),
// sent inside the active Zalo OA 48-hour free reply window; customer submission records Decree 13 consent and fills empty fields only.
export const ZALO_SHARE_INFO_DEFAULT_TITLE = 'Chia sẻ thông tin liên hệ';
export const ZALO_SHARE_INFO_DEFAULT_SUBTITLE = 'Chia sẻ thông tin để shop giao hàng và chăm sóc';
export const ZALO_SHARE_INFO_TITLE_MAX = 100;
export const ZALO_SHARE_INFO_SUBTITLE_MAX = 300;
export const ZALO_SHARE_INFO_FIELDS = ['name', 'phone', 'address'] as const;
export const ZALO_SHARE_INFO_PENDING_STATUSES = ['none', 'pending', 'accepted', 'dismissed'] as const;

export const zConversationRequestInfo = z.strictObject({ conversationId: zId });
export const zConversationRequestInfoResult = z.strictObject({ messageId: zId, seq: z.number().int() });
export type ConversationRequestInfoResult = z.infer<typeof zConversationRequestInfoResult>;

export const zZaloShareInfoSetting = z.strictObject({
  title: z.string(),
  subtitle: z.string(),
  isDefault: z.boolean(),
});
export type ZaloShareInfoSetting = z.infer<typeof zZaloShareInfoSetting>;

export const zZaloShareInfoSettingSet = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(ZALO_SHARE_INFO_TITLE_MAX)
    .refine(noNul, 'NUL character')
    .refine((s) => !s.includes('\n') && !s.includes('\r'), 'Title must be a single line')
    .nullable(),
  subtitle: z.string().trim().min(1).max(ZALO_SHARE_INFO_SUBTITLE_MAX).refine(noNul, 'NUL character').nullable(),
});

export const zZaloShareInfoIngest = z.strictObject({
  connectionId: zId,
  userId: z.string().min(1).max(200).refine(noNul, 'NUL character'),
  eventKey: z.string().min(1).max(300).refine(noNul, 'NUL character'),
  sharedAt: z.iso.datetime({ offset: true }),
  name: z.string().trim().min(1).max(300).refine(noNul, 'NUL character').nullable(),
  phone: z.string().trim().min(1).max(40).refine(noNul, 'NUL character').nullable(),
  address: z.string().trim().min(1).max(500).refine(noNul, 'NUL character').nullable(),
});

export const zConversationShareConsentView = z.strictObject({
  id: zId,
  source: z.literal('zalo_share_info'),
  sharedAt: z.iso.datetime({ offset: true }),
  purposeText: z.string(),
  sharedFields: z.array(z.enum(ZALO_SHARE_INFO_FIELDS)),
  pendingPhone: z.string().nullable(),
  pendingPhoneStatus: z.enum(ZALO_SHARE_INFO_PENDING_STATUSES),
});
export type ConversationShareConsentView = z.infer<typeof zConversationShareConsentView>;

export const zConversationSharePhoneResolve = z.strictObject({
  consentId: zId,
  action: z.enum(['accept', 'dismiss']),
});

export const zConversationSharePhoneResolved = z.strictObject({
  consentId: zId,
  status: z.enum(['accepted', 'dismissed']),
  partyId: zId.nullable(),
});
export type ConversationSharePhoneResolved = z.infer<typeof zConversationSharePhoneResolved>;

export const zConversationSavedReplyContext = z.strictObject({
  companyName: z.string().nullable(),
  nextBookingAt: z.iso.datetime({ offset: true }).nullable(),
  openDealTitle: z.string().nullable(),
  hasActivePortalLink: z.boolean().optional(),
  activePortalLinkId: zId.nullable().optional(),
});
export type ConversationSavedReplyContext = z.infer<typeof zConversationSavedReplyContext>;

export const zConversationDetail = z.strictObject({
  conversation: zConversationSummary,
  messages: z.array(zConversationMessage),
  // Deduplicated raster avatars for additional customer authors in comment threads whose identity differs from conversation.contact.identityId (#11991).
  authorAvatars: z.record(zId, z.string().refine(isValidConversationAvatarDataUrl, 'Invalid raster avatar data URL')).optional(),
  notes: z.array(zConversationNote),
  // The comment thread a private reply continues, when the reader may see it.
  parentId: zId.nullable(),
  // Whether a reply can be sent now, else why not (a code the screen turns into words).
  reply: z.strictObject({ allowed: z.boolean(), reason: z.enum(['channel_inactive', 'not_supported', 'window_closed', 'business_stopped', 'business_read_only']).nullable() }),
  // Whether the platform lets the channel hide a comment of this thread now: the provider's rule, and for YouTube (#3808) a grant that holds the comment
  // scope. Absent from an older answer: the screen then falls back to the provider's rule.
  hideAllowed: z.boolean().optional(),
  // Whether the fixed Zalo OA share-info card can be sent right now (Zalo OA direct thread inside the active free reply window, #8183).
  shareInfoAllowed: z.boolean().optional(),
  // Latest Decree 13 Zalo OA share-info consent record (and any pending suggested phone change) for this thread (#8183).
  shareConsent: zConversationShareConsentView.nullable().optional(),
  // Events of this channel may be missing between these two times (the platform's history could not be read back far enough to fill
  // them): shown on a thread that was active after `from`.
  gap: z.strictObject({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) }).nullable(),
  // Vy's draft for the last customer message, when one is in play (CV8), and the saved replies that answer its words (at most three, best first).
  draft: zConversationDraftView.nullable(),
  suggestions: z.array(zSavedReplyView),
  // The customer's other threads that the reader may read (CV3, the contact panel): newest first, at most CONVERSATION_OTHERS_MAX.
  others: z.array(zConversationOther),
  // Linked contact & CRM context used to fill saved reply merge fields when composing a reply (#9086).
  savedReplyContext: zConversationSavedReplyContext.optional(),
  // Latest Uy marketing-suppression proposal for an opt-out campaign reply (#9834).
  suppressionProposal: z
    .strictObject({
      id: zId,
      status: z.enum(['pending', 'approved', 'executed', 'rejected', 'failed', 'expired']),
      detector: z.enum(['keyword', 'ai']).nullable(),
    })
    .nullable()
    .optional(),
  // Original post excerpt and safe https: permalink for comment_thread conversations (#13677).
  postContext: zConversationPostContext.nullable().optional(),
});
export type ConversationDetail = z.infer<typeof zConversationDetail>;

// What a search looks through (#8202): the threads active in the last CONVERSATION_SEARCH_DAYS days that the caller may read, the newest CONVERSATION_SEARCH_THREADS of them, and in each the
// newest CONVERSATION_SEARCH_PER_THREAD messages, so a search costs about the same on a small inbox and on one with years of history. The rows read are bounded before row security runs on a
// message (a member who reads few threads gets no thread to read, not a walk of every message), and each thread's newest messages come straight off conversation_message_recent_idx.
// A search of messages says so (searchPartial) and the Inbox tells the person that older ones were not searched.
export const CONVERSATION_SEARCH_THREADS = 500;
export const CONVERSATION_SEARCH_PER_THREAD = 20;
export const CONVERSATION_SEARCH_DAYS = 90;
// "Search older messages" (#8202): each press n (1..CONVERSATION_SEARCH_OLDER_PAGES) reads, in the same kind of threads, the next CONVERSATION_SEARCH_PER_THREAD messages of each thread (ranks
// n x PER_THREAD to (n + 1) x PER_THREAD), in the newest CONVERSATION_SEARCH_OLDER_THREADS threads, so the search reaches the CONVERSATION_SEARCH_DEPTH_MAX newest messages of a thread and
// no further. A press costs at most OLDER_THREADS x (n + 1) x PER_THREAD message index rows, row security on each, and stops there.
export const CONVERSATION_SEARCH_OLDER_PAGES = 4;
export const CONVERSATION_SEARCH_OLDER_THREADS = 100;
export const CONVERSATION_SEARCH_DEPTH_MAX = CONVERSATION_SEARCH_PER_THREAD * (CONVERSATION_SEARCH_OLDER_PAGES + 1);
export const zConversationList = z.strictObject({
  status: zConversationStatus.optional(),
  kind: zConversationKind.optional(),
  connectionId: zId.optional(),
  // Filter comment_thread conversations to one platform post id (combined with connectionId when known).
  externalPostId: z.string().trim().min(1).max(300).refine(noNul, 'NUL character').optional(),
  // The threads under these posts (a post page lists the threads of all its channels).
  posts: z.array(z.strictObject({ connectionId: zId, externalPostId: z.string().min(1).max(300) })).min(1).max(CONVERSATION_POSTS_MAX).optional(),
  assignee: z.enum(['me', 'none']).optional(),
  // The threads a person labelled with this intent, or those with no label (CV3, #2306).
  intent: z.union([zConversationIntent, z.literal('none')]).optional(),
  // A search over the customer's name, the contact's name and the words of the thread, ignoring case, Vietnamese marks and punctuation (CV3).
  q: z.string().trim().min(1).max(CONVERSATION_SEARCH_MAX).refine(noNul, 'NUL character').optional(),
  // With q: the threads the next older messages (see CONVERSATION_SEARCH_OLDER_PAGES) match, and no other (the first read has the names and the newest messages).
  olderPage: z.number().int().min(1).max(CONVERSATION_SEARCH_OLDER_PAGES).optional(),
  limit: z.number().int().min(1).max(CONVERSATION_LIST_MAX).default(50),
  // The last thread of the previous page: lastMessageAt (null for none) and id.
  before: z.strictObject({ at: z.iso.datetime({ offset: true }).nullable(), id: zId }).optional(),
});
export const zConversationListed = z.strictObject({ conversations: z.array(zConversationSummary), more: z.boolean(), searchPartial: z.boolean().optional() });
export type ConversationListed = z.infer<typeof zConversationListed>;

export const CONVERSATION_AVATARS_BATCH_MAX = 100;
export const zConversationAvatars = z.strictObject({
  identityIds: z.array(zId).min(1).max(CONVERSATION_AVATARS_BATCH_MAX),
});
export const zConversationAvatarsResult = z.strictObject({
  avatars: z.record(zId, z.string()),
});
export type ConversationAvatarsResult = z.infer<typeof zConversationAvatarsResult>;

export const zConversationCounts = z.strictObject({
  kind: zConversationKind.optional(),
  connectionId: zId.optional(),
  // Filter comment_thread counts to one platform post id (matches list filter).
  externalPostId: z.string().trim().min(1).max(300).refine(noNul, 'NUL character').optional(),
  // The same posts filter as the list, so the tabs of a post page count what the list shows.
  posts: z.array(z.strictObject({ connectionId: zId, externalPostId: z.string().min(1).max(300) })).min(1).max(CONVERSATION_POSTS_MAX).optional(),
});
export const zConversationCounted = z.strictObject({
  new: z.number().int(),
  pending: z.number().int(),
  resolved: z.number().int(),
  // Threads with a message the caller has not seen.
  unread: z.number().int(),
});
export type ConversationCounted = z.infer<typeof zConversationCounted>;

// Grouped facet counts for the 3-column Customer Inbox (#12162): assignee views (open threads),
// status counts, kind counts, and per-channel open/unread counts scoped strictly to channels and
// conversations visible to the caller under tenant RLS and conversation_access RBAC.
export const zConversationInboxFacetsInput = z.strictObject({
  status: zConversationStatus.optional(),
  kind: zConversationKind.optional(),
  connectionId: zId.optional(),
  externalPostId: z.string().trim().min(1).max(300).refine(noNul, 'NUL character').optional(),
});
export type ConversationInboxFacetsInput = z.infer<typeof zConversationInboxFacetsInput>;
export const zConversationChannelFacet = z.strictObject({
  connectionId: zId,
  provider: z.string(),
  displayName: z.string(),
  openCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
});
export type ConversationChannelFacet = z.infer<typeof zConversationChannelFacet>;
export const zConversationInboxFacets = z.strictObject({
  byAssignee: z.strictObject({
    me: z.number().int().min(0),
    unassigned: z.number().int().min(0),
  }),
  byStatus: z.strictObject({
    new: z.number().int().min(0),
    pending: z.number().int().min(0),
    resolved: z.number().int().min(0),
  }),
  byKind: z.strictObject({
    comment_thread: z.number().int().min(0),
    direct: z.number().int().min(0),
    email: z.number().int().min(0),
    lead: z.number().int().min(0),
  }),
  byChannel: z.array(zConversationChannelFacet),
});
export type ConversationInboxFacets = z.infer<typeof zConversationInboxFacets>;

// The comment threads still New (nobody has answered or resolved them) under each of the posts a screen shows (#3298): one grouped read for the whole
// page of the post list or the calendar. Only a post with at least one is listed; a count carries no text and no name.
// When includeTotal is true (#13687), `totals` also carries all comment_thread counts across statuses so Social Posts can link straight into Inbox.
export const zConversationPostCounts = z.strictObject({
  posts: z.array(z.strictObject({ connectionId: zId, externalPostId: z.string().min(1).max(300) })).min(1).max(CONVERSATION_POST_COUNTS_MAX),
  includeTotal: z.boolean().optional(),
});
export const zConversationPostTotal = z.strictObject({
  connectionId: zId,
  externalPostId: z.string(),
  total: z.number().int().min(1),
  pending: z.number().int().min(0),
  resolved: z.number().int().min(0),
});
export type ConversationPostTotal = z.infer<typeof zConversationPostTotal>;
export const zConversationPostCounted = z.strictObject({
  counts: z.array(z.strictObject({ connectionId: zId, externalPostId: z.string(), unanswered: z.number().int().min(1) })),
  totals: z.array(zConversationPostTotal).optional(),
});
export type ConversationPostCounted = z.infer<typeof zConversationPostCounted>;

export const zConversationGet = z.strictObject({
  conversationId: zId,
  // Optional monotonic sequence cursor (#8202): return only messages with seq > afterSeq (capped at CONVERSATION_MESSAGES_MAX; bounded to PG int4).
  afterSeq: z.number().int().min(0).max(2_147_483_647).optional(),
});
export const zConversationReply = z
  .strictObject({
    conversationId: zId,
    body: z.string().trim().max(CONVERSATION_REPLY_MAX).refine(noNul, 'NUL character'),
    // Optional staged outbound attachments uploaded via POST /api/conversations/:id/outbound-attachments (#13812).
    attachmentIds: z
      .array(zId)
      .min(1)
      .max(CONVERSATION_ATTACHMENTS_MAX)
      .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, 'each attachment once')
      .optional(),
    // The last message the sender saw: a newer one refuses the reply (CONVERSATION_MOVED).
    lastSeenSeq: z.number().int().min(0),
    // The draft this reply began from (CV8): it is marked used, with the lengths, coarse edit band and bounded timing, never the text.
    // Any other draft of the thread is discarded by a reply.
    draftId: zId.optional(),
    // The saved reply this reply began from: its use count goes up.
    savedReplyId: zId.optional(),
    // Optional verified stock item IDs read from `ludy_items_list` when an AI coworker drafts a price or stock answer (#6821).
    citedItemIds: z.array(zId).min(1).max(20).optional(),
    // Bounded client-measured active review/editing time and wall-clock elapsed time (#7951).
    activeMs: z.number().int().min(0).max(CONVERSATION_REPLY_ACTIVE_MS_MAX).optional(),
    elapsedMs: z.number().int().min(0).max(CONVERSATION_REPLY_ELAPSED_MS_MAX).optional(),
  })
  .refine((v) => v.body.length > 0 || (v.attachmentIds?.length ?? 0) > 0, {
    message: 'reply body or attachment is required',
    path: ['body'],
  })
  .refine((v) => v.activeMs === undefined || v.elapsedMs === undefined || v.activeMs <= v.elapsedMs, {
    message: 'activeMs must not exceed elapsedMs',
    path: ['activeMs'],
  });
export const zConversationOutboundAttachment = z.strictObject({
  id: zId,
  mediaKind: z.enum(CONVERSATION_OUTBOUND_MEDIA_KINDS),
  contentType: z.enum(CONVERSATION_OUTBOUND_TYPES),
  fileName: z.string().nullable(),
  sizeBytes: z.number().int().min(1).max(CONVERSATION_VIDEO_MAX_BYTES),
  width: z.number().int().min(1).max(100_000).nullable(),
  height: z.number().int().min(1).max(100_000).nullable(),
});
export type ConversationOutboundAttachment = z.infer<typeof zConversationOutboundAttachment>;
export const zConversationReplied = z.strictObject({ messageId: zId, seq: z.number().int() });
// A private reply in Messenger to a customer's comment on a Facebook Page post (CV4, #2308, plan section 7): opens a `direct` conversation
// linked to the comment thread (`parent_conversation_id`) and sends one message to `recipient: { comment_id }` within seven days of the comment.
export const zConversationPrivateReply = z.strictObject({
  messageId: zId,
  body: z.string().trim().min(1).max(CONVERSATION_FACEBOOK_DIRECT_MAX).refine(noNul, 'NUL character'),
  // Optional verified stock item IDs read from `ludy_items_list` when an AI coworker drafts a price or stock answer (#6821).
  citedItemIds: z.array(zId).min(1).max(20).optional(),
});
export const zConversationPrivateReplied = z.strictObject({
  conversationId: zId,
  messageId: zId,
  seq: z.number().int(),
});
export type ConversationPrivateReplied = z.infer<typeof zConversationPrivateReplied>;
export const zConversationSettle = z.strictObject({ messageId: zId, action: z.enum(['retry', 'mark_sent']) });
export const zConversationHide = z.strictObject({ messageId: zId, hidden: z.boolean() });
export const zConversationAssign = z.strictObject({ conversationId: zId, assigneeUserId: zId.nullable() });
export const zConversationId = z.strictObject({ conversationId: zId });
// Bounded bulk triage (#9086): up to 50 unique conversation IDs in the caller's active org.
export const CONVERSATION_BULK_RESOLVE_ACTIONS = ['resolve', 'reopen'] as const;
export type ConversationBulkResolveAction = (typeof CONVERSATION_BULK_RESOLVE_ACTIONS)[number];
export const CONVERSATION_BULK_SKIP_REASONS = ['not_allowed', 'unchanged', 'assignee_not_allowed'] as const;
export type ConversationBulkSkipReason = (typeof CONVERSATION_BULK_SKIP_REASONS)[number];
const zLowerId = zId.transform((id) => id.toLowerCase());
const uniqueConversationIds = (ids: readonly string[]) => new Set(ids).size === ids.length;
export const zConversationBulkIds = z.array(zLowerId).min(1).max(CONVERSATION_BULK_MAX).refine(uniqueConversationIds, 'each conversation once');
export const zConversationBulkResolve = z.strictObject({
  conversationIds: zConversationBulkIds,
  action: z.enum(CONVERSATION_BULK_RESOLVE_ACTIONS),
});
export type ConversationBulkResolveInput = z.infer<typeof zConversationBulkResolve>;
export const zConversationBulkAssign = z.strictObject({
  conversationIds: zConversationBulkIds,
  assigneeUserId: zLowerId.nullable(),
});
export type ConversationBulkAssignInput = z.infer<typeof zConversationBulkAssign>;
export const zConversationBulkResult = z.strictObject({
  done: z.array(zId),
  skipped: z.array(z.strictObject({ conversationId: zId, reason: z.enum(CONVERSATION_BULK_SKIP_REASONS) })),
});
export type ConversationBulkResult = z.infer<typeof zConversationBulkResult>;
export const zMcpConversationNoteAdd = z.strictObject({
  conversationId: zId,
  body: z.string().trim().min(1).max(CONVERSATION_NOTE_MAX).refine(noNul, 'NUL character'),
});
export const zConversationNoteAdd = z.strictObject({
  conversationId: zId,
  body: z.string().trim().min(1).max(CONVERSATION_NOTE_MAX).refine(noNul, 'NUL character'),
  mentionedUserIds: z.array(zId).max(CONVERSATION_NOTE_MENTIONS_MAX).optional(),
});
export const zConversationLinkContact = z.strictObject({ conversationId: zId, partyId: zId.nullable() });
// "Create task" from a conversation (CV3, #3295, plan docs/plan/conversations.md section 4 point 2): a person's own title (never the customer's words, which a task
// would show to every member), the seat that does it (none: the owner at the root of the chart) and a due date. The task links back to the thread.
export const CONVERSATION_FOLLOW_UP_TITLE_MAX = 300;
export const zConversationFollowUp = z.strictObject({
  conversationId: zId,
  title: z.string().trim().min(1).max(CONVERSATION_FOLLOW_UP_TITLE_MAX).refine(noNul, 'NUL character'),
  assigneePositionId: zId.nullable(),
  due: z.iso.datetime({ offset: true }).optional(),
});
export const zConversationFollowedUp = z.strictObject({ taskId: zId });
export type ConversationFollowedUp = z.infer<typeof zConversationFollowedUp>;
// Dy's task title suggestion in "Tạo việc" from a conversation (#6577, CV3): read-only, tainted, and editable before saving.
export const CONVERSATION_TASK_TITLE_AI_STATES = ['off', 'stopped', 'budget', 'ok', 'failed'] as const;
export type ConversationTaskTitleAiState = (typeof CONVERSATION_TASK_TITLE_AI_STATES)[number];
export const CONVERSATION_TASK_TITLE_MAX = 120;
export const CONVERSATION_TASK_TITLE_MESSAGES_MAX = 6;
export const CONVERSATION_TASK_TITLE_MESSAGE_CHARS = 500;
export const CONVERSATION_TASK_TITLE_SUBJECT_CHARS = 200;
export const CONVERSATION_TASK_TITLE_CHANNEL_CHARS = 80;
export const zConversationTaskTitleSuggestInput = z.strictObject({ conversationId: zId });
export type ConversationTaskTitleSuggestInput = z.infer<typeof zConversationTaskTitleSuggestInput>;
export const zConversationTaskTitleSuggestOutput = z.strictObject({
  ai: z.enum(CONVERSATION_TASK_TITLE_AI_STATES),
  title: z.string().max(CONVERSATION_TASK_TITLE_MAX).nullable(),
  tainted: z.literal(true),
});
export type ConversationTaskTitleSuggestOutput = z.infer<typeof zConversationTaskTitleSuggestOutput>;
export const zConversationTaskTitleSourceOutput = z.strictObject({
  conversationId: zId,
  kind: zConversationKind,
  channelName: z.string().max(CONVERSATION_TASK_TITLE_CHANNEL_CHARS),
  subject: z.string().max(CONVERSATION_TASK_TITLE_SUBJECT_CHARS).nullable(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  wordsAllowed: z.boolean(),
  messages: z
    .array(
      z.strictObject({
        from: z.enum(['customer', 'business']),
        text: z.string().max(CONVERSATION_TASK_TITLE_MESSAGE_CHARS),
      }),
    )
    .max(CONVERSATION_TASK_TITLE_MESSAGES_MAX),
});
export type ConversationTaskTitleSourceOutput = z.infer<typeof zConversationTaskTitleSourceOutput>;
export const zConversationTaskTitleAuditInput = z.strictObject({
  conversationId: zId,
  aiState: z.enum(CONVERSATION_TASK_TITLE_AI_STATES),
  messagesCount: z.number().int().min(0).max(CONVERSATION_TASK_TITLE_MESSAGES_MAX),
  sourceChars: z.number().int().min(0),
  suggested: z.boolean(),
  refusedCode: z.string().max(40).nullable(),
});
export type ConversationTaskTitleAuditInput = z.infer<typeof zConversationTaskTitleAuditInput>;
// The open tasks of one thread (any status but done and cancelled), the newest first, at most CONVERSATION_TASKS_MAX.
export const CONVERSATION_TASKS_MAX = 20;
export const zConversationTaskList = z.strictObject({
  tasks: z.array(
    z.strictObject({
      id: zId,
      title: z.string(),
      status: zTaskStatus,
      assigneePositionId: zId.nullable(),
      due: z.string().nullable(),
      createdAt: z.string(),
      // True for a task made from an AI coworker's approved ask (#4148): its title is an AI's text, and the panel marks it as the task board does.
      tainted: z.boolean(),
    }),
  ),
});
export type ConversationTaskList = z.infer<typeof zConversationTaskList>;
// A person applies an intent to a thread, changes it, or clears it (null) (CV3, #2306).
export const zConversationSetIntent = z.strictObject({ conversationId: zId, intent: zConversationIntent.nullable() });

// The AI coworker's suggestions, read apart from the thread and never stored (CV3, #2306). A suggestion only shows; a person applies it.
// ai: used (the answer came from the model or from what it answered a moment ago), off (the deployment has no model), budget (the org's AI budget of the
// month is spent), busy (too many AI calls just now) or failed (the model gave nothing usable). In every case but used the Inbox works as it did, with
// no suggestion and no error.
export const CONVERSATION_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed'] as const;
// What one suggestion reads of a thread: the customer's last messages, each cut to this many characters (the agent package's bounds, which a test compares).
export const CONVERSATION_INTENT_BATCH_MAX = 10;
export const CONVERSATION_INTENT_MESSAGES = 3;
export const CONVERSATION_INTENT_CHARS = 300;
export const zConversationIntentSuggest = z.strictObject({ conversationIds: z.array(zId).min(1).max(CONVERSATION_INTENT_BATCH_MAX) });
export const zConversationIntentSuggested = z.strictObject({
  ai: z.enum(CONVERSATION_AI_STATES),
  // One entry for each of the threads the reader may read, in the order asked; the intent is null where the model has no suggestion.
  suggestions: z.array(z.strictObject({ conversationId: zId, intent: zConversationIntent.nullable() })),
});
export type ConversationIntentSuggested = z.infer<typeof zConversationIntentSuggested>;
// The contacts a thread's customer may be (a person links one): a contact with the phone number the customer wrote first, then the contacts whose name
// resembles the customer's, ranked by the AI coworker when it is on.
export const CONVERSATION_CONTACT_MATCHES_MAX = 5;
export const zConversationContactMatches = z.strictObject({ conversationId: zId });
export const zConversationContactMatched = z.strictObject({
  ai: z.enum(CONVERSATION_AI_STATES),
  candidates: z.array(z.strictObject({ partyId: zId, name: z.string(), reason: z.enum(['email', 'phone', 'name']) })).max(CONVERSATION_CONTACT_MATCHES_MAX),
});
export type ConversationContactMatched = z.infer<typeof zConversationContactMatched>;
export const zConversationMarkRead = z.strictObject({ conversationId: zId, seq: z.number().int().min(0) });
export const zConversationDone = z.strictObject({ conversationId: zId });
// A demo comment on a post of a sandbox connection (a thread of its own, or a follow-up in one).
export const zConversationSandboxComment = z.strictObject({
  connectionId: zId,
  postId: z.string().min(1).max(300),
  text: z.string().trim().min(1).max(2000),
  fromName: z.string().trim().min(1).max(100).default('Khách thử nghiệm'),
  // A follow-up to this thread's top-level comment instead of a new top-level comment.
  threadId: z.string().min(1).max(300).optional(),
});
// What the worker reads beyond the webhook (CV5b, #2329): the account's recent history, and a customer's name. System commands.
// The relay hands the worker a read of one account's history or one customer's name (kernel.conversation.sync_request).
export const zConversationSyncRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('history'), connectionId: zId }),
  z.strictObject({ action: z.literal('profile'), connectionId: zId, identityId: zId }),
]);
export const zConversationHistoryBegin = z.strictObject({ connectionId: zId });
export const zConversationUncertainPageState = z.strictObject({
  heldPageToken: z.string().min(1).max(200).optional(),
  targets: z
    .record(z.string().regex(/^(thread:[A-Za-z0-9_.-]{10,160}|video:[A-Za-z0-9_-]{11})$/), z.string().min(1).max(200))
    .refine((r) => Object.keys(r).length <= 50, 'too many uncertain page targets')
    .optional(),
  preferTargets: z.boolean().optional(),
  deferredThreads: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[A-Za-z0-9_.-]{10,160}$/),
        videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
        since: z.iso.datetime({ offset: true }),
        pageToken: z.string().min(1).max(200).optional(),
      }),
    )
    .max(20)
    .optional(),
});
export const zConversationHistoryRecord = z.strictObject({
  connectionId: zId,
  // Every chat reached back to `since`: no gap is left. Else the period that may be missing.
  complete: z.boolean(),
  gapFrom: z.iso.datetime({ offset: true }).nullable(),
  gapTo: z.iso.datetime({ offset: true }).nullable(),
  // A provider that meters its API (YouTube, #3134): the units the pass spent, whether it read ('ok') or failed ('retry' worth trying again later, 'final'
  // until a person acts), how many new messages it stored, and until when the platform's own quota is spent. A failed pass leaves the gap and the
  // last-read time alone and only moves the counters and the next poll. Other providers leave it out.
  quota: z
    .strictObject({
      units: z.number().int().min(0).max(1000),
      outcome: z.enum(['ok', 'retry', 'final']),
      newMessages: z.number().int().min(0).max(100_000),
      blockedUntil: z.iso.datetime({ offset: true }).nullable(),
    })
    .optional(),
  // Rotation cursor and pagination tokens persisted from the adapter's actually-checked uncertain slice (#2331).
  uncertain: z
    .strictObject({
      lastMessageId: z.string().min(1).max(300).nullable().optional(),
      pages: zConversationUncertainPageState.optional(),
      expectedPagesVersion: z.string().min(1).max(64).optional(),
      checkedAt: z.iso.datetime({ offset: true }).optional(),
      uncheckableTargets: z
        .array(
          z.strictObject({
            target: z.string().regex(/^(thread:[A-Za-z0-9_.-]{10,160}|video:[A-Za-z0-9_-]{11})$/),
            messageIds: z.array(zThreadId).min(1).max(50),
            permanent: z.boolean(),
          }),
        )
        .max(50)
        .optional(),
    })
    .optional(),
});
export const zConversationProfileBegin = z.strictObject({ identityId: zId, connectionId: zId });
export const zConversationProfileApply = z.strictObject({
  identityId: zId,
  // The name the platform gave, or null when it has none (a definitive answer); `retry` leaves it to be asked again.
  displayName: z.string().trim().min(1).max(200).refine(noNul, 'NUL character').nullable(),
  // Verified inline raster customer avatar data URL (PNG/JPEG/WebP only, <= 131,072 bytes), or null when unavailable (#11991).
  avatarDataUrl: z.string().refine(isValidConversationAvatarDataUrl, 'Invalid raster avatar data URL').nullable().optional(),
  retry: z.boolean().default(false),
  // True when displayName is settled but a transient CDN download error should allow bounded avatar retry (#11991).
  avatarRetry: z.boolean().optional(),
});
// The images of a customer's messages (CV5c, #2357): the relay hands the worker one pending image to fetch (kernel.conversation.attachment_request,
// which marks it handed out and emits the event the queue takes, ids only), the job reads its address (a query), fetches it, stores the bytes and
// records the outcome. A failure that asking again will not change (a refused host, a wrong type, too large, gone) drops the image, and the
// message keeps its placeholder.
export const zConversationAttachmentRequest = z.strictObject({ attachmentId: zId });
export const zConversationAttachmentSource = z.strictObject({ attachmentId: zId });
export const zConversationAttachmentRecord = z
  .discriminatedUnion('outcome', [
    z.strictObject({
      outcome: z.literal('stored'),
      attachmentId: zId,
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      sizeBytes: z.number().int().min(1).max(CONVERSATION_ATTACHMENT_MAX_BYTES),
      contentType: z.enum(CONVERSATION_ATTACHMENT_TYPES),
      mediaKind: z.enum(CONVERSATION_ATTACHMENT_KINDS).optional(),
      fileName: zAttachmentFileName.nullable().optional(),
      durationSeconds: zAttachmentDuration.nullable().optional(),
      generation: z.string().min(1).max(1100),
      width: z.number().int().min(1).max(100_000).nullable(),
      height: z.number().int().min(1).max(100_000).nullable(),
    }),
    // retry: asking again may succeed (a timeout, a server error); else dropped or marked failed (keepRefusal=true) for user-visible refusals.
    z.strictObject({
      outcome: z.literal('failed'),
      attachmentId: zId,
      retry: z.boolean(),
      code: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
      keepRefusal: z.boolean().optional(),
    }),
  ])
  .refine(
    (v) => {
      if (v.outcome !== 'stored') return true;
      const inferredKind = conversationAttachmentKindOfType(v.contentType);
      if (v.mediaKind !== undefined && v.mediaKind !== inferredKind) return false;
      return v.sizeBytes <= conversationAttachmentMaxBytes(inferredKind);
    },
    { message: 'attachment size or kind disagrees with verified contentType' },
  );
export const zConversationAttachmentGet = z.strictObject({ attachmentId: zId });
// Dy voice-note transcript & PDF/Office file summary (#9833): a member asks on demand (`attachment_ai_request`), or the worker
// enqueues automatically after storing an audio/file attachment when `auto_attachment_ai` is enabled (`attachment_ai_enqueue`).
// The job claims the run (`attachment_ai_begin`), transcribes or extracts+summarizes outside the DB transaction, and records
// a tainted note or short error code (`attachment_ai_record`).
export const zConversationAttachmentAiRequest = z.strictObject({
  attachmentId: zId,
  retry: z.boolean().optional(),
});
export const zConversationAttachmentAiEnqueue = z.strictObject({ attachmentId: zId });
export const zConversationAttachmentAiBegin = z.strictObject({
  attachmentId: zId,
  retry: z.boolean().optional(),
});
export const zConversationAttachmentAiRecord = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('ready'),
    attachmentId: zId,
    note: z.string().trim().min(1).max(CONVERSATION_ATTACHMENT_AI_NOTE_MAX).refine(noNul, 'NUL character'),
  }),
  z.strictObject({
    outcome: z.literal('failed'),
    attachmentId: zId,
    code: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/),
  }),
  z.strictObject({
    outcome: z.literal('reset'),
    attachmentId: zId,
  }),
]);
export const zConversationSandboxQueued = z.strictObject({ queued: z.literal(true) });

// Retention (CV6, #2305): the months a thread is kept after its last message; null keeps it until a person deletes it. An org with
// no choice has the default.
export const CONVERSATION_RETENTION_MONTHS = [6, 12, 24] as const;
export const CONVERSATION_RETENTION_DEFAULT_MONTHS = 24;
const zRetentionMonths = z.union([z.literal(6), z.literal(12), z.literal(24)]).nullable();
export const zConversationRetentionSet = z.strictObject({ retentionMonths: zRetentionMonths });
export const zConversationRetention = z.strictObject({ retentionMonths: zRetentionMonths, isDefault: z.boolean() });
export type ConversationRetention = z.infer<typeof zConversationRetention>;

// Vy's drafts (CV8, #2310, #7951). A member asks for one (kernel.conversation.draft_request, with optional retry=true to regenerate a live draft)
// or the relay does when a conversation is new (draft_enqueue, system); a worker job reads the draft's source (draft_source, system query),
// calls the model and records the answer (draft_record, system). A member discards one (draft_discard). The owner's switch for drafting on arrival is auto_draft_set.
export const zConversationDraftRequest = z
  .strictObject({
    conversationId: zId,
    retry: z.boolean().optional(),
    activeMs: z.number().int().min(0).max(CONVERSATION_REPLY_ACTIVE_MS_MAX).optional(),
    elapsedMs: z.number().int().min(0).max(CONVERSATION_REPLY_ELAPSED_MS_MAX).optional(),
  })
  .refine((v) => v.activeMs === undefined || v.elapsedMs === undefined || v.activeMs <= v.elapsedMs, {
    message: 'activeMs must not exceed elapsedMs',
    path: ['activeMs'],
  });
export const zConversationDraftEnqueue = z.strictObject({ conversationId: zId });
export const zConversationDraftSource = z.strictObject({ draftId: zId });
export const zConversationDraftDiscard = z
  .strictObject({
    draftId: zId,
    activeMs: z.number().int().min(0).max(CONVERSATION_REPLY_ACTIVE_MS_MAX).optional(),
    elapsedMs: z.number().int().min(0).max(CONVERSATION_REPLY_ELAPSED_MS_MAX).optional(),
  })
  .refine((v) => v.activeMs === undefined || v.elapsedMs === undefined || v.activeMs <= v.elapsedMs, {
    message: 'activeMs must not exceed elapsedMs',
    path: ['activeMs'],
  });

// Lightweight aggregate report of human-approved AI reply-draft value (#7951): coverage, coarse edit bands, discard/retry rates,
// active vs elapsed handling time compared against comparable manual replies by channel and intent, and org AI draft cost context.
export const zConversationDraftOutcomesInput = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  provider: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
});
export type ConversationDraftOutcomesInput = z.input<typeof zConversationDraftOutcomesInput>;

export const zDraftOutcomeTimingStats = z.strictObject({
  count: z.number().int().min(0),
  medianActiveMs: z.number().int().min(0).nullable(),
  avgActiveMs: z.number().int().min(0).nullable(),
  medianElapsedMs: z.number().int().min(0).nullable(),
  avgElapsedMs: z.number().int().min(0).nullable(),
});
export type DraftOutcomeTimingStats = z.infer<typeof zDraftOutcomeTimingStats>;

export const zDraftOutcomeComparison = z.strictObject({
  aiAssisted: zDraftOutcomeTimingStats,
  manual: zDraftOutcomeTimingStats,
  // Positive means AI-assisted replies had lower median active handling time than manual replies.
  // Null unless both groups meet minSampleSize.
  netActiveDeltaMs: z.number().int().nullable(),
  netActiveSavedPct: z.number().nullable(),
  comparable: z.boolean(),
});
export type DraftOutcomeComparison = z.infer<typeof zDraftOutcomeComparison>;

const round1 = (value: number): number => Math.round(value * 10) / 10;

export function ratePct(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return round1((numerator / denominator) * 100);
}

export function computeDraftOutcomeComparison(
  aiAssisted: DraftOutcomeTimingStats,
  manual: DraftOutcomeTimingStats,
  minSampleSize: number = CONVERSATION_DRAFT_OUTCOMES_MIN_SAMPLE,
): DraftOutcomeComparison {
  const comparable =
    aiAssisted.count >= minSampleSize &&
    manual.count >= minSampleSize &&
    aiAssisted.medianActiveMs !== null &&
    manual.medianActiveMs !== null;
  if (!comparable || aiAssisted.medianActiveMs === null || manual.medianActiveMs === null) {
    return {
      aiAssisted,
      manual,
      netActiveDeltaMs: null,
      netActiveSavedPct: null,
      comparable: false,
    };
  }
  const netActiveDeltaMs = manual.medianActiveMs - aiAssisted.medianActiveMs;
  const netActiveSavedPct = manual.medianActiveMs > 0 ? round1((netActiveDeltaMs / manual.medianActiveMs) * 100) : null;
  return {
    aiAssisted,
    manual,
    netActiveDeltaMs,
    netActiveSavedPct,
    comparable: true,
  };
}

export const zDraftOutcomeGroupRow = z.strictObject({
  key: z.string(),
  totalReplies: z.number().int().min(0),
  aiAssistedReplies: z.number().int().min(0),
  savedReplyReplies: z.number().int().min(0),
  manualReplies: z.number().int().min(0),
  coveragePct: z.number().nullable(),
  writtenDrafts: z.number().int().min(0),
  usedDrafts: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  minorEdit: z.number().int().min(0),
  majorEdit: z.number().int().min(0),
  discarded: z.number().int().min(0),
  retried: z.number().int().min(0),
  stale: z.number().int().min(0),
  useRatePct: z.number().nullable(),
  retryRatePct: z.number().nullable(),
  comparison: zDraftOutcomeComparison,
});
export type DraftOutcomeGroupRow = z.infer<typeof zDraftOutcomeGroupRow>;

export const zConversationDraftOutcomes = z.strictObject({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]),
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  providerFilter: z.string().nullable(),
  availableProviders: z.array(z.string()),
  totals: z.strictObject({
    totalReplies: z.number().int().min(0),
    aiAssistedReplies: z.number().int().min(0),
    savedReplyReplies: z.number().int().min(0),
    manualReplies: z.number().int().min(0),
    unattributedReplies: z.number().int().min(0),
    coveragePct: z.number().nullable(),
  }),
  drafts: z.strictObject({
    written: z.number().int().min(0),
    decided: z.number().int().min(0),
    used: z.number().int().min(0),
    unchanged: z.number().int().min(0),
    minorEdit: z.number().int().min(0),
    majorEdit: z.number().int().min(0),
    discardedDismissed: z.number().int().min(0),
    discardedManualReply: z.number().int().min(0),
    retried: z.number().int().min(0),
    stale: z.number().int().min(0),
    systemNone: z.number().int().min(0),
    useRatePct: z.number().nullable(),
    retryRatePct: z.number().nullable(),
  }),
  timing: zDraftOutcomeComparison,
  byChannel: z.array(zDraftOutcomeGroupRow),
  byIntent: z.array(zDraftOutcomeGroupRow),
  aiCost: z.strictObject({
    costVisible: z.boolean(),
    calls: z.number().int().min(0).nullable(),
    inputTokens: z.number().int().min(0).nullable(),
    outputTokens: z.number().int().min(0).nullable(),
    totalCost: z.string().nullable(),
    costPerUsedDraft: z.string().nullable(),
  }),
  meta: z.strictObject({
    minSampleSize: z.number().int().min(1),
    activeCapMs: z.number().int().min(1),
    humanApprovedOnly: z.literal(true),
    lowSample: z.boolean(),
  }),
});
export type ConversationDraftOutcomes = z.infer<typeof zConversationDraftOutcomes>;
// The longest draft a model's answer is kept as, whatever the channel lets a person send (an email reply may be longer): the draft record and the database hold this.
export const CONVERSATION_DRAFT_MAX = 2000;
export const zConversationDraftRecord = z.discriminatedUnion('outcome', [
  // The draft's text (1 to the thread's channel limit), and the model call's tokens for the org's AI cost limit.
  z.strictObject({ outcome: z.literal('written'), draftId: zId, body: z.string().trim().min(1).max(CONVERSATION_DRAFT_MAX).refine(noNul, 'NUL character') }),
  // No draft: the model gave none, was refused or failed; `code` is a short code, never a platform's or a model's words.
  z.strictObject({ outcome: z.literal('none'), draftId: zId, code: z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/) }),
]);
// Google Business Profile (Google Maps) reviews (#6827, plan docs/plan/conversations-channels.md section 4.7).
// Reuses the `business.manage` OAuth grant and sealed tokens; polling is bounded and adaptive per location.
export const GOOGLE_BUSINESS_REVIEW_SCOPE = 'https://www.googleapis.com/auth/business.manage';
export const GOOGLE_BUSINESS_POLL_DELAYS_MINUTES = [15, 30, 60, 120] as const;
export const GOOGLE_BUSINESS_POLL_RETRY_MINUTES = 30;
export const GOOGLE_BUSINESS_POLL_OVERLAP_MS = 30 * 60_000;
export const googleBusinessPollDelayMinutes = (idlePolls: number): number => {
  const i = Math.max(0, Math.min(Math.trunc(idlePolls), GOOGLE_BUSINESS_POLL_DELAYS_MINUTES.length - 1));
  return GOOGLE_BUSINESS_POLL_DELAYS_MINUTES[i] as number;
};

// YouTube comments (#3134, plan docs/plan/conversations-channels.md section 4.5). YouTube meters its Data API in quota units per Google Cloud
// project, not per business, and has no push for comments, so a connection that opted in is polled within a daily unit budget of its own.
// Costs [O]: a list request is 1 unit, a reply (`comments.insert`) is 50; the day resets at midnight Pacific time. The costs and the budget are
// static data: the live check (docs/runbooks/youtube-conversations-live-check.md) measures what one poll and one reply really cost.
// The scope reading and answering comments needs (asked for at connect since #791).
export const YOUTUBE_COMMENT_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
export const YOUTUBE_LIST_UNITS = 1;
export const YOUTUBE_REPLY_UNITS = 50;
// Hiding or showing a comment (`comments.setModerationStatus`, #3808): 50 units on the official page. Counted beside the reply's, never held back by the polling budget.
export const YOUTUBE_MODERATE_UNITS = 50;
// What polling may spend for one connection in one Pacific day. A poll of the newest comments is a few list requests, so 150 is about one poll
// every 15 minutes (96 a day) with room to catch up; a deployment's 10,000 units a day then hold the polling of about 60 channels with replies to spare.
// Replies are a person's act and are never held back by this per-connection polling budget; their units are counted beside it and governed by the per-org cap below.
export const YOUTUBE_POLL_BUDGET_UNITS = 150;
// Default per-org daily Google/YouTube Data API quota cap across all of an org's YouTube channels (polls, replies, and hides combined, #3149).
// 1,000 units/day covers a typical OPC/SME out of the box (e.g. 1-2 channels polling all day plus 14-17 replies or hides) while keeping any single org
// to at most 10% of a shared Google project's 10,000 daily units on Ludy Cloud. Operators can tune it via CHANNEL_YOUTUBE_ORG_DAILY_BUDGET.
export const YOUTUBE_ORG_DAILY_BUDGET_UNITS = 1_000;
export const YOUTUBE_ORG_DAILY_BUDGET_MAX = 10_000_000;
// The wait to the next poll, by how many polls in a row found nothing new: 15 minutes, then 30, 60 and 120, back to 15 at the first new comment.
export const YOUTUBE_POLL_DELAYS_MINUTES = [15, 30, 60, 120] as const;
// A read that failed for a reason worth trying again (a network error, a burst limit) waits this long.
export const YOUTUBE_POLL_RETRY_MINUTES = 30;
export const youtubePollDelayMinutes = (idlePolls: number): number => {
  const i = Math.max(0, Math.min(Math.trunc(idlePolls), YOUTUBE_POLL_DELAYS_MINUTES.length - 1));
  return YOUTUBE_POLL_DELAYS_MINUTES[i] as number;
};
const PACIFIC = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
// How far Pacific time is from UTC at an instant, in milliseconds (-7 or -8 hours).
function pacificOffsetMs(at: number): number {
  const parts = PACIFIC.formatToParts(new Date(at));
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second')) - (at - (at % 1000));
}
// When the day's quota resets: the next midnight Pacific time, plus a minute so a poll never lands before the platform's own reset.
export function youtubeQuotaResetAt(now: Date): Date {
  const day = 86_400_000;
  const at = now.getTime();
  const midnightWall = Math.floor((at + pacificOffsetMs(at)) / day) * day + day;
  // The offset at that midnight, which differs from now's across a daylight saving change.
  return new Date(midnightWall - pacificOffsetMs(midnightWall - pacificOffsetMs(at)) + 60_000);
}
// The counters of a connection at an instant: a period that ended counts as zero (the next record starts a new one).
export interface YoutubeQuotaState {
  resetAt: Date | null;
  pollUnits: number;
  replyUnits: number;
  blockedUntil: Date | null;
}
export function youtubeQuotaNow(state: YoutubeQuotaState, now: Date): { pollUnits: number; replyUnits: number; resetAt: Date; blockedUntil: Date | null } {
  const live = state.resetAt !== null && state.resetAt.getTime() > now.getTime();
  return {
    pollUnits: live ? state.pollUnits : 0,
    replyUnits: live ? state.replyUnits : 0,
    resetAt: live && state.resetAt ? state.resetAt : youtubeQuotaResetAt(now),
    blockedUntil: state.blockedUntil && state.blockedUntil.getTime() > now.getTime() ? state.blockedUntil : null,
  };
}
// Whether a poll that costs at most `cost` units may start now, and when to look again when it may not.
export function youtubePollAllowed(state: YoutubeQuotaState, now: Date, cost: number): { allowed: true } | { allowed: false; until: Date; reason: 'budget' | 'blocked' } {
  const q = youtubeQuotaNow(state, now);
  if (q.blockedUntil) return { allowed: false, until: q.blockedUntil, reason: 'blocked' };
  if (q.pollUnits + cost > YOUTUBE_POLL_BUDGET_UNITS) return { allowed: false, until: q.resetAt, reason: 'budget' };
  return { allowed: true };
}
// Aggregated YouTube quota state across all YouTube connections of one org (active and revoked) in the current Pacific day (#3149).
export interface YoutubeOrgQuotaState {
  totalUnits: number;
  resetAt: Date;
  blockedUntil: Date | null;
}
export function youtubeOrgQuotaNow(states: readonly YoutubeQuotaState[], now: Date): YoutubeOrgQuotaState {
  let totalUnits = 0;
  let resetAt: Date | null = null;
  let blockedUntil: Date | null = null;
  for (const state of states) {
    const q = youtubeQuotaNow(state, now);
    totalUnits += q.pollUnits + q.replyUnits;
    if (state.resetAt !== null && state.resetAt.getTime() > now.getTime()) {
      if (resetAt === null || q.resetAt.getTime() < resetAt.getTime()) resetAt = q.resetAt;
    }
    if (q.blockedUntil && (blockedUntil === null || q.blockedUntil.getTime() > blockedUntil.getTime())) {
      blockedUntil = q.blockedUntil;
    }
  }
  return { totalUnits, resetAt: resetAt ?? youtubeQuotaResetAt(now), blockedUntil };
}
// Whether the org's fair-share daily budget (covering polls, replies, hides, and in-flight sends) can fit `cost` more units at `now`.
export function youtubeOrgBudgetAllowed(
  org: YoutubeOrgQuotaState,
  now: Date,
  cost: number,
  orgBudget: number = YOUTUBE_ORG_DAILY_BUDGET_UNITS,
  inFlightUnits: number = 0,
): { allowed: true } | { allowed: false; until: Date; reason: 'blocked' | 'org_budget' } {
  if (org.blockedUntil && org.blockedUntil.getTime() > now.getTime()) {
    return { allowed: false, until: org.blockedUntil, reason: 'blocked' };
  }
  if (org.totalUnits + inFlightUnits + cost > orgBudget) {
    return { allowed: false, until: org.resetAt, reason: 'org_budget' };
  }
  return { allowed: true };
}
// The most units one poll may spend: the pages read plus the reply refreshes, so a poll that would not fit the day's budget does not start.
export const YOUTUBE_POLL_MAX_UNITS = 8;
// What the Channels screen shows for a YouTube connection (units counted by Ludy for this connection; the project's own total is Google's).
export const zYoutubeCommentsStatus = z.strictObject({
  connectionId: zId,
  displayName: z.string(),
  // The person's opt-in: nothing is read or stored until it is on.
  enabled: z.boolean(),
  // Whether the grant holds the comment scope (youtube.force-ssl); when not, a reconnect asks for it.
  scopeGranted: z.boolean(),
  pollUnitsUsed: z.number().int().min(0),
  pollBudget: z.number().int().min(0),
  replyUnitsUsed: z.number().int().min(0),
  // The org's total YouTube units spent today across all its YouTube channels (polls, replies, and hides) and its daily fair-share cap (#3149).
  orgUnitsUsed: z.number().int().min(0),
  orgBudget: z.number().int().min(1),
  // When the day's counters reset (ISO), when polling is held until (the project's quota was spent, or the day's budget), when it next runs, and when it last did.
  resetAt: z.string(),
  blockedUntil: z.string().nullable(),
  nextPollAt: z.string().nullable(),
  lastPolledAt: z.string().nullable(),
});
export const zYoutubeCommentsStatusList = z.array(zYoutubeCommentsStatus);
export const zYoutubeCommentsSet = z.strictObject({ connectionId: zId, enabled: z.boolean() });
export type YoutubeCommentsStatus = z.infer<typeof zYoutubeCommentsStatus>;

export const zConversationAutoDraft = z.strictObject({ autoDraft: z.boolean() });
export const zConversationAutoDraftSet = z.strictObject({ autoDraft: z.boolean() });
export type ConversationAutoDraft = z.infer<typeof zConversationAutoDraft>;

export const zConversationAutoAttachmentAi = z.strictObject({ autoAttachmentAi: z.boolean() });
export const zConversationAutoAttachmentAiSet = z.strictObject({ autoAttachmentAi: z.boolean() });
export type ConversationAutoAttachmentAi = z.infer<typeof zConversationAutoAttachmentAi>;

// One fixed away message outside working hours (#6830, owner decision 2026-12-06):
// Messenger (facebook_page) and Zalo OA (zalo_oa) only; WhatsApp is explicitly excluded.
// Text is approved once by an owner/admin; any edit resets approval until explicitly re-approved.
export const AWAY_REPLY_ALLOWED_CHANNELS = ['facebook_page', 'zalo_oa'] as const;
export type AwayReplyChannel = (typeof AWAY_REPLY_ALLOWED_CHANNELS)[number];
export const AWAY_REPLY_TEXT_MAX = 1000;
export const AWAY_REPLY_DEFAULT_TIMEZONE = 'Asia/Ho_Chi_Minh';
export const AWAY_REPLY_DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5] as const;
export const AWAY_REPLY_DEFAULT_START_MINUTE = 510; // 08:30
export const AWAY_REPLY_DEFAULT_END_MINUTE = 1050; // 17:30

export const zAwayReplyChannel = z.enum(AWAY_REPLY_ALLOWED_CHANNELS);
const zAwayReplyTimezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL character')
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid IANA timezone');

const zAwayReplyWorkDays = z
  .array(z.number().int().min(1).max(7))
  .max(7)
  .transform((days) => [...new Set(days)].sort((a, b) => a - b));

const zAwayReplyChannels = z
  .array(zAwayReplyChannel)
  .max(AWAY_REPLY_ALLOWED_CHANNELS.length)
  .transform((channels) => [...new Set(channels)]);

export const zConversationAwayReply = z.strictObject({
  enabled: z.boolean(),
  text: z.string().nullable(),
  approved: z.boolean(),
  approvedAt: z.string().nullable(),
  approvedBy: zId.nullable(),
  timezone: z.string(),
  workDays: z.array(z.number().int().min(1).max(7)),
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(1).max(1440),
  channels: z.array(zAwayReplyChannel),
});
export type ConversationAwayReply = z.infer<typeof zConversationAwayReply>;

export const zConversationAwayReplySet = z
  .strictObject({
    enabled: z.boolean(),
    text: z.string().trim().min(1).max(AWAY_REPLY_TEXT_MAX).refine(noNul, 'NUL character').nullable(),
    timezone: zAwayReplyTimezone.default(AWAY_REPLY_DEFAULT_TIMEZONE),
    workDays: zAwayReplyWorkDays.default([...AWAY_REPLY_DEFAULT_WORK_DAYS]),
    startMinute: z.number().int().min(0).max(1439).default(AWAY_REPLY_DEFAULT_START_MINUTE),
    endMinute: z.number().int().min(1).max(1440).default(AWAY_REPLY_DEFAULT_END_MINUTE),
    channels: zAwayReplyChannels.default([...AWAY_REPLY_ALLOWED_CHANNELS]),
  })
  .refine((value) => value.endMinute > value.startMinute, {
    message: 'endMinute must be greater than startMinute',
    path: ['endMinute'],
  });
export type ConversationAwayReplySet = z.input<typeof zConversationAwayReplySet>;

export const zConversationAwayReplyApprove = z.strictObject({
  text: z.string().trim().min(1).max(AWAY_REPLY_TEXT_MAX).refine(noNul, 'NUL character'),
});
export type ConversationAwayReplyApprove = z.infer<typeof zConversationAwayReplyApprove>;

// Saved replies: the org's own text for common answers. `keywords` are the words the reply answers, matched against the customer's text.
export const zSavedReplyInput = z.strictObject({
  title: z.string().trim().min(1).max(SAVED_REPLY_TITLE_MAX).refine(noNul, 'NUL character'),
  body: z.string().trim().min(1).max(SAVED_REPLY_BODY_MAX).refine(noNul, 'NUL character'),
  keywords: z.array(z.string().trim().min(1).max(SAVED_REPLY_KEYWORD_MAX).refine(noNul, 'NUL character')).max(SAVED_REPLY_KEYWORDS_MAX).default([]),
});
export const zSavedReplyUpdate = zSavedReplyInput.extend({ id: zId });
export const zSavedReplyId = z.strictObject({ id: zId });
export const zSavedReplyList = z.strictObject({});
export const zSavedReplyListed = z.strictObject({ replies: z.array(zSavedReplyView) });
export type SavedReplyListed = z.infer<typeof zSavedReplyListed>;
// Erasing a customer: every thread of the same person (their identity on the platform) goes, with its messages, notes and read marks.
// The thread the button is on names the person; a thread with no identity goes alone. `confirm` is the screen's confirmation.
// `messageId`: a customer message of that thread whose author is the person to erase (a customer who only replied in someone else's
// comment thread has no thread of their own to start from); without it, the thread's own customer.
export const zConversationEraseContact = z.strictObject({ conversationId: zId, messageId: zId.optional(), confirm: z.literal(true) });
// The route takes an idempotency key too (it travels in the call's options, never in the command's input): a retry after a lost answer
// returns the first result instead of a false not-found.
export const zConversationErased = z.strictObject({ threads: z.number().int(), messages: z.number().int() });
export type ConversationErased = z.infer<typeof zConversationErased>;
// The worker's retention purge of one org, in batches of threads, and the erasure of one connection's conversations that Meta's
// data deletion callback asks for.
export const zConversationPurgeExpired = z.strictObject({ limit: z.number().int().min(1).max(1000).default(200) });
export const zConversationPurged = z.strictObject({ threads: z.number().int(), messages: z.number().int(), identities: z.number().int(), more: z.boolean() });
export type ConversationPurged = z.infer<typeof zConversationPurged>;
export const zConversationEraseConnection = z.strictObject({ connectionId: zId });
// A person's choice to delete a disconnected channel's conversations too (#3299): owners and admins, behind a confirmation that names the
// counts and a fresh second factor. The channel must be disconnected first. The answer is the counts the erasure removed.
export const zConversationEraseChannel = z.strictObject({ connectionId: zId, confirm: z.literal(true) });
export const zConversationChannelErased = z.strictObject({ threads: z.number().int(), messages: z.number().int(), identities: z.number().int() });
export type ConversationChannelErased = z.infer<typeof zConversationChannelErased>;
// What the dialog's confirmation names: the threads and messages of one connection that the erasure would remove (counts only).
export const zConversationChannelCounts = z.strictObject({ threads: z.number().int(), messages: z.number().int() });
export type ConversationChannelCounts = z.infer<typeof zConversationChannelCounts>;

// The "you are replying" marker (CV3, #2306): a member typing a reply marks the thread for 60 seconds; a mark is written at most once in 20 seconds
// per thread and member, and the screens read it with their poll. A sweep drops the expired ones.
export const CONVERSATION_COMPOSING_SECONDS = 60;
export const CONVERSATION_COMPOSING_EVERY_SECONDS = 20;
export const zConversationComposing = z.strictObject({ conversationId: zId });
export const zConversationComposed = z.strictObject({ marked: z.boolean() });

// A member's availability for the inbox: it decides whom a new conversation is told to. No row means available.
export const MEMBER_AVAILABILITY = ['available', 'away'] as const;
export const zMemberAvailabilityStatus = z.enum(MEMBER_AVAILABILITY);
export const zAvailabilitySet = z.strictObject({ status: zMemberAvailabilityStatus, until: z.iso.datetime({ offset: true }).nullable().optional() });
export const zAvailabilityEntry = z.strictObject({ userId: zId, status: zMemberAvailabilityStatus, until: z.iso.datetime({ offset: true }).nullable() });
export const zAvailability = z.strictObject({ me: zAvailabilityEntry, members: z.array(zAvailabilityEntry) });
export type Availability = z.infer<typeof zAvailability>;

// Finding customer conversations for personal-data erasure from Settings > Personal data (#3669): bounded counts and minimal
// preview per matching identity, with the exact target conversation (and optional message for commenter-only identities)
// to pass to kernel.conversation.erase_contact.
export const CONVERSATION_PERSONAL_DATA_MATCH_MAX = 50;
export const CONVERSATION_PERSONAL_DATA_LINKED_NAMES_MAX = 3;
export const CONVERSATION_PERSONAL_DATA_MATCH_SOURCES = ['direct', 'linked_contact'] as const;
export type ConversationPersonalDataMatchSource = (typeof CONVERSATION_PERSONAL_DATA_MATCH_SOURCES)[number];

export const zConversationPersonalDataEraseTarget = z.strictObject({
  conversationId: zId,
  messageId: zId.optional(),
});
export type ConversationPersonalDataEraseTarget = z.infer<typeof zConversationPersonalDataEraseTarget>;

export const zConversationPersonalDataItem = z.strictObject({
  identityId: zId,
  provider: z.string(),
  channelName: z.string(),
  displayName: z.string().nullable(),
  idTail: z.string(),
  address: z.string().nullable(),
  matchSource: z.enum(CONVERSATION_PERSONAL_DATA_MATCH_SOURCES),
  linkedContactNames: z.array(z.string()).max(CONVERSATION_PERSONAL_DATA_LINKED_NAMES_MAX),
  threads: z.number().int().min(0),
  messages: z.number().int().min(0),
  notes: z.number().int().min(0),
  inComments: z.boolean(),
  eraseTarget: zConversationPersonalDataEraseTarget,
});
export type ConversationPersonalDataItem = z.infer<typeof zConversationPersonalDataItem>;

export const zConversationPersonalDataResult = z.strictObject({
  kind: z.enum(['email', 'digits']),
  items: z.array(zConversationPersonalDataItem),
  totalMessages: z.number().int().min(0),
  truncated: z.boolean(),
});
export type ConversationPersonalDataResult = z.infer<typeof zConversationPersonalDataResult>;

// Zero-PII outbox event emitted when a verified inbound email reply matches an outbound campaign mail (#9834).
export const CONVERSATION_CAMPAIGN_REPLY_EVENT = 'kernel.conversation.campaign_reply_recorded';
export const zConversationCampaignReplyRecordedEvent = z.strictObject({
  conversationId: zId,
  messageId: zId,
  campaignId: zId,
  campaignMailMessageId: zId,
});
export type ConversationCampaignReplyRecordedEvent = z.infer<typeof zConversationCampaignReplyRecordedEvent>;

// Smart routing & team auto-assignment rules, optional overdue-reply threshold, and Uy workload bottleneck digest (#12124, Wave D4).
// Auto-assignment is OFF by default so 1-person OPCs need zero setup; routing is 100% deterministic (0 model calls per message).
export const CONVERSATION_ROUTING_PROVIDERS = [
  'sandbox',
  'facebook_page',
  'instagram',
  'threads',
  'zalo_oa',
  'whatsapp',
  'telegram',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'landing_page',
  'web_chat',
  'web_inquiry',
] as const;
export type ConversationRoutingProvider = (typeof CONVERSATION_ROUTING_PROVIDERS)[number];
export const CONVERSATION_ROUTING_ASSIGN_MODES = ['member', 'round_robin'] as const;
export type ConversationRoutingAssignMode = (typeof CONVERSATION_ROUTING_ASSIGN_MODES)[number];
export const CONVERSATION_ROUTING_FALLBACK_MODES = ['unassigned', 'round_robin'] as const;
export type ConversationRoutingFallbackMode = (typeof CONVERSATION_ROUTING_FALLBACK_MODES)[number];
export const CONVERSATION_ROUTING_RULES_MAX = 50;
export const CONVERSATION_ROUTING_NAME_MAX = 120;
export const CONVERSATION_ROUTING_KEYWORDS_MAX = 20;
export const CONVERSATION_ROUTING_KEYWORD_MAX = 60;
export const CONVERSATION_ROUTING_POOL_MAX = 50;
export const OVERDUE_REPLY_MINUTES_MIN = 5;
export const OVERDUE_REPLY_MINUTES_MAX = 10_080;
export const OVERDUE_REPLY_DEFAULT_MINUTES = 30;
export const WORKLOAD_DIGEST_DAYS_DEFAULT = 7;
export const WORKLOAD_DIGEST_DAYS_MIN = 1;
export const WORKLOAD_DIGEST_DAYS_MAX = 30;
export const ROUTING_PROPOSAL_ACTIONS = ['create_rule', 'enable_round_robin_fallback'] as const;
export type RoutingProposalAction = (typeof ROUTING_PROPOSAL_ACTIONS)[number];

export const zConversationRoutingProvider = z.enum(CONVERSATION_ROUTING_PROVIDERS);
export const zConversationRoutingAssignMode = z.enum(CONVERSATION_ROUTING_ASSIGN_MODES);
export const zConversationRoutingFallbackMode = z.enum(CONVERSATION_ROUTING_FALLBACK_MODES);

export const zConversationRoutingSettings = z.strictObject({
  routingEnabled: z.boolean(),
  fallbackMode: zConversationRoutingFallbackMode,
  overdueReplyMinutes: z.number().int().min(OVERDUE_REPLY_MINUTES_MIN).max(OVERDUE_REPLY_MINUTES_MAX).nullable(),
});
export type ConversationRoutingSettings = z.infer<typeof zConversationRoutingSettings>;

const zRoutingKeyword = z.string().trim().min(1).max(CONVERSATION_ROUTING_KEYWORD_MAX).refine(noNul, 'NUL character');
const zRoutingKeywords = z
  .array(zRoutingKeyword)
  .max(CONVERSATION_ROUTING_KEYWORDS_MAX)
  .transform((items) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of items) {
      const key = item.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
    return out;
  });

const zRoutingPool = z
  .array(zId)
  .max(CONVERSATION_ROUTING_POOL_MAX)
  .transform((items) => [...new Set(items)]);

export const zConversationRoutingRuleView = z.strictObject({
  id: zId,
  name: z.string(),
  priority: z.number().int(),
  enabled: z.boolean(),
  channelProvider: zConversationRoutingProvider.nullable(),
  channelConnectionId: zId.nullable(),
  conversationKind: zConversationKind.nullable(),
  keywordTags: z.array(z.string()),
  assignMode: zConversationRoutingAssignMode,
  assigneeUserId: zId.nullable(),
  poolUserIds: z.array(zId),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ConversationRoutingRuleView = z.infer<typeof zConversationRoutingRuleView>;

export const zConversationRoutingRuleList = z.strictObject({
  rules: z.array(zConversationRoutingRuleView),
});
export type ConversationRoutingRuleList = z.infer<typeof zConversationRoutingRuleList>;

const routingRuleModeRefinement = (
  value: { assignMode: ConversationRoutingAssignMode; assigneeUserId: string | null },
  ctx: z.RefinementCtx,
) => {
  if (value.assignMode === 'member' && value.assigneeUserId === null) {
    ctx.addIssue({ code: 'custom', path: ['assigneeUserId'], message: 'assigneeUserId is required when assignMode is member' });
  }
  if (value.assignMode === 'round_robin' && value.assigneeUserId !== null) {
    ctx.addIssue({ code: 'custom', path: ['assigneeUserId'], message: 'assigneeUserId must be null when assignMode is round_robin' });
  }
};

export const zConversationRoutingRuleCreate = z
  .strictObject({
    name: z.string().trim().min(1).max(CONVERSATION_ROUTING_NAME_MAX).refine(noNul, 'NUL character'),
    priority: z.number().int().min(0).max(10_000).optional(),
    enabled: z.boolean().default(true),
    channelProvider: zConversationRoutingProvider.nullable().default(null),
    channelConnectionId: zId.nullable().default(null),
    conversationKind: zConversationKind.nullable().default(null),
    keywordTags: zRoutingKeywords.default([]),
    assignMode: zConversationRoutingAssignMode,
    assigneeUserId: zId.nullable().default(null),
    poolUserIds: zRoutingPool.default([]),
  })
  .superRefine(routingRuleModeRefinement);
export type ConversationRoutingRuleCreateInput = z.input<typeof zConversationRoutingRuleCreate>;

export const zConversationRoutingRuleUpdate = z
  .strictObject({
    id: zId,
    name: z.string().trim().min(1).max(CONVERSATION_ROUTING_NAME_MAX).refine(noNul, 'NUL character'),
    priority: z.number().int().min(0).max(10_000).optional(),
    enabled: z.boolean(),
    channelProvider: zConversationRoutingProvider.nullable(),
    channelConnectionId: zId.nullable(),
    conversationKind: zConversationKind.nullable(),
    keywordTags: zRoutingKeywords,
    assignMode: zConversationRoutingAssignMode,
    assigneeUserId: zId.nullable(),
    poolUserIds: zRoutingPool,
  })
  .superRefine(routingRuleModeRefinement);
export type ConversationRoutingRuleUpdateInput = z.input<typeof zConversationRoutingRuleUpdate>;

export const zConversationRoutingRuleDelete = z.strictObject({ id: zId });
export type ConversationRoutingRuleDeleteInput = z.infer<typeof zConversationRoutingRuleDelete>;

export const zConversationRoutingRuleReorder = z.strictObject({
  ruleIds: z
    .array(zId)
    .min(1)
    .max(CONVERSATION_ROUTING_RULES_MAX)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate ruleIds'),
});
export type ConversationRoutingRuleReorderInput = z.infer<typeof zConversationRoutingRuleReorder>;

export const zConversationAutoAssign = z.strictObject({
  conversationId: zId,
  force: z.boolean().optional(),
});
export type ConversationAutoAssignInput = z.infer<typeof zConversationAutoAssign>;

export const zConversationAutoAssigned = z.strictObject({
  conversationId: zId,
  assigned: z.boolean(),
  assigneeUserId: zId.nullable(),
  matchedRuleId: zId.nullable(),
  strategy: z.enum(['rule_member', 'rule_round_robin', 'fallback_round_robin', 'none']),
  skippedReason: z.enum(['disabled', 'already_assigned', 'manual_override', 'no_eligible_member', 'no_match']).nullable(),
});
export type ConversationAutoAssigned = z.infer<typeof zConversationAutoAssigned>;

export const zConversationWorkloadDigestInput = z.strictObject({
  days: z.number().int().min(WORKLOAD_DIGEST_DAYS_MIN).max(WORKLOAD_DIGEST_DAYS_MAX).default(WORKLOAD_DIGEST_DAYS_DEFAULT),
});
export type ConversationWorkloadDigestInput = z.input<typeof zConversationWorkloadDigestInput>;

export const zWorkloadMemberStat = z.strictObject({
  userId: zId,
  displayName: z.string(),
  available: z.boolean(),
  openCount: z.number().int().min(0),
  newCount: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  repliedCount: z.number().int().min(0),
  medianFirstReplyMinutes: z.number().int().min(0).nullable(),
  sharePercent: z.number().int().min(0).max(100),
});
export type WorkloadMemberStat = z.infer<typeof zWorkloadMemberStat>;

export const zWorkloadChannelStat = z.strictObject({
  provider: z.string(),
  openCount: z.number().int().min(0),
  unassignedCount: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  medianFirstReplyMinutes: z.number().int().min(0).nullable(),
});
export type WorkloadChannelStat = z.infer<typeof zWorkloadChannelStat>;

export const zConversationWorkloadDigest = z.strictObject({
  windowDays: z.number().int().min(WORKLOAD_DIGEST_DAYS_MIN).max(WORKLOAD_DIGEST_DAYS_MAX),
  generatedAt: z.string(),
  routingEnabled: z.boolean(),
  fallbackMode: zConversationRoutingFallbackMode,
  overdueReplyMinutes: z.number().int().min(OVERDUE_REPLY_MINUTES_MIN).max(OVERDUE_REPLY_MINUTES_MAX).nullable(),
  activeRuleCount: z.number().int().min(0),
  totalOpen: z.number().int().min(0),
  totalNew: z.number().int().min(0),
  totalUnassigned: z.number().int().min(0),
  totalOverdue: z.number().int().min(0),
  medianFirstReplyMinutes: z.number().int().min(0).nullable(),
  members: z.array(zWorkloadMemberStat),
  channels: z.array(zWorkloadChannelStat),
});
export type ConversationWorkloadDigest = z.infer<typeof zConversationWorkloadDigest>;

export const zConversationRoutingProposal = z.strictObject({
  action: z.enum(ROUTING_PROPOSAL_ACTIONS),
  title: z.string().min(1).max(140),
  reason: z.string().min(1).max(400),
  suggestedRule: z
    .strictObject({
      name: z.string().min(1).max(CONVERSATION_ROUTING_NAME_MAX),
      channelProvider: zConversationRoutingProvider.nullable(),
      conversationKind: zConversationKind.nullable(),
      assignMode: zConversationRoutingAssignMode,
      assigneeUserId: zId.nullable(),
      poolUserIds: z.array(zId).max(CONVERSATION_ROUTING_POOL_MAX),
    })
    .nullable(),
});
export type ConversationRoutingProposal = z.infer<typeof zConversationRoutingProposal>;

export const zConversationWorkloadDigestAiResult = z.strictObject({
  status: z.enum(['ok', 'ai_off', 'budget_exceeded', 'unavailable']),
  tainted: z.literal(true),
  summary: z.string().nullable(),
  bottlenecks: z.array(z.string().max(300)).max(5),
  proposals: z.array(zConversationRoutingProposal).max(3),
  reasonCode: z.string().nullable(),
});
export type ConversationWorkloadDigestAiResult = z.infer<typeof zConversationWorkloadDigestAiResult>;

// Owner-approved fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306, Wave E4).
// Auto-replies send ONLY exact, deterministic, owner-approved fixed text (never AI free-text auto-send).
export const CONVERSATION_FAQ_RULES_MAX = 50;
export const CONVERSATION_FAQ_NAME_MAX = 120;
export const CONVERSATION_FAQ_KEYWORDS_MAX = 20;
export const CONVERSATION_FAQ_KEYWORD_MAX = 80;
export const CONVERSATION_FAQ_REPLY_TEXT_MAX = 1000;
export const CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES = 1;
export const CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES = 1440;
export const CONVERSATION_FAQ_COOLDOWN_DEFAULT_MINUTES = 15;
export const CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES = 5;
export const CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES = 1440;
export const CONVERSATION_FAQ_HUMAN_SILENCE_DEFAULT_MINUTES = 60;
export const CONVERSATION_FAQ_SUGGESTIONS_MAX = 20;
export const CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX = 5;
export const CONVERSATION_FAQ_MATCH_MODES = ['contains', 'exact'] as const;
export type ConversationFaqMatchMode = (typeof CONVERSATION_FAQ_MATCH_MODES)[number];
export const CONVERSATION_FAQ_TEMPLATE_KEYS = ['hours', 'address', 'shipping', 'pricing'] as const;
export type ConversationFaqTemplateKey = (typeof CONVERSATION_FAQ_TEMPLATE_KEYS)[number];
export const CONVERSATION_FAQ_ALLOWED_CHANNELS = ['facebook_page', 'zalo_oa'] as const;
export type ConversationFaqChannel = (typeof CONVERSATION_FAQ_ALLOWED_CHANNELS)[number];
export const CONVERSATION_FAQ_SUGGESTION_COWORKERS = ['uy', 'dy'] as const;
export type ConversationFaqSuggestionCoworker = (typeof CONVERSATION_FAQ_SUGGESTION_COWORKERS)[number];
export const CONVERSATION_FAQ_SUGGESTION_SOURCES = ['deterministic', 'ai'] as const;
export type ConversationFaqSuggestionSource = (typeof CONVERSATION_FAQ_SUGGESTION_SOURCES)[number];
export const CONVERSATION_FAQ_SUGGESTION_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export type ConversationFaqSuggestionStatus = (typeof CONVERSATION_FAQ_SUGGESTION_STATUSES)[number];

export interface ConversationFaqStarterTemplate {
  readonly key: ConversationFaqTemplateKey;
  readonly nameVi: string;
  readonly nameEn: string;
  readonly keywords: readonly string[];
  readonly matchMode: ConversationFaqMatchMode;
  readonly replyTextVi: string;
  readonly replyTextEn: string;
}

// Disabled-by-default zero-setup starter templates for solo sellers and SMEs in Vietnam.
export const CONVERSATION_FAQ_STARTER_TEMPLATES: readonly ConversationFaqStarterTemplate[] = [
  {
    key: 'hours',
    nameVi: 'Giờ mở cửa',
    nameEn: 'Opening hours',
    keywords: ['gio mo cua', 'may gio dong cua', 'lam viec thu may', 'opening hours'],
    matchMode: 'contains',
    replyTextVi: 'Chào anh/chị, shop mở cửa từ 08:30 đến 21:00 tất cả các ngày trong tuần. Nhân viên sẽ hỗ trợ thêm cho mình ngay ạ.',
    replyTextEn: 'Hi! We are open daily from 08:30 to 21:00. A team member will follow up with you shortly.',
  },
  {
    key: 'address',
    nameVi: 'Địa chỉ cửa hàng',
    nameEn: 'Store address',
    keywords: ['dia chi', 'o dau', 'chi nhanh', 'store address'],
    matchMode: 'contains',
    replyTextVi: 'Chào anh/chị, cửa hàng ở tại [nhập địa chỉ của bạn]. Anh/chị nhắn nhu cầu để nhân viên hỗ trợ nhanh nhất ạ.',
    replyTextEn: 'Hi! Our store is located at [enter your store address]. Let us know what you need and our team will help shortly.',
  },
  {
    key: 'shipping',
    nameVi: 'Phí giao hàng & thời gian ship',
    nameEn: 'Shipping & delivery',
    keywords: ['phi ship', 'giao hang', 'bao lau nhan duoc', 'shipping fee'],
    matchMode: 'contains',
    replyTextVi: 'Chào anh/chị, shop giao nội thành trong 1-2 ngày và tỉnh thành khác từ 2-4 ngày. Anh/chị gửi khu vực nhận hàng để shop báo phí ship chính xác ạ.',
    replyTextEn: 'Hi! Local delivery takes 1-2 days and nationwide shipping takes 2-4 days. Share your delivery area and our team will confirm the exact shipping fee.',
  },
  {
    key: 'pricing',
    nameVi: 'Bảng giá & tư vấn sản phẩm',
    nameEn: 'Pricing & catalog',
    keywords: ['bao nhieu tien', 'gia sao', 'bang gia', 'price list'],
    matchMode: 'contains',
    replyTextVi: 'Chào anh/chị, anh/chị cho shop xin tên sản phẩm hoặc mẫu mình quan tâm để nhân viên gửi báo giá chi tiết ngay ạ.',
    replyTextEn: 'Hi! Please share the product or model you are interested in and our team will send you the detailed price shortly.',
  },
] as const;

const zFaqKeyword = z.string().trim().min(1).max(CONVERSATION_FAQ_KEYWORD_MAX);
const zFaqKeywords = z
  .array(zFaqKeyword)
  .min(1)
  .max(CONVERSATION_FAQ_KEYWORDS_MAX);
const zFaqChannels = z
  .array(z.enum(CONVERSATION_FAQ_ALLOWED_CHANNELS))
  .min(1)
  .max(CONVERSATION_FAQ_ALLOWED_CHANNELS.length)
  .transform((channels) => [...new Set(channels)]);
const zFaqMatchMode = z.enum(CONVERSATION_FAQ_MATCH_MODES);
const zFaqTemplateKey = z.enum(CONVERSATION_FAQ_TEMPLATE_KEYS);
const zFaqReplyText = z.string().trim().min(1).max(CONVERSATION_FAQ_REPLY_TEXT_MAX);

export const zConversationFaqSettings = z.strictObject({
  enabled: z.boolean(),
  cooldownMinutes: z.number().int().min(CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES).max(CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES),
  humanSilenceMinutes: z.number().int().min(CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES).max(CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES),
  miningLastWeek: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/).nullable(),
});
export type ConversationFaqSettings = z.infer<typeof zConversationFaqSettings>;

export const zConversationFaqSettingsSet = z.strictObject({
  enabled: z.boolean(),
  cooldownMinutes: z.number().int().min(CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES).max(CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES),
  humanSilenceMinutes: z.number().int().min(CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES).max(CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES),
});
export type ConversationFaqSettingsSetInput = z.infer<typeof zConversationFaqSettingsSet>;

export const zConversationFaqRuleView = z.strictObject({
  id: zId,
  name: z.string(),
  priority: z.number().int().min(0).max(1000),
  matchMode: zFaqMatchMode,
  keywords: z.array(z.string()),
  replyText: z.string(),
  channels: z.array(z.enum(CONVERSATION_FAQ_ALLOWED_CHANNELS)),
  enabled: z.boolean(),
  approved: z.boolean(),
  approvedAt: z.iso.datetime({ offset: true }).nullable(),
  approvedBy: zId.nullable(),
  templateKey: zFaqTemplateKey.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ConversationFaqRuleView = z.infer<typeof zConversationFaqRuleView>;

export const zConversationFaqRuleList = z.strictObject({
  rules: z.array(zConversationFaqRuleView),
});
export type ConversationFaqRuleList = z.infer<typeof zConversationFaqRuleList>;

export const zConversationFaqRuleCreate = z.strictObject({
  name: z.string().trim().min(1).max(CONVERSATION_FAQ_NAME_MAX),
  priority: z.number().int().min(0).max(1000).optional(),
  matchMode: zFaqMatchMode.default('contains'),
  keywords: zFaqKeywords,
  replyText: zFaqReplyText,
  channels: zFaqChannels.default(['facebook_page', 'zalo_oa']),
  enabled: z.boolean().default(false),
  approveNow: z.boolean().default(false),
  templateKey: zFaqTemplateKey.nullable().optional(),
});
export type ConversationFaqRuleCreateInput = z.input<typeof zConversationFaqRuleCreate>;

export const zConversationFaqRuleUpdate = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(CONVERSATION_FAQ_NAME_MAX),
  priority: z.number().int().min(0).max(1000),
  matchMode: zFaqMatchMode,
  keywords: zFaqKeywords,
  replyText: zFaqReplyText,
  channels: zFaqChannels,
  enabled: z.boolean(),
  approveNow: z.boolean().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
});
export type ConversationFaqRuleUpdateInput = z.input<typeof zConversationFaqRuleUpdate>;

export const zConversationFaqRuleApprove = z.strictObject({
  id: zId,
  replyText: zFaqReplyText,
  enabled: z.boolean().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
});
export type ConversationFaqRuleApproveInput = z.infer<typeof zConversationFaqRuleApprove>;

export const zConversationFaqRuleDelete = z.strictObject({
  id: zId,
});
export type ConversationFaqRuleDeleteInput = z.infer<typeof zConversationFaqRuleDelete>;

export const zConversationFaqTestMatchInput = z.strictObject({
  messageText: z.string().trim().min(1).max(2000),
  channel: z.enum(CONVERSATION_FAQ_ALLOWED_CHANNELS).optional(),
  includeInactive: z.boolean().optional(),
});
export type ConversationFaqTestMatchInput = z.infer<typeof zConversationFaqTestMatchInput>;

export const zConversationFaqTestMatchResult = z.strictObject({
  matched: z.boolean(),
  ruleId: zId.nullable(),
  ruleName: z.string().nullable(),
  matchedKeyword: z.string().nullable(),
  matchMode: zFaqMatchMode.nullable(),
  replyText: z.string().nullable(),
  wouldSend: z.boolean(),
  skipReason: z.enum(['faq_disabled', 'rule_disabled', 'rule_unapproved', 'channel_not_allowed', 'no_match']).nullable(),
});
export type ConversationFaqTestMatchResult = z.infer<typeof zConversationFaqTestMatchResult>;

export const zConversationFaqSuggestionView = z.strictObject({
  id: zId,
  weekKey: z.string(),
  clusterKey: z.string(),
  coworker: z.enum(CONVERSATION_FAQ_SUGGESTION_COWORKERS),
  title: z.string(),
  keywords: z.array(z.string()),
  matchMode: zFaqMatchMode,
  suggestedReply: z.string(),
  sampleCount: z.number().int().min(1),
  sampleQuestions: z.array(z.string()),
  source: z.enum(CONVERSATION_FAQ_SUGGESTION_SOURCES),
  tainted: z.literal(true),
  status: z.enum(CONVERSATION_FAQ_SUGGESTION_STATUSES),
  approvedRuleId: zId.nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  decidedBy: zId.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ConversationFaqSuggestionView = z.infer<typeof zConversationFaqSuggestionView>;

export const zConversationFaqSuggestionList = z.strictObject({
  suggestions: z.array(zConversationFaqSuggestionView),
});
export type ConversationFaqSuggestionList = z.infer<typeof zConversationFaqSuggestionList>;

export const zConversationFaqMineInput = z.strictObject({
  days: z.number().int().min(7).max(30).default(14),
});
export type ConversationFaqMineInput = z.input<typeof zConversationFaqMineInput>;

export const zConversationFaqMineResult = z.strictObject({
  status: z.enum(['ok', 'no_candidates', 'ai_off_deterministic', 'budget_exceeded_deterministic']),
  weekKey: z.string(),
  scannedMessages: z.number().int().min(0),
  createdCount: z.number().int().min(0),
  source: z.enum(CONVERSATION_FAQ_SUGGESTION_SOURCES),
  suggestions: z.array(zConversationFaqSuggestionView),
});
export type ConversationFaqMineResult = z.infer<typeof zConversationFaqMineResult>;

export const zConversationFaqSuggestionApprove = z.strictObject({
  id: zId,
  name: z.string().trim().min(1).max(CONVERSATION_FAQ_NAME_MAX),
  keywords: zFaqKeywords,
  matchMode: zFaqMatchMode.default('contains'),
  replyText: zFaqReplyText,
  channels: zFaqChannels.default(['facebook_page', 'zalo_oa']),
  enabled: z.boolean().default(true),
});
export type ConversationFaqSuggestionApproveInput = z.input<typeof zConversationFaqSuggestionApprove>;

export const zConversationFaqSuggestionDismiss = z.strictObject({
  id: zId,
});
export type ConversationFaqSuggestionDismissInput = z.infer<typeof zConversationFaqSuggestionDismiss>;

export const zConversationFaqMineSourceMessage = z.strictObject({
  id: zId,
  bodySha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const zConversationFaqMineCluster = z.strictObject({
  clusterKey: z.string().trim().min(1).max(120),
  title: z.string().min(1).max(CONVERSATION_FAQ_NAME_MAX),
  keywords: zFaqKeywords,
  matchMode: zFaqMatchMode,
  suggestedReply: zFaqReplyText,
  sampleCount: z.number().int().min(1),
  sampleQuestions: z.array(z.string().min(1).max(300)).max(CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX),
  sourceConversationIds: z.array(zId).max(25).default([]),
  sourceMessages: z.array(zConversationFaqMineSourceMessage).max(CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX).default([]),
  coworker: z.enum(CONVERSATION_FAQ_SUGGESTION_COWORKERS),
});
export type ConversationFaqMineCluster = z.infer<typeof zConversationFaqMineCluster>;

export const zConversationFaqMineCandidatesOutput = z.strictObject({
  weekKey: z.string(),
  scannedMessages: z.number().int().min(0),
  existingKeywords: z.array(z.string()),
  clusters: z.array(zConversationFaqMineCluster).max(10),
});
export type ConversationFaqMineCandidatesOutput = z.infer<typeof zConversationFaqMineCandidatesOutput>;

export const zConversationFaqSuggestionsStoreInput = z.strictObject({
  weekKey: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/),
  days: z.number().int().min(1).max(90).default(14),
  source: z.enum(CONVERSATION_FAQ_SUGGESTION_SOURCES),
  items: z.array(zConversationFaqMineCluster).max(10),
});
export type ConversationFaqSuggestionsStoreInput = z.infer<typeof zConversationFaqSuggestionsStoreInput>;
