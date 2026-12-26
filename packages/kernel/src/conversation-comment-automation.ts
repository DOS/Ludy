// SPDX-License-Identifier: AGPL-3.0-only
// Facebook/Instagram Comment Anti-Sniping Auto-Hide and Keyword Comment-to-DM Funnel (#12845, Wave I1).
// CRITICAL SAFETY INVARIANTS:
//   - Auto-hide and keyword-to-DM are opt-in (default OFF) and 100% deterministic (zero AI free-text auto-send).
//   - Raw customer phone numbers NEVER appear in logs, audit events, suggestions, MCP reads, or wake payloads.
//   - Opt-out ledger stores only deployment-keyed hashes via ludy_kernel.mail_address_hash (fail-closed on opt-out or erasure).
//   - Dy weekly/on-demand rule mining produces tainted suggestions that require explicit owner/admin approval before activating.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CONVERSATION_COMMENT_ALLOWED_CHANNELS,
  CONVERSATION_COMMENT_COOLDOWN_DEFAULT_HOURS,
  CONVERSATION_COMMENT_KEYWORDS_MAX,
  CONVERSATION_COMMENT_KEYWORD_MAX,
  CONVERSATION_COMMENT_LOGS_MAX,
  CONVERSATION_COMMENT_NAME_MAX,
  CONVERSATION_COMMENT_OPT_OUTS_MAX,
  CONVERSATION_COMMENT_PRIVATE_REPLY_WINDOW_DAYS,
  CONVERSATION_COMMENT_RULES_MAX,
  CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX,
  CONVERSATION_COMMENT_SUGGESTIONS_MAX,
  CONVERSATION_INSTAGRAM_DIRECT_MAX,
  zConversationCommentAutoCandidate,
  zConversationCommentLeadDecide,
  zConversationCommentLogListInput,
  zConversationCommentMcpOverview,
  zConversationCommentMineInput,
  zConversationCommentOptOutRecord,
  zConversationCommentOptOutRemove,
  zConversationCommentRuleApprove,
  zConversationCommentRuleCreate,
  zConversationCommentRuleDelete,
  zConversationCommentRuleUpdate,
  zConversationCommentSettingsSet,
  zConversationCommentSuggestionApprove,
  zConversationCommentSuggestionDismiss,
  zConversationCommentSuggestionsStoreInput,
  zConversationCommentTestMatchInput,
  type ConversationCommentActionKind,
  type ConversationCommentChannel,
  type ConversationCommentLeadStatus,
  type ConversationCommentLinkKind,
  type ConversationCommentLinkTarget,
  type ConversationCommentLinkTargets,
  type ConversationCommentLogList,
  type ConversationCommentLogStatus,
  type ConversationCommentLogView,
  type ConversationCommentMatchMode,
  type ConversationCommentMcpOverview,
  type ConversationCommentMineCandidatesOutput,
  type ConversationCommentMineCluster,
  type ConversationCommentOptOutList,
  type ConversationCommentOptOutReason,
  type ConversationCommentOptOutView,
  type ConversationCommentRuleList,
  type ConversationCommentRuleView,
  type ConversationCommentSettings,
  type ConversationCommentSuggestionList,
  type ConversationCommentSuggestionStatus,
  type ConversationCommentSuggestionView,
  type ConversationCommentTestMatchResult,
} from '@ludy/kernel-contract';
import {
  defineCommand,
  defineQuery,
  DomainError,
  sha256Hex,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  hasUnfilledFaqPlaceholder,
  normalizeFaqText,
  scrubFaqMiningText,
  vietnamIsoWeekKey,
} from './conversation-faq.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const ALLOWED_CHANNEL_SET: ReadonlySet<string> = new Set(CONVERSATION_COMMENT_ALLOWED_CHANNELS);
const HIDE_QUEUED = 'kernel.conversation.hide_queued';
const REPLY_QUEUED = 'kernel.conversation.reply_queued';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const PRIVATE_REPLY_WINDOW_MS = CONVERSATION_COMMENT_PRIVATE_REPLY_WINDOW_DAYS * DAY_MS;
const MINING_COMMENT_SCAN_LIMIT = 1_500;
const MINING_MAX_CLUSTERS = 8;
const MINING_MIN_DISTINCT_CONVERSATIONS = 2;

const dbClockNow = () => sql<Date>`pg_catalog.clock_timestamp()`;

const requireUser = (ctx: Pick<CommandContext, 'actor'>): string => {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
};

const requireSystem = (ctx: Pick<CommandContext, 'actor'>): void => {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
  }
};

export function commentOptOutHashInput(orgId: string, connectionId: string, externalUserId: string): string {
  return `comment_automation:${orgId}:${connectionId}:${externalUserId}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure deterministic Vietnamese phone detector (ReDoS-free, zero raw phone numbers returned)
// ---------------------------------------------------------------------------------------------------------------------

const STRIP_URL_RE = /https?:\/\/\S+/gi;
const STRIP_WWW_RE = /(^|[\s,.;:!?()[\]"'/-])www\.\S+/gi;
const STRIP_ORDER_TAG_RE = /#[A-Za-z0-9_-]{3,32}/g;
// Bounded linear-time exact-length alternatives so a neighbouring standalone digit (e.g. "0900000111 2 cái",
// "size 0 0900000111", "+84900000111 2 cái", "028 3822 1234 5 cái") is never absorbed into an over-long token and skipped:
// - Mobile (10 local digits): (+84|84) + optional 0, or 0, then valid VN mobile prefix + 7 digits.
// - Landline (11 local digits): (+84|84) + optional 0, or 0, then 2 + 9 digits.
// Unicode letter/number lookarounds reject glued 12-digit CCCD (079095012345) and alphanumeric order codes (DH0901234567).
const PHONE_SEP = '[\\s.\\-_()]{0,2}';
const VN_PHONE_CANDIDATE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])\\(?(?:\\+?84(?:${PHONE_SEP}0)?|0)(?:${PHONE_SEP}(?:3${PHONE_SEP}[2-9]|5${PHONE_SEP}[25689]|7${PHONE_SEP}[06-9]|8${PHONE_SEP}[1-9]|9${PHONE_SEP}\\d)(?:${PHONE_SEP}\\d){7}|${PHONE_SEP}2(?:${PHONE_SEP}\\d){9})\\)?(?![\\p{L}\\p{N}])`,
  'gu',
);
const VALID_VN_LOCAL_PHONE_RE = /^(?:0(?:3[2-9]|5[25689]|7[06-9]|8[1-9]|9\d)\d{7}|02\d{9})$/;

function isValidatedVietnamesePhoneToken(token: string): boolean {
  const digits = token.replace(/\D/g, '');
  let local = digits;
  if (digits.startsWith('840') && (digits.length === 12 || digits.length === 13)) {
    local = `0${digits.slice(3)}`;
  } else if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    local = `0${digits.slice(2)}`;
  }
  return VALID_VN_LOCAL_PHONE_RE.test(local);
}

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const FULLWIDTH_DIGIT_RE = /[\uFF10-\uFF19]/g;

function normalizePhoneScanText(text: string): string {
  return text
    .slice(0, 4_000)
    .replace(ZERO_WIDTH_RE, '')
    .replace(FULLWIDTH_DIGIT_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/**
 * Deterministically detects Vietnamese mobile (10-digit 03/05/07/08/09) and landline (11-digit 02) numbers,
 * including +84/84 and obfuscated spaces/dots/hyphens/underscores/parens/fullwidth/zero-width chars,
 * while ignoring URLs, #order codes, dates, prices, and 12-digit CCCD numbers.
 * PRIVACY: returns ONLY `{ matched, count }` and NEVER returns the raw phone number strings.
 */
export function detectVietnamesePhoneNumbers(text: string): { matched: boolean; count: number } {
  const cleaned = normalizePhoneScanText(text)
    .replace(STRIP_URL_RE, ' ')
    .replace(STRIP_WWW_RE, '$1 ')
    .replace(STRIP_ORDER_TAG_RE, ' ');
  let count = 0;
  for (const match of cleaned.matchAll(VN_PHONE_CANDIDATE_RE)) {
    if (isValidatedVietnamesePhoneToken(match[0])) {
      count += 1;
      if (count >= 20) break;
    }
  }
  return { matched: count > 0, count };
}

/** Replaces every detected Vietnamese phone number with `[SDT]` before storing or mining text. */
export function redactVietnamesePhones(text: string): string {
  const bounded = normalizePhoneScanText(text);
  return bounded.replace(VN_PHONE_CANDIDATE_RE, (token) => (isValidatedVietnamesePhoneToken(token) ? '[SDT]' : token));
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure deterministic keyword matching & opt-out detection
// ---------------------------------------------------------------------------------------------------------------------

export function normalizeCommentText(value: string): string {
  return normalizeFaqText(value);
}

export function normalizeCommentKeywords(keywords: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of keywords) {
    const trimmed = raw.trim().slice(0, CONVERSATION_COMMENT_KEYWORD_MAX);
    const norm = normalizeCommentText(trimmed);
    if (norm === '' || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= CONVERSATION_COMMENT_KEYWORDS_MAX) break;
  }
  return out;
}

export interface CommentRuleCandidate {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly matchMode: ConversationCommentMatchMode;
  readonly keywords: readonly string[];
  readonly replyText: string;
  readonly channels: readonly ConversationCommentChannel[];
  readonly linkKind: ConversationCommentLinkKind | null;
  readonly linkSlug: string | null;
  readonly enabled: boolean;
  readonly approved: boolean;
  readonly approvedAt: string | null;
  readonly approvedBy: string | null;
}

export interface CommentRuleMatch {
  readonly rule: CommentRuleCandidate;
  readonly matchedKeyword: string;
}

export function matchCommentRule(
  rules: readonly CommentRuleCandidate[],
  commentText: string,
  channel?: string,
): CommentRuleMatch | null {
  const textNorm = normalizeCommentText(commentText);
  if (textNorm === '') return null;
  const paddedText = ` ${textNorm} `;
  for (const rule of rules) {
    if (channel !== undefined && !rule.channels.includes(channel as ConversationCommentChannel)) continue;
    for (const kw of rule.keywords) {
      const kwNorm = normalizeCommentText(kw);
      if (kwNorm === '') continue;
      if (rule.matchMode === 'exact') {
        if (textNorm === kwNorm) {
          return { rule, matchedKeyword: kw };
        }
      } else if (textNorm === kwNorm || paddedText.includes(` ${kwNorm} `)) {
        return { rule, matchedKeyword: kw };
      }
    }
  }
  return null;
}

const OPT_OUT_EXACT_PHRASES: ReadonlySet<string> = new Set([
  'stop',
  'unsubscribe',
  'huy',
  'huy nhan',
  'huy tin',
  'huy dang ky',
  'ngung',
  'ngung nhan',
  'ngung gui',
  'dung nhan',
  'dung gui',
  'khong nhan',
  'khong gui',
  'khong nhan tin',
]);

/** Pure deterministic customer opt-out keyword detector for Meta DM/comment STOP/HỦY requests. */
export function isCommentDmOptOutText(text: string): boolean {
  const norm = normalizeCommentText(text);
  if (norm === '' || norm.length > 60) return false;
  return OPT_OUT_EXACT_PHRASES.has(norm);
}

export function composeCommentPrivateReplyText(
  replyText: string,
  linkUrl: string | null,
  provider: string,
): string {
  const base = replyText.trim();
  const maxLen = provider === 'instagram' ? CONVERSATION_INSTAGRAM_DIRECT_MAX : 2_000;
  if (!linkUrl) return base.slice(0, maxLen);
  const suffix = `\n${linkUrl}`;
  if (base.length + suffix.length <= maxLen) return `${base}${suffix}`;
  const room = Math.max(0, maxLen - suffix.length);
  return room > 0 ? `${base.slice(0, room).trimEnd()}${suffix}` : base.slice(0, maxLen);
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure deterministic clustering of uncaptured high-intent comments (100% AI-off parity)
// ---------------------------------------------------------------------------------------------------------------------

const COMMENT_STOP_WORDS: ReadonlySet<string> = new Set([
  'a', 'ad', 'admin', 'ah', 'ak', 'al', 'alo', 'an', 'and', 'anh', 'as', 'at', 'ban', 'be', 'ben', 'bi',
  'by', 'cac', 'cai', 'can', 'chao', 'chi', 'cho', 'co', 'con', 'cua', 'da', 'dang', 'day', 'dc', 'de',
  'di', 'dk', 'do', 'duoc', 'e', 'em', 'for', 'gi', 'go', 'gui', 'ha', 'he', 'hello', 'hey', 'hi', 'ho',
  'hoi', 'hu', 'if', 'in', 'is', 'it', 'k', 'khong', 'ko', 'la', 'lam', 'len', 'long', 'luon', 'ma',
  'me', 'minh', 'muon', 'my', 'nay', 'ne', 'ngay', 'nguoi', 'nha', 'nhe', 'nho', 'ni', 'no', 'noi', 'of',
  'oi', 'ok', 'on', 'or', 'page', 'please', 'qua', 'ra', 'roi', 'sao', 'shop', 'so', 'sp', 'ta', 'the',
  'thi', 'to', 'toi', 'tu', 'uh', 'um', 'up', 'va', 'vay', 've', 'vi', 'voi', 'vs', 'vui', 'we', 'with',
  'xin', 'xuong', 'you', 'your',
]);

const HIGH_INTENT_UNIGRAMS: ReadonlySet<string> = new Set([
  'ib', 'inbox', 'gia', 'mua', 'dat', 'size', 'mau', 'ship', 'link', 'menu', 'voucher', 'sale', 'combo',
]);

const SCRUB_MARKER_RE = /\[(?:LINK|EMAIL|MA|SDT|DIA_CHI|KHACH)\]/g;

export interface CommentMiningInboundSample {
  readonly messageId?: string;
  readonly conversationId: string;
  readonly provider: string;
  readonly body: string;
}

/**
 * Deterministically clusters uncaptured Facebook/Instagram comments (zero model calls).
 * Always scrubs Vietnamese phones and personal data first so zero PII enters suggestions or prompts.
 */
export function clusterUncapturedComments(
  samples: readonly CommentMiningInboundSample[],
  existingNormalizedKeywords: ReadonlySet<string>,
  excludedClusterKeys: ReadonlySet<string> = new Set(),
): ConversationCommentMineCluster[] {
  interface Bucket {
    readonly key: string;
    readonly phrase: string;
    readonly conversations: Set<string>;
    readonly sampleComments: string[];
    readonly sampleConversationIds: string[];
    readonly sampleSourceConversationIds: Set<string>;
    readonly sampleMessages: Array<{ id: string; bodySha256: string }>;
    readonly seenSamples: Set<string>;
    readonly extraPhrases: Map<string, number>;
    facebookCount: number;
    instagramCount: number;
  }

  const buckets = new Map<string, Bucket>();
  const seenConvMsg = new Set<string>();

  for (const sample of samples) {
    const scrubbed = scrubFaqMiningText(redactVietnamesePhones(sample.body));
    if (scrubbed.length < 2) continue;
    const norm = normalizeCommentText(scrubbed);
    if (norm.length < 2) continue;
    const convKey = `${sample.conversationId}:${norm}`;
    if (seenConvMsg.has(convKey)) continue;
    seenConvMsg.add(convKey);

    const padded = ` ${norm} `;
    let alreadyCovered = false;
    for (const existingKw of existingNormalizedKeywords) {
      if (existingKw !== '' && (norm === existingKw || padded.includes(` ${existingKw} `))) {
        alreadyCovered = true;
        break;
      }
    }
    if (alreadyCovered) continue;

    const isEligibleWord = (w: string): boolean =>
      w.length >= 2 && !/^\d+$/.test(w) && !COMMENT_STOP_WORDS.has(w);

    const phrases = new Set<string>();
    const trigrams = new Set<string>();
    for (const seg of scrubbed.split(SCRUB_MARKER_RE)) {
      const segNorm = normalizeCommentText(seg);
      if (segNorm.length < 2) continue;
      const rawWords = segNorm.split(' ');
      for (const word of rawWords) {
        if (HIGH_INTENT_UNIGRAMS.has(word)) {
          phrases.add(word);
        }
      }
      for (let i = 0; i < rawWords.length - 1; i += 1) {
        const w1 = rawWords[i]!;
        const w2 = rawWords[i + 1]!;
        if (!isEligibleWord(w1) || !isEligibleWord(w2) || w1 === w2) continue;
        phrases.add(`${w1} ${w2}`);
        if (i + 2 < rawWords.length) {
          const w3 = rawWords[i + 2]!;
          if (isEligibleWord(w3) && w3 !== w2) {
            trigrams.add(`${w1} ${w2} ${w3}`);
          }
        }
      }
    }
    if (phrases.size === 0) continue;

    for (const phrase of phrases) {
      const clusterKey = phrase.replace(/\s+/g, '-').slice(0, 120);
      if (clusterKey.length < 2 || excludedClusterKeys.has(clusterKey)) continue;
      let bucket = buckets.get(clusterKey);
      if (!bucket) {
        bucket = {
          key: clusterKey,
          phrase: phrase.slice(0, CONVERSATION_COMMENT_KEYWORD_MAX),
          conversations: new Set(),
          sampleComments: [],
          sampleConversationIds: [],
          sampleSourceConversationIds: new Set(),
          sampleMessages: [],
          seenSamples: new Set(),
          extraPhrases: new Map(),
          facebookCount: 0,
          instagramCount: 0,
        };
        buckets.set(clusterKey, bucket);
      }
      if (!bucket.conversations.has(sample.conversationId)) {
        bucket.conversations.add(sample.conversationId);
        if (bucket.sampleConversationIds.length < 25) {
          bucket.sampleConversationIds.push(sample.conversationId);
        }
        if (sample.provider === 'facebook_page') bucket.facebookCount += 1;
        else if (sample.provider === 'instagram') bucket.instagramCount += 1;
      }
      if (
        !bucket.seenSamples.has(scrubbed) &&
        bucket.sampleComments.length < CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX
      ) {
        bucket.seenSamples.add(scrubbed);
        bucket.sampleComments.push(scrubbed.slice(0, 280));
        bucket.sampleSourceConversationIds.add(sample.conversationId);
        if (sample.messageId) {
          bucket.sampleMessages.push({
            id: sample.messageId,
            bodySha256: sha256Hex(sample.body),
          });
        }
      }
      for (const tri of trigrams) {
        if (tri.includes(phrase)) {
          bucket.extraPhrases.set(tri, (bucket.extraPhrases.get(tri) ?? 0) + 1);
        }
      }
    }
  }

  const ranked = [...buckets.values()]
    .filter((b) => b.conversations.size >= MINING_MIN_DISTINCT_CONVERSATIONS)
    .sort((a, b) => b.conversations.size - a.conversations.size || a.key.localeCompare(b.key));

  const picked: ConversationCommentMineCluster[] = [];
  const coveredConversations = new Set<string>();

  for (const b of ranked) {
    if (picked.length >= MINING_MAX_CLUSTERS) break;
    // Skip clusters fully subsumed by an already-picked higher-frequency cluster.
    let novelConvs = 0;
    for (const cid of b.conversations) {
      if (!coveredConversations.has(cid)) novelConvs += 1;
    }
    if (novelConvs < MINING_MIN_DISTINCT_CONVERSATIONS) continue;
    for (const cid of b.conversations) coveredConversations.add(cid);

    const keywords: string[] = [b.phrase];
    const extras = [...b.extraPhrases.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]));
    for (const [tri] of extras) {
      if (keywords.length >= 4) break;
      keywords.push(tri.slice(0, CONVERSATION_COMMENT_KEYWORD_MAX));
    }

    const channels: ConversationCommentChannel[] = [];
    if (b.facebookCount > 0) channels.push('facebook_page');
    if (b.instagramCount > 0) channels.push('instagram');
    if (channels.length === 0) channels.push('facebook_page', 'instagram');

    const sourceConversationIds = [
      ...b.sampleSourceConversationIds,
      ...b.sampleConversationIds.filter((id) => !b.sampleSourceConversationIds.has(id)),
    ].slice(0, 25);

    picked.push({
      clusterKey: b.key,
      title: `Bình luận "${b.phrase}"`.slice(0, CONVERSATION_COMMENT_NAME_MAX),
      keywords: normalizeCommentKeywords(keywords),
      matchMode: b.phrase.includes(' ') ? 'contains' : 'contains',
      suggestedReply:
        'Chào bạn, cảm ơn bạn đã quan tâm! Nhắn lại tại đây để shop gửi thông tin chi tiết về [điền sản phẩm/bảng giá] cho bạn nhé.',
      channels,
      sampleCount: b.conversations.size,
      sampleComments: b.sampleComments,
      sourceConversationIds,
      sourceMessages: b.sampleMessages,
    });
  }

  return picked;
}

// ---------------------------------------------------------------------------------------------------------------------
// DB Row Helpers & Cross-Module Link Target Resolution (ADR-0031 via ctx.query)
// ---------------------------------------------------------------------------------------------------------------------

interface CommentRuleRow {
  id: string;
  name: string;
  priority: number;
  match_mode: ConversationCommentMatchMode;
  keywords: string[];
  reply_text: string;
  channels: string[];
  link_kind: string | null;
  link_slug: string | null;
  enabled: boolean;
  approved_at: Date | null;
  approved_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const COMMENT_RULE_COLUMNS = [
  'id',
  'name',
  'priority',
  'match_mode',
  'keywords',
  'reply_text',
  'channels',
  'link_kind',
  'link_slug',
  'enabled',
  'approved_at',
  'approved_by',
  'created_at',
  'updated_at',
] as const;

function toCommentRuleView(row: CommentRuleRow): ConversationCommentRuleView {
  return {
    id: row.id,
    name: row.name,
    priority: row.priority,
    matchMode: row.match_mode === 'exact' ? 'exact' : 'contains',
    keywords: row.keywords,
    replyText: row.reply_text,
    channels: row.channels.filter((c): c is ConversationCommentChannel => ALLOWED_CHANNEL_SET.has(c)),
    linkKind:
      row.link_kind === 'landing_page' || row.link_kind === 'bio_page' || row.link_kind === 'booking'
        ? row.link_kind
        : null,
    linkSlug: row.link_slug,
    enabled: row.enabled,
    approved: row.approved_at !== null && row.approved_by !== null,
    approvedAt: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    approvedBy: row.approved_by,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

interface CommentSuggestionRow {
  id: string;
  week_key: string;
  cluster_key: string;
  coworker: string;
  title: string;
  keywords: string[];
  match_mode: string;
  draft_reply_text: string;
  channels: string[];
  sample_count: number;
  sample_comments: string[];
  source: string;
  tainted: boolean;
  status: string;
  approved_rule_id: string | null;
  decided_at: Date | null;
  decided_by: string | null;
  created_at: Date;
}

const COMMENT_SUGGESTION_COLUMNS = [
  'id',
  'week_key',
  'cluster_key',
  'coworker',
  'title',
  'keywords',
  'match_mode',
  'draft_reply_text',
  'channels',
  'sample_count',
  'sample_comments',
  'source',
  'tainted',
  'status',
  'approved_rule_id',
  'decided_at',
  'decided_by',
  'created_at',
] as const;

function toCommentSuggestionView(row: CommentSuggestionRow): ConversationCommentSuggestionView {
  return {
    id: row.id,
    weekKey: row.week_key,
    clusterKey: row.cluster_key,
    coworker: 'dy',
    title: row.title,
    keywords: row.keywords,
    matchMode: row.match_mode === 'exact' ? 'exact' : 'contains',
    suggestedReply: row.draft_reply_text,
    channels: row.channels.filter((c): c is ConversationCommentChannel => ALLOWED_CHANNEL_SET.has(c)),
    sampleCount: row.sample_count,
    sampleComments: row.sample_comments,
    source: row.source === 'ai' ? 'ai' : 'deterministic',
    tainted: true,
    status: row.status as ConversationCommentSuggestionStatus,
    approvedRuleId: row.approved_rule_id,
    decidedAt: row.decided_at ? new Date(row.decided_at).toISOString() : null,
    decidedBy: row.decided_by,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function readCommentSettings(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<ConversationCommentSettings> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select([
      'comment_auto_hide_phone_enabled',
      'comment_auto_dm_enabled',
      'comment_auto_dm_cooldown_hours',
      'comment_mining_last_week',
    ])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return {
    autoHidePhoneEnabled: row?.comment_auto_hide_phone_enabled === true,
    autoDmEnabled: row?.comment_auto_dm_enabled === true,
    cooldownHours: row?.comment_auto_dm_cooldown_hours ?? CONVERSATION_COMMENT_COOLDOWN_DEFAULT_HOURS,
    miningLastWeek: row?.comment_mining_last_week ?? null,
  };
}

async function listCommentRuleRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<CommentRuleRow[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.conversation_comment_rule')
    .select(COMMENT_RULE_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .orderBy('priority', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(CONVERSATION_COMMENT_RULES_MAX)
    .execute();
  return rows as CommentRuleRow[];
}

async function readCommentAiMiningGate(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<{ stopped: boolean; autoDraft: boolean; miningLastWeek: string | null; currentWeek: string }> {
  const [res, setting] = await Promise.all([
    sql<{ stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${ctx.orgId}::uuid
             AND k.released_at IS NULL
             AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('conversation', 'conversations', 'social')))
        )
      ) AS stopped`.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_kernel.conversation_setting')
      .select(['auto_draft', 'comment_mining_last_week'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);
  return {
    stopped: Boolean(res.rows[0]?.stopped),
    autoDraft: setting ? setting.auto_draft : true,
    miningLastWeek: setting?.comment_mining_last_week ?? null,
    currentWeek: vietnamIsoWeekKey(new Date()),
  };
}

/**
 * Checks fail-closed whether a Meta comment/DM contact is opted out of comment-to-DM automation on this channel.
 * Covers both the direct external_user_id and any linked DM/commenter identities (via prior comment-to-DM logs or
 * shared non-null CRM party_id on the same channel_connection) so a STOP sent from a different Meta ID scope still blocks.
 */
export async function isCommentContactOptedOut(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  params: {
    channelConnectionId: string;
    externalUserId: string;
    identityId?: string | null;
    partyId?: string | null;
  },
): Promise<boolean> {
  const candidateIds = new Set<string>([params.externalUserId]);
  const identityIds = new Set<string>();
  if (params.identityId) identityIds.add(params.identityId);

  let partyId = params.partyId ?? null;
  if (!partyId && params.identityId) {
    const idRow = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select('party_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', params.identityId)
      .executeTakeFirst();
    partyId = idRow?.party_id ?? null;
  }

  if (params.identityId) {
    // Any DM conversation identity linked to this commenter (or commenter linked to this DM identity) in comment logs.
    const linkedFromLogs = await sql<{ id: string; external_user_id: string | null }>`
      SELECT DISTINCT ci.id, ci.external_user_id
      FROM ludy_kernel.conversation_comment_log l
      JOIN ludy_kernel.conversation c
        ON c.org_id = l.org_id AND c.id = l.dm_conversation_id
      JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = c.org_id AND ci.id = c.identity_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.channel_connection_id = ${params.channelConnectionId}::uuid
        AND l.identity_id = ${params.identityId}::uuid
        AND l.dm_conversation_id IS NOT NULL
      UNION
      SELECT DISTINCT ci.id, ci.external_user_id
      FROM ludy_kernel.conversation_comment_log l
      JOIN ludy_kernel.conversation c
        ON c.org_id = l.org_id AND c.id = l.dm_conversation_id
      JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = l.org_id AND ci.id = l.identity_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.channel_connection_id = ${params.channelConnectionId}::uuid
        AND c.identity_id = ${params.identityId}::uuid
        AND l.identity_id IS NOT NULL`.execute(ctx.trx);
    for (const row of linkedFromLogs.rows) {
      identityIds.add(row.id);
      if (row.external_user_id && !row.external_user_id.startsWith('commenter:')) {
        candidateIds.add(row.external_user_id);
      }
    }
  }

  if (partyId) {
    const partyIdentities = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select(['id', 'external_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', partyId)
      .limit(100)
      .execute();
    for (const row of partyIdentities) {
      identityIds.add(row.id);
      if (row.external_user_id && !row.external_user_id.startsWith('commenter:')) {
        candidateIds.add(row.external_user_id);
      }
    }
  }

  const hashInputs = [...candidateIds].map((uid) => commentOptOutHashInput(ctx.orgId, params.channelConnectionId, uid));
  const idList = [...identityIds];
  const optOutRow = await sql<{ id: string }>`
    SELECT o.id
    FROM ludy_kernel.conversation_comment_opt_out o
    WHERE o.org_id = ${ctx.orgId}::uuid
      AND o.channel_connection_id = ${params.channelConnectionId}::uuid
      AND (
        o.external_user_id_hash IN (
          SELECT ludy_kernel.mail_address_hash(h) FROM pg_catalog.unnest(${hashInputs}::text[]) AS h
        )
        ${idList.length > 0 ? sql`OR o.identity_id = ANY(${idList}::uuid[])` : sql``}
      )
    LIMIT 1`.execute(ctx.trx);
  return optOutRow.rows.length > 0;
}

/**
 * Resolves published/active same-org link targets across modules via ctx.query (ADR-0031, zero cross-module SQL joins):
 * - landing_page: social.landing_page.list -> status === 'published' -> /p/<slug>
 * - bio_page: social.bio.get -> published === true -> /b/<slug>
 * - booking: crm.event_type.list -> active === true -> /-/b/<orgSlug>/<slug>
 */
async function resolveCommentLinkTargets(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query'>,
): Promise<ConversationCommentLinkTarget[]> {
  const targets: ConversationCommentLinkTarget[] = [];
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('slug')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const orgSlug = tenant?.slug ?? null;

  const [lpRes, bioRes, bookingRes] = await Promise.all([
    ctx.query<{ pages?: Array<{ slug?: string; title?: string; status?: string }> }>('social.landing_page.list', {}),
    ctx.query<{ slug?: string; title?: string; published?: boolean } | null>('social.bio.get', {}),
    ctx.query<Array<{ slug?: string; title?: string; active?: boolean }>>('crm.event_type.list', {}),
  ]);

  if (lpRes.status === 'ok' && Array.isArray(lpRes.value?.pages)) {
    for (const p of lpRes.value.pages) {
      if (p.status === 'published' && typeof p.slug === 'string' && p.slug.trim() !== '') {
        targets.push({
          kind: 'landing_page',
          slug: p.slug,
          label: (typeof p.title === 'string' && p.title.trim() !== '' ? p.title.trim() : p.slug).slice(0, 160),
          path: `/p/${p.slug}`,
        });
      }
      if (targets.length >= 150) break;
    }
  }

  if (bioRes.status === 'ok' && bioRes.value && bioRes.value.published === true && typeof bioRes.value.slug === 'string' && bioRes.value.slug.trim() !== '') {
    if (targets.length < 150) {
      targets.push({
        kind: 'bio_page',
        slug: bioRes.value.slug,
        label: (typeof bioRes.value.title === 'string' && bioRes.value.title.trim() !== '' ? bioRes.value.title.trim() : bioRes.value.slug).slice(0, 160),
        path: `/b/${bioRes.value.slug}`,
      });
    }
  }

  if (orgSlug && bookingRes.status === 'ok' && Array.isArray(bookingRes.value)) {
    for (const et of bookingRes.value) {
      if (et.active === true && typeof et.slug === 'string' && et.slug.trim() !== '') {
        targets.push({
          kind: 'booking',
          slug: et.slug,
          label: (typeof et.title === 'string' && et.title.trim() !== '' ? et.title.trim() : et.slug).slice(0, 160),
          path: `/-/b/${orgSlug}/${et.slug}`,
        });
      }
      if (targets.length >= 150) break;
    }
  }

  return targets;
}

async function findValidatedLinkPath(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query'>,
  linkKind: ConversationCommentLinkKind | null,
  linkSlug: string | null,
): Promise<string | null> {
  if (!linkKind || !linkSlug) return null;
  const targets = await resolveCommentLinkTargets(ctx);
  const found = targets.find((t) => t.kind === linkKind && t.slug === linkSlug);
  return found ? found.path : null;
}

function publicLinkUrlOf(path: string | null, publicOrigin?: string | null): string | null {
  if (!path) return null;
  const origin = publicOrigin?.trim().replace(/\/+$/, '') ?? '';
  return origin !== '' ? `${origin}${path}` : path;
}

async function lockCommentIdentityId(ctx: CommandContext, identityId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.conversation.identity:${ctx.orgId}:${identityId}`}, 0))`.execute(
    ctx.trx,
  );
}

async function mineCommentCandidatesInTx(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  days: number,
): Promise<ConversationCommentMineCandidatesOutput> {
  const now = new Date();
  const weekKey = vietnamIsoWeekKey(now);
  const since = new Date(now.getTime() - days * DAY_MS);
  const dismissedSince = new Date(now.getTime() - 30 * DAY_MS);

  const [existingRules, existingPendingOrDismissed, commentRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_rule')
      .select(['keywords'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_suggestion')
      .select(['cluster_key', 'status', 'decided_at'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) =>
        eb.or([
          eb('status', '=', 'pending'),
          eb.and([eb('status', '=', 'dismissed'), eb('decided_at', '>=', dismissedSince)]),
        ]),
      )
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.conversation_message as m')
      .innerJoin('ludy_kernel.conversation as c', (join) =>
        join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
      )
      .innerJoin('ludy_kernel.channel_connection as ch', (join) =>
        join.onRef('ch.org_id', '=', 'c.org_id').onRef('ch.id', '=', 'c.channel_connection_id'),
      )
      .select(['m.id', 'm.conversation_id', 'ch.provider', 'm.body'])
      .where('m.org_id', '=', ctx.orgId)
      .where('c.kind', '=', 'comment_thread')
      .where('ch.provider', 'in', [...CONVERSATION_COMMENT_ALLOWED_CHANNELS])
      .where('m.direction', '=', 'in')
      .where('m.from_bot', '=', false)
      .where('m.is_history_sync', '=', false)
      .where('m.platform_removed_at', 'is', null)
      .where('m.sent_at', '>=', since)
      .orderBy('m.sent_at', 'desc')
      .orderBy('m.id', 'desc')
      .limit(MINING_COMMENT_SCAN_LIMIT)
      .execute(),
  ]);

  const existingNormalized = new Set<string>();
  const existingKeywords: string[] = [];
  for (const r of existingRules) {
    for (const kw of r.keywords) {
      const norm = normalizeCommentText(kw);
      if (norm !== '' && !existingNormalized.has(norm)) {
        existingNormalized.add(norm);
        existingKeywords.push(kw);
      }
    }
  }
  const excludedClusterKeys = new Set(existingPendingOrDismissed.map((p) => p.cluster_key));

  const clusters = clusterUncapturedComments(
    commentRows.map((row) => ({
      messageId: row.id,
      conversationId: row.conversation_id,
      provider: row.provider,
      body: row.body,
    })),
    existingNormalized,
    excludedClusterKeys,
  );

  return {
    weekKey,
    scannedComments: commentRows.length,
    existingKeywords: existingKeywords.slice(0, 100),
    clusters,
  };
}

async function storeCommentSuggestionsInTx(
  ctx: CommandContext,
  input: z.infer<typeof zConversationCommentSuggestionsStoreInput>,
): Promise<{ createdCount: number; suggestions: ConversationCommentSuggestionView[] }> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:comment_sug:${ctx.orgId}`}, 0))`.execute(
    ctx.trx,
  );

  // Acquire locks in canonical hierarchy (conversation FOR KEY SHARE -> conversation_message FOR SHARE ->
  // conversation_comment_suggestion) so concurrent erasure/removal/edit never deadlocks or resurrects text.
  const allConvIds = [...new Set(input.items.flatMap((it) => it.sourceConversationIds ?? []))].sort();
  const liveConvIds = new Set<string>();
  if (allConvIds.length > 0) {
    const convRows = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', allConvIds)
      .orderBy('id', 'asc')
      .forKeyShare()
      .execute();
    for (const r of convRows) liveConvIds.add(r.id);
  }

  const allMsgIds = [...new Set(input.items.flatMap((it) => (it.sourceMessages ?? []).map((m) => m.id)))].sort();
  const liveMsgById = new Map<string, { bodySha256: string; removed: boolean }>();
  if (allMsgIds.length > 0) {
    const msgRows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'body', 'platform_removed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', allMsgIds)
      .orderBy('id', 'asc')
      .forShare()
      .execute();
    for (const r of msgRows) {
      liveMsgById.set(r.id, {
        bodySha256: sha256Hex(r.body),
        removed: r.platform_removed_at !== null,
      });
    }
  }

  const staleCutoff = new Date(ctx.now.getTime() - 30 * DAY_MS);
  await ctx.trx
    .deleteFrom('ludy_kernel.conversation_comment_suggestion')
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .where('created_at', '<', staleCutoff)
    .execute();

  const existingPending = await ctx.trx
    .selectFrom('ludy_kernel.conversation_comment_suggestion')
    .select(['cluster_key'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .execute();
  const pendingKeys = new Set(existingPending.map((r) => r.cluster_key));
  const remainingSlots = Math.max(0, CONVERSATION_COMMENT_SUGGESTIONS_MAX - existingPending.length);

  const windowEnd = ctx.now;
  const windowStart = new Date(ctx.now.getTime() - input.days * DAY_MS);

  const created: CommentSuggestionRow[] = [];
  for (const item of input.items) {
    if (created.length >= remainingSlots) break;
    if (pendingKeys.has(item.clusterKey)) continue;
    const keywords = normalizeCommentKeywords(item.keywords);
    if (keywords.length === 0) continue;
    const sourceIds = [...new Set(item.sourceConversationIds ?? [])].sort().slice(0, 25);
    if (sourceIds.some((cid) => !liveConvIds.has(cid))) continue;
    const sourceMessages = item.sourceMessages ?? [];
    const sampleStale = sourceMessages.some((src) => {
      const live = liveMsgById.get(src.id);
      return !live || live.removed || live.bodySha256 !== src.bodySha256;
    });
    if (sampleStale) continue;
    pendingKeys.add(item.clusterKey);
    const inserted = await ctx.trx
      .insertInto('ludy_kernel.conversation_comment_suggestion')
      .values({
        org_id: ctx.orgId,
        week_key: input.weekKey,
        cluster_key: item.clusterKey,
        coworker: 'dy',
        title: redactVietnamesePhones(item.title.trim()).slice(0, CONVERSATION_COMMENT_NAME_MAX),
        keywords,
        match_mode: item.matchMode,
        draft_reply_text: redactVietnamesePhones(item.suggestedReply.trim()),
        channels: item.channels.length > 0 ? item.channels : [...CONVERSATION_COMMENT_ALLOWED_CHANNELS],
        sample_count: item.sampleCount,
        sample_comments: item.sampleComments
          .map((q) => scrubFaqMiningText(redactVietnamesePhones(q)))
          .filter((q) => q !== '')
          .slice(0, CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX),
        source_conversation_ids: sourceIds,
        source: input.source,
        tainted: true,
        status: 'pending',
        window_start: windowStart,
        window_end: windowEnd,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(COMMENT_SUGGESTION_COLUMNS)
      .executeTakeFirst();
    if (inserted) created.push(inserted as CommentSuggestionRow);
  }

  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  await ctx.trx
    .insertInto('ludy_kernel.conversation_setting')
    .values({
      org_id: ctx.orgId,
      comment_mining_last_week: input.weekKey,
      set_by: actorUserId,
    })
    .onConflict((oc) =>
      oc.column('org_id').doUpdateSet({
        comment_mining_last_week: input.weekKey,
        ...(actorUserId !== null ? { set_by: actorUserId } : {}),
        updated_at: ctx.now,
      }),
    )
    .execute();

  ctx.audit({
    week_key: input.weekKey,
    source: input.source,
    created_count: created.length,
  });

  const allPending = await ctx.trx
    .selectFrom('ludy_kernel.conversation_comment_suggestion')
    .select(COMMENT_SUGGESTION_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .orderBy('sample_count', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(CONVERSATION_COMMENT_SUGGESTIONS_MAX)
    .execute();

  return {
    createdCount: created.length,
    suggestions: (allPending as CommentSuggestionRow[]).map(toCommentSuggestionView),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------

export const conversationCommentSettings = defineQuery({
  name: 'kernel.conversation.comment_settings',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationCommentSettings> => readCommentSettings(ctx),
});

export const conversationCommentRules = defineQuery({
  name: 'kernel.conversation.comment_rules',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationCommentRuleList> => {
    const rows = await listCommentRuleRows(ctx);
    return {
      rules: rows.map(toCommentRuleView),
      canManage: ctx.role === 'owner' || ctx.role === 'admin',
    };
  },
});

export const conversationCommentLinkTargets = defineQuery({
  name: 'kernel.conversation.comment_link_targets',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationCommentLinkTargets> => {
    const targets = await resolveCommentLinkTargets(ctx);
    return { targets };
  },
});

export const conversationCommentLogs = defineQuery({
  name: 'kernel.conversation.comment_logs',
  input: zConversationCommentLogListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationCommentLogList> => {
    const since7d = new Date(Date.now() - 7 * DAY_MS);
    let q = ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_log as l')
      .innerJoin('ludy_kernel.channel_connection as ch', (join) =>
        join.onRef('ch.org_id', '=', 'l.org_id').onRef('ch.id', '=', 'l.channel_connection_id'),
      )
      .leftJoin('ludy_kernel.conversation_comment_rule as r', (join) =>
        join.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.rule_id'),
      )
      .select([
        'l.id',
        'l.action_kind',
        'l.conversation_id',
        'l.comment_message_id',
        'l.channel_connection_id',
        'ch.provider',
        'ch.display_name',
        'l.rule_id',
        'r.name as rule_name',
        'l.dm_conversation_id',
        'l.status',
        'l.reason_code',
        'l.matched_keyword',
        'l.lead_follow_up_status',
        'l.decided_at',
        'l.created_at',
      ])
      .where('l.org_id', '=', ctx.orgId);

    if (input.actionKind) {
      q = q.where('l.action_kind', '=', input.actionKind);
    }
    if (input.leadStatus) {
      q = q.where('l.lead_follow_up_status', '=', input.leadStatus);
    }

    const [rows, countsRes] = await Promise.all([
      q
        .orderBy('l.created_at', 'desc')
        .orderBy('l.id', 'desc')
        .limit(Math.min(input.limit ?? 50, CONVERSATION_COMMENT_LOGS_MAX))
        .execute(),
      sql<{ auto_hidden_7d: string; private_replies_7d: string; pending_phone_leads: string }>`
        SELECT
          count(*) FILTER (WHERE action_kind = 'auto_hide' AND status IN ('queued', 'done') AND created_at >= ${since7d}::timestamptz)::text AS auto_hidden_7d,
          count(*) FILTER (WHERE action_kind = 'private_reply' AND status IN ('queued', 'done') AND created_at >= ${since7d}::timestamptz)::text AS private_replies_7d,
          count(*) FILTER (WHERE action_kind = 'auto_hide' AND lead_follow_up_status = 'pending' AND status IN ('queued', 'done'))::text AS pending_phone_leads
        FROM ludy_kernel.conversation_comment_log
        WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx),
    ]);

    const c = countsRes.rows[0];
    const logs: ConversationCommentLogView[] = rows.map((r) => ({
      id: r.id,
      actionKind: r.action_kind as ConversationCommentActionKind,
      conversationId: r.conversation_id,
      commentMessageId: r.comment_message_id,
      channelConnectionId: r.channel_connection_id,
      provider: r.provider,
      channelName: r.display_name,
      ruleId: r.rule_id,
      ruleName: r.rule_name ?? null,
      dmConversationId: r.dm_conversation_id,
      status: r.status as ConversationCommentLogStatus,
      reasonCode: r.reason_code,
      matchedKeyword: r.matched_keyword,
      leadFollowUpStatus: r.lead_follow_up_status as ConversationCommentLeadStatus | null,
      decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    }));

    return {
      logs,
      counts: {
        autoHidden7d: Number(c?.auto_hidden_7d ?? 0),
        privateReplies7d: Number(c?.private_replies_7d ?? 0),
        pendingPhoneLeads: Number(c?.pending_phone_leads ?? 0),
      },
    };
  },
});

export const conversationCommentOptOuts = defineQuery({
  name: 'kernel.conversation.comment_opt_outs',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationCommentOptOutList> => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_opt_out as o')
      .innerJoin('ludy_kernel.channel_connection as ch', (join) =>
        join.onRef('ch.org_id', '=', 'o.org_id').onRef('ch.id', '=', 'o.channel_connection_id'),
      )
      .select([
        'o.id',
        'o.channel_connection_id',
        'ch.provider',
        'ch.display_name',
        'o.external_user_id_hash',
        'o.reason',
        'o.recorded_at',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .orderBy('o.recorded_at', 'desc')
      .orderBy('o.id', 'desc')
      .limit(CONVERSATION_COMMENT_OPT_OUTS_MAX)
      .execute();

    const optOuts: ConversationCommentOptOutView[] = rows.map((r) => ({
      id: r.id,
      channelConnectionId: r.channel_connection_id,
      provider: r.provider,
      channelName: r.display_name,
      hashTail: r.external_user_id_hash.slice(-8),
      reason: r.reason as ConversationCommentOptOutReason,
      recordedAt: new Date(r.recorded_at).toISOString(),
    }));

    return {
      optOuts,
      canManage: ctx.role === 'owner' || ctx.role === 'admin',
    };
  },
});

export const conversationCommentTestMatch = defineQuery({
  name: 'kernel.conversation.comment_test_match',
  input: zConversationCommentTestMatchInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationCommentTestMatchResult> => {
    const phone = detectVietnamesePhoneNumbers(input.text);
    const [ruleRows, linkTargets] = await Promise.all([
      listCommentRuleRows(ctx),
      resolveCommentLinkTargets(ctx),
    ]);
    const allRules = ruleRows.map(toCommentRuleView);
    const activeApproved = allRules.filter(
      (r) => r.enabled && r.approved && r.channels.includes(input.channel),
    );
    const matched = matchCommentRule(activeApproved, input.text, input.channel) ?? matchCommentRule(allRules, input.text, input.channel);
    if (!matched) {
      return {
        containsVietnamesePhone: phone.matched,
        phoneCount: phone.count,
        matchedRule: null,
      };
    }
    const target =
      matched.rule.linkKind && matched.rule.linkSlug
        ? linkTargets.find((t) => t.kind === matched.rule.linkKind && t.slug === matched.rule.linkSlug)
        : undefined;
    const linkPath = target?.path ?? null;
    return {
      containsVietnamesePhone: phone.matched,
      phoneCount: phone.count,
      matchedRule: {
        ruleId: matched.rule.id,
        ruleName: matched.rule.name,
        matchedKeyword: matched.matchedKeyword,
        replyPreview: composeCommentPrivateReplyText(matched.rule.replyText, linkPath, input.channel),
        linkPath,
        enabled: matched.rule.enabled,
        approved: matched.rule.approved,
      },
    };
  },
});

export const conversationCommentSuggestions = defineQuery({
  name: 'kernel.conversation.comment_suggestions',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<ConversationCommentSuggestionList> => {
    const [settings, rows] = await Promise.all([
      readCommentSettings(ctx),
      ctx.trx
        .selectFrom('ludy_kernel.conversation_comment_suggestion')
        .select(COMMENT_SUGGESTION_COLUMNS)
        .where('org_id', '=', ctx.orgId)
        .where('status', '=', 'pending')
        .orderBy('sample_count', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(CONVERSATION_COMMENT_SUGGESTIONS_MAX)
        .execute(),
    ]);
    return {
      suggestions: (rows as CommentSuggestionRow[]).map(toCommentSuggestionView),
      miningLastWeek: settings.miningLastWeek,
      canManage: ctx.role === 'owner' || ctx.role === 'admin',
    };
  },
});

export const conversationCommentMineCandidates = defineQuery({
  name: 'kernel.conversation.comment_mine_candidates',
  input: zConversationCommentMineInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationCommentMineCandidatesOutput> =>
    mineCommentCandidatesInTx(ctx, input.days ?? 14),
});

export const conversationCommentMineCandidatesSystem = defineQuery({
  name: 'kernel.conversation.comment_mine_candidates_system',
  input: zConversationCommentMineInput,
  access: 'system',
  handler: async (ctx, input): Promise<ConversationCommentMineCandidatesOutput> =>
    mineCommentCandidatesInTx(ctx, input.days ?? 14),
});

export const conversationCommentAiGate = defineQuery({
  name: 'kernel.conversation.comment_ai_gate',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<{ stopped: boolean; autoDraft: boolean; miningLastWeek: string | null; currentWeek: string }> => readCommentAiMiningGate(ctx),
});

export const conversationCommentAiGateSystem = defineQuery({
  name: 'kernel.conversation.comment_ai_gate_system',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<{ stopped: boolean; autoDraft: boolean; miningLastWeek: string | null; currentWeek: string }> => readCommentAiMiningGate(ctx),
});

// Zero-PII company-grant MCP overview (`kernel.mcp.comment_automation`, tool `ludy_comment_automation`).
// Refuses browser sessions, member-bound grants, and partial-entity grants.
export const mcpCommentAutomation = defineQuery({
  name: 'kernel.mcp.comment_automation',
  input: z.strictObject({}),
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<ConversationCommentMcpOverview> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const { rows: scope } = await sql<{ whole: boolean }>`
      SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP toàn công ty mới dùng được truy vấn này');
    }

    const since7d = new Date(Date.now() - 7 * DAY_MS);
    const [settings, rules, countsRes, pendingSugRes, optOutRes, pendingLeads] = await Promise.all([
      readCommentSettings(ctx),
      listCommentRuleRows(ctx),
      sql<{ auto_hidden_7d: string; private_replies_7d: string; pending_phone_leads: string }>`
        SELECT
          count(*) FILTER (WHERE action_kind = 'auto_hide' AND status IN ('queued', 'done') AND created_at >= ${since7d}::timestamptz)::text AS auto_hidden_7d,
          count(*) FILTER (WHERE action_kind = 'private_reply' AND status IN ('queued', 'done') AND created_at >= ${since7d}::timestamptz)::text AS private_replies_7d,
          count(*) FILTER (WHERE action_kind = 'auto_hide' AND lead_follow_up_status = 'pending' AND status IN ('queued', 'done'))::text AS pending_phone_leads
        FROM ludy_kernel.conversation_comment_log
        WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx),
      sql<{ n: string }>`
        SELECT count(*)::text AS n
        FROM ludy_kernel.conversation_comment_suggestion
        WHERE org_id = ${ctx.orgId}::uuid AND status = 'pending'`.execute(ctx.trx),
      sql<{ n: string }>`
        SELECT count(*)::text AS n
        FROM ludy_kernel.conversation_comment_opt_out
        WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_kernel.conversation_comment_log')
        .select(['id', 'conversation_id', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('action_kind', '=', 'auto_hide')
        .where('lead_follow_up_status', '=', 'pending')
        .where('status', 'in', ['queued', 'done'])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(50)
        .execute(),
    ]);

    const c = countsRes.rows[0];
    const views = rules.map(toCommentRuleView);
    return zConversationCommentMcpOverview.parse({
      tainted: true,
      settings,
      counts: {
        activeRules: views.filter((r) => r.enabled && r.approved).length,
        totalRules: views.length,
        autoHidden7d: Number(c?.auto_hidden_7d ?? 0),
        privateReplies7d: Number(c?.private_replies_7d ?? 0),
        pendingPhoneLeads: Number(c?.pending_phone_leads ?? 0),
        pendingSuggestions: Number(pendingSugRes.rows[0]?.n ?? 0),
        optOutCount: Number(optOutRes.rows[0]?.n ?? 0),
      },
      rules: views.map((r) => ({
        id: r.id,
        name: r.name,
        matchMode: r.matchMode,
        keywordCount: r.keywords.length,
        channels: r.channels,
        linkKind: r.linkKind,
        enabled: r.enabled,
        approved: r.approved,
      })),
      pendingPhoneLeads: pendingLeads.map((l) => ({
        logId: l.id,
        conversationId: l.conversation_id,
        detectedAt: new Date(l.created_at).toISOString(),
      })),
    });
  },
});

// ---------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------

export const conversationCommentSettingsSet = defineCommand({
  name: 'kernel.conversation.comment_settings_set',
  input: zConversationCommentSettingsSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationCommentSettings> => {
    const me = requireUser(ctx);
    const existing = await readCommentSettings(ctx);
    const cooldownHours = input.cooldownHours ?? existing.cooldownHours;

    const saved = await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({
        org_id: ctx.orgId,
        comment_auto_hide_phone_enabled: input.autoHidePhoneEnabled,
        comment_auto_dm_enabled: input.autoDmEnabled,
        comment_auto_dm_cooldown_hours: cooldownHours,
        set_by: me,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          comment_auto_hide_phone_enabled: input.autoHidePhoneEnabled,
          comment_auto_dm_enabled: input.autoDmEnabled,
          comment_auto_dm_cooldown_hours: cooldownHours,
          set_by: me,
          updated_at: ctx.now,
        }),
      )
      .returning([
        'comment_auto_hide_phone_enabled',
        'comment_auto_dm_enabled',
        'comment_auto_dm_cooldown_hours',
        'comment_mining_last_week',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      auto_hide_phone_enabled: saved.comment_auto_hide_phone_enabled,
      auto_dm_enabled: saved.comment_auto_dm_enabled,
      cooldown_hours: saved.comment_auto_dm_cooldown_hours,
    });
    return {
      autoHidePhoneEnabled: saved.comment_auto_hide_phone_enabled,
      autoDmEnabled: saved.comment_auto_dm_enabled,
      cooldownHours: saved.comment_auto_dm_cooldown_hours,
      miningLastWeek: saved.comment_mining_last_week,
    };
  },
});

export const conversationCommentRuleCreate = defineCommand({
  name: 'kernel.conversation.comment_rule_create',
  input: zConversationCommentRuleCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationCommentRuleView> => {
    const me = requireUser(ctx);
    const keywords = normalizeCommentKeywords(input.keywords);
    if (keywords.length === 0) {
      throw new DomainError('COMMENT_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    const approveNow = input.approveNow === true;
    const enabled = input.enabled === true;
    if (enabled && !approveNow) {
      throw new DomainError('COMMENT_RULE_APPROVAL_REQUIRED', 409, 'Hãy duyệt nội dung tin nhắn tự động trước khi bật quy tắc');
    }
    if ((approveNow || enabled) && hasUnfilledFaqPlaceholder(input.replyText)) {
      throw new DomainError(
        'COMMENT_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
      );
    }
    const linkKind = input.linkKind ?? null;
    const linkSlug = input.linkSlug ?? null;
    if (linkKind !== null && linkSlug !== null) {
      const validPath = await findValidatedLinkPath(ctx, linkKind, linkSlug);
      if (!validPath) {
        throw new DomainError(
          'COMMENT_LINK_TARGET_INVALID',
          422,
          'Đường dẫn đính kèm không tồn tại hoặc chưa được xuất bản trong tổ chức này',
        );
      }
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:comment_rule:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existing.length >= CONVERSATION_COMMENT_RULES_MAX) {
      throw new DomainError(
        'COMMENT_RULE_LIMIT',
        422,
        `Mỗi tổ chức có tối đa ${CONVERSATION_COMMENT_RULES_MAX} quy tắc nhắn tin tự động từ bình luận`,
      );
    }
    const maxPriority = existing.reduce((max, r) => Math.max(max, r.priority), -1);
    const priority = input.priority ?? Math.min(10000, maxPriority + 1);

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.conversation_comment_rule')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        priority,
        match_mode: input.matchMode,
        keywords,
        reply_text: input.replyText,
        channels: input.channels,
        link_kind: linkKind,
        link_slug: linkSlug,
        enabled: approveNow ? enabled : false,
        approved_at: approveNow ? ctx.now : null,
        approved_by: approveNow ? me : null,
        created_by: me,
        updated_by: me,
      })
      .returning(COMMENT_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toCommentRuleView(inserted as CommentRuleRow);
    ctx.audit({
      rule_id: view.id,
      enabled: view.enabled,
      approved: view.approved,
      match_mode: view.matchMode,
      keyword_count: view.keywords.length,
      channels: view.channels,
      link_kind: view.linkKind,
    });
    return view;
  },
});

export const conversationCommentRuleUpdate = defineCommand({
  name: 'kernel.conversation.comment_rule_update',
  input: zConversationCommentRuleUpdate,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_rule', id: input.id }),
  handler: async (ctx, input): Promise<ConversationCommentRuleView> => {
    const me = requireUser(ctx);
    const existing = (await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_rule')
      .select(COMMENT_RULE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as CommentRuleRow | undefined;
    if (!existing) {
      throw new DomainError('COMMENT_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc bình luận');
    }

    const nextKeywords = input.keywords !== undefined ? normalizeCommentKeywords(input.keywords) : existing.keywords;
    if (nextKeywords.length === 0) {
      throw new DomainError('COMMENT_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    const nextReplyText = input.replyText !== undefined ? input.replyText : existing.reply_text;
    const nextLinkKind = (input.linkKind !== undefined ? input.linkKind : existing.link_kind) as ConversationCommentLinkKind | null;
    const nextLinkSlug = input.linkSlug !== undefined ? input.linkSlug : existing.link_slug;

    if (nextLinkKind !== null && nextLinkSlug !== null) {
      const linkChanged = nextLinkKind !== existing.link_kind || nextLinkSlug !== existing.link_slug;
      if (linkChanged || input.reapprove || input.enabled) {
        const validPath = await findValidatedLinkPath(ctx, nextLinkKind, nextLinkSlug);
        if (!validPath) {
          throw new DomainError(
            'COMMENT_LINK_TARGET_INVALID',
            422,
            'Đường dẫn đính kèm không tồn tại hoặc chưa được xuất bản trong tổ chức này',
          );
        }
      }
    }

    const replyChanged = input.replyText !== undefined && input.replyText !== existing.reply_text;
    const linkChanged = nextLinkKind !== existing.link_kind || nextLinkSlug !== existing.link_slug;
    const requiresReapproval = replyChanged || linkChanged;

    let nextApprovedAt = existing.approved_at;
    let nextApprovedBy = existing.approved_by;
    if (requiresReapproval) {
      if (input.reapprove) {
        if (hasUnfilledFaqPlaceholder(nextReplyText)) {
          throw new DomainError(
            'COMMENT_PLACEHOLDER_UNFILLED',
            422,
            'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
          );
        }
        nextApprovedAt = ctx.now;
        nextApprovedBy = me;
      } else {
        nextApprovedAt = null;
        nextApprovedBy = null;
      }
    } else if (input.reapprove) {
      if (hasUnfilledFaqPlaceholder(nextReplyText)) {
        throw new DomainError(
          'COMMENT_PLACEHOLDER_UNFILLED',
          422,
          'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
        );
      }
      nextApprovedAt = ctx.now;
      nextApprovedBy = me;
    }

    const approvedNow = nextApprovedAt !== null && nextApprovedBy !== null;
    const nextEnabled =
      input.enabled !== undefined ? input.enabled : requiresReapproval && !input.reapprove ? false : existing.enabled;

    if (nextEnabled && !approvedNow) {
      throw new DomainError('COMMENT_RULE_APPROVAL_REQUIRED', 409, 'Hãy duyệt nội dung tin nhắn tự động trước khi bật quy tắc');
    }

    const nextMatchMode: ConversationCommentMatchMode =
      input.matchMode ?? (existing.match_mode === 'exact' ? 'exact' : 'contains');

    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_rule')
      .set({
        name: input.name ?? existing.name,
        priority: input.priority ?? existing.priority,
        match_mode: nextMatchMode,
        keywords: nextKeywords,
        reply_text: nextReplyText,
        channels: input.channels ?? existing.channels,
        link_kind: nextLinkKind,
        link_slug: nextLinkSlug,
        enabled: nextEnabled,
        approved_at: nextApprovedAt,
        approved_by: nextApprovedBy,
        updated_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(COMMENT_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toCommentRuleView(updated as CommentRuleRow);
    ctx.audit({
      rule_id: view.id,
      enabled: view.enabled,
      approved: view.approved,
      keyword_count: view.keywords.length,
      link_kind: view.linkKind,
    });
    return view;
  },
});

export const conversationCommentRuleApprove = defineCommand({
  name: 'kernel.conversation.comment_rule_approve',
  input: zConversationCommentRuleApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_rule', id: input.id }),
  handler: async (ctx, input): Promise<ConversationCommentRuleView> => {
    const me = requireUser(ctx);
    const existing = (await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_rule')
      .select(COMMENT_RULE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as CommentRuleRow | undefined;
    if (!existing) {
      throw new DomainError('COMMENT_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc bình luận');
    }
    if (hasUnfilledFaqPlaceholder(existing.reply_text)) {
      throw new DomainError(
        'COMMENT_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
      );
    }
    if (existing.link_kind && existing.link_slug) {
      const validPath = await findValidatedLinkPath(
        ctx,
        existing.link_kind as ConversationCommentLinkKind,
        existing.link_slug,
      );
      if (!validPath) {
        throw new DomainError(
          'COMMENT_LINK_TARGET_INVALID',
          422,
          'Đường dẫn đính kèm không tồn tại hoặc chưa được xuất bản trong tổ chức này',
        );
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_rule')
      .set({
        approved_at: ctx.now,
        approved_by: me,
        enabled: input.enabled ?? existing.enabled,
        updated_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(COMMENT_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toCommentRuleView(updated as CommentRuleRow);
    ctx.audit({ rule_id: view.id, enabled: view.enabled, approved: true });
    return view;
  },
});

export const conversationCommentRuleDelete = defineCommand({
  name: 'kernel.conversation.comment_rule_delete',
  input: zConversationCommentRuleDelete,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_rule', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const gone = await ctx.trx
      .deleteFrom('ludy_kernel.conversation_comment_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!gone) {
      throw new DomainError('COMMENT_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc bình luận');
    }
    ctx.audit({ rule_id: gone.id });
    return { id: gone.id };
  },
});

// Post-ingest automated phone anti-sniping hide (system-only, R2 external, deterministic).
export const conversationCommentAutoHideEnqueue = defineCommand({
  name: 'kernel.conversation.comment_auto_hide_enqueue',
  input: zConversationCommentAutoCandidate,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation_message', id: input.inboundMessageId }),
  handler: async (
    ctx,
    input,
  ): Promise<{ queued: boolean; reason: string; logId?: string }> => {
    requireSystem(ctx);
    if (!ALLOWED_CHANNEL_SET.has(input.provider)) return { queued: false, reason: 'channel_not_allowed' };
    // Edited comments remain eligible for anti-sniping auto-hide so adding a phone number via edit cannot bypass protection.
    if (input.fromBot || input.isHistorySync || input.removed || input.hiddenOnly) {
      return { queued: false, reason: 'not_eligible_comment' };
    }

    const settings = await readCommentSettings(ctx);
    if (!settings.autoHidePhoneEnabled) return { queued: false, reason: 'disabled' };

    const message = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select([
        'id',
        'conversation_id',
        'channel_connection_id',
        'kind',
        'direction',
        'external_message_id',
        'author_identity_id',
        'body',
        'hidden_at',
        'hide_request',
        'hide_attempt',
        'platform_removed_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.inboundMessageId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !message ||
      message.kind !== 'comment_thread' ||
      message.direction !== 'in' ||
      message.platform_removed_at !== null ||
      !message.external_message_id
    ) {
      return { queued: false, reason: 'message_not_eligible' };
    }

    const phone = detectVietnamesePhoneNumbers(message.body);
    if (!phone.matched) return { queued: false, reason: 'no_phone' };

    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.channel_connection_id)
      .executeTakeFirst();
    if (!connection || connection.status !== 'active' || !ALLOWED_CHANNEL_SET.has(connection.provider)) {
      return { queued: false, reason: 'channel_not_active' };
    }

    if (message.hidden_at !== null || message.hide_request !== null) {
      return { queued: false, reason: 'already_hidden' };
    }

    const logRow = await ctx.trx
      .insertInto('ludy_kernel.conversation_comment_log')
      .values({
        org_id: ctx.orgId,
        action_kind: 'auto_hide',
        comment_external_id: message.external_message_id,
        conversation_id: message.conversation_id,
        comment_message_id: message.id,
        channel_connection_id: message.channel_connection_id,
        identity_id: message.author_identity_id ?? input.identityId ?? null,
        status: 'queued',
        reason_code: 'vn_phone',
        lead_follow_up_status: 'pending',
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'action_kind', 'comment_external_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!logRow) return { queued: false, reason: 'already_processed' };

    const nextAttempt = message.hide_attempt + 1;
    const hideEventId = await ctx.emit(HIDE_QUEUED, {
      conversationId: message.conversation_id,
      messageId: message.id,
      connectionId: message.channel_connection_id,
      hideAttempt: nextAttempt,
    });

    await ctx.trx
      .updateTable('ludy_kernel.conversation_message')
      .set({
        hide_request: 'hide',
        hide_attempt: nextAttempt,
        hide_requested_at: dbClockNow(),
        hide_event_id: hideEventId,
        hide_error_code: null,
        hide_rejected: false,
        hide_call_seq: 0,
        hide_contradicted: false,
        hide_call_started_at: null,
        hide_overlap_attempt: null,
        hide_uncheckable: false,
        hide_recheck_after: null,
        hidden_by: null,
        auto_hidden_reason: 'vn_phone',
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', message.id)
      .execute();

    // PRIVACY: audit records counts and reason code only, NEVER the raw phone number or comment body.
    ctx.audit({
      log_id: logRow.id,
      conversation_id: message.conversation_id,
      message_id: message.id,
      hide_reason: 'vn_phone',
      phone_count: phone.count,
    });
    return { queued: true, reason: 'vn_phone', logId: logRow.id };
  },
});

export interface CommentAutomationCommandOptions {
  publicOrigin?: string | null;
}

// Post-ingest deterministic owner-approved keyword comment-to-DM private reply (system-only, R2 external).
export function buildCommentAutoDmEnqueueCommand(options: CommentAutomationCommandOptions = {}) {
  return defineCommand({
    name: 'kernel.conversation.comment_auto_dm_enqueue',
    input: zConversationCommentAutoCandidate,
    risk: 'R2',
    sideEffect: 'external',
    access: 'system',
    target: (input) => ({ type: 'kernel.conversation_message', id: input.inboundMessageId }),
    handler: async (
      ctx,
      input,
    ): Promise<{ queued: boolean; reason: string; logId?: string; dmConversationId?: string }> => {
      requireSystem(ctx);
      if (!ALLOWED_CHANNEL_SET.has(input.provider)) return { queued: false, reason: 'channel_not_allowed' };
      if (input.fromBot || input.isHistorySync || input.removed || input.edited || input.hiddenOnly) {
        return { queued: false, reason: 'not_eligible_comment' };
      }

      const settings = await readCommentSettings(ctx);
      if (!settings.autoDmEnabled) return { queued: false, reason: 'disabled' };

      const allRuleRows = await listCommentRuleRows(ctx);
      const activeRules = allRuleRows
        .map(toCommentRuleView)
        .filter((r) => r.enabled && r.approved && r.channels.includes(input.provider as ConversationCommentChannel));
      if (activeRules.length === 0) return { queued: false, reason: 'no_active_rules' };

      const initial = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message as m')
        .innerJoin('ludy_kernel.conversation as c', (join) =>
          join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
        )
        .select(['m.conversation_id', 'm.author_identity_id', 'c.identity_id as parent_identity_id'])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.id', '=', input.inboundMessageId)
        .executeTakeFirst();
      if (!initial) return { queued: false, reason: 'message_not_found' };

      // Match conversationReplyPrivately lock order: identity advisory lock -> parent conversation -> comment message.
      const identityPeekId = initial.author_identity_id ?? initial.parent_identity_id;
      if (identityPeekId) await lockCommentIdentityId(ctx, identityPeekId);

      const parentConv = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'channel_connection_id', 'external_post_id', 'identity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', initial.conversation_id)
        .forUpdate()
        .executeTakeFirst();
      if (!parentConv) return { queued: false, reason: 'conversation_not_found' };

      const comment = await ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select([
          'id',
          'conversation_id',
          'channel_connection_id',
          'kind',
          'direction',
          'external_message_id',
          'author_identity_id',
          'body',
          'sent_at',
          'platform_removed_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.inboundMessageId)
        .where('conversation_id', '=', parentConv.id)
        .forUpdate()
        .executeTakeFirst();
      if (
        !comment ||
        comment.kind !== 'comment_thread' ||
        comment.direction !== 'in' ||
        comment.platform_removed_at !== null ||
        !comment.external_message_id
      ) {
        return { queued: false, reason: 'message_not_eligible' };
      }
      if (
        input.expectedBodySha256 &&
        createHash('sha256').update(comment.body).digest('hex') !== input.expectedBodySha256
      ) {
        return { queued: false, reason: 'edited_comment' };
      }

      const identityId = comment.author_identity_id ?? parentConv.identity_id;
      if (identityId !== identityPeekId) {
        throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
      }

      const matched = matchCommentRule(activeRules, comment.body, input.provider);
      if (!matched) return { queued: false, reason: 'no_match' };

      const recordSkip = async (reasonCode: string): Promise<{ queued: false; reason: string }> => {
        await ctx.trx
          .insertInto('ludy_kernel.conversation_comment_log')
          .values({
            org_id: ctx.orgId,
            action_kind: 'private_reply',
            comment_external_id: comment.external_message_id!,
            conversation_id: parentConv.id,
            comment_message_id: comment.id,
            channel_connection_id: comment.channel_connection_id,
            identity_id: identityId,
            rule_id: matched.rule.id,
            status: 'skipped',
            reason_code: reasonCode,
            matched_keyword: matched.matchedKeyword,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'action_kind', 'comment_external_id']).doNothing())
          .execute();
        return { queued: false, reason: reasonCode };
      };

      const connection = await ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select(['id', 'provider', 'status', 'scopes'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', comment.channel_connection_id)
        .executeTakeFirst();
      if (!connection || connection.status !== 'active' || !ALLOWED_CHANNEL_SET.has(connection.provider)) {
        return recordSkip('channel_not_active');
      }
      if (connection.provider === 'facebook_page' && !connection.scopes.includes('pages_messaging')) {
        return recordSkip('channel_scope_missing');
      }
      if (connection.provider === 'instagram' && !connection.scopes.includes('instagram_manage_messages')) {
        return recordSkip('channel_scope_missing');
      }

      if (ctx.now.getTime() - comment.sent_at.getTime() > PRIVATE_REPLY_WINDOW_MS) {
        return recordSkip('window_closed');
      }

      if (!identityId) return recordSkip('no_recipient');
      const identity = await ctx.trx
        .selectFrom('ludy_kernel.conversation_identity')
        .select(['id', 'external_user_id', 'erased_at', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', identityId)
        .executeTakeFirst();
      // Fail-closed on erased or missing identity.
      if (!identity || identity.erased_at !== null || !identity.external_user_id) {
        return recordSkip('contact_erased');
      }
      // Fail-closed when Meta omitted commenter from.id and the adapter synthesized a per-thread fallback (`commenter:<threadId>`):
      // STOP opt-outs are hashed under the real PSID/IGSID and cooldown cannot track a per-thread synthetic ID.
      if (identity.external_user_id.startsWith('commenter:')) {
        return recordSkip('no_recipient');
      }

      // Fail-closed opt-out check via deployment-keyed hash ledger (including linked DM/party identities on the channel).
      const optedOut = await isCommentContactOptedOut(ctx, {
        channelConnectionId: connection.id,
        externalUserId: identity.external_user_id,
        identityId: identity.id,
        partyId: identity.party_id,
      });
      if (optedOut) {
        return recordSkip('opted_out');
      }

      // Per-contact cooldown check (default 24h, configurable 1..168h).
      const cooldownCutoff = new Date(ctx.now.getTime() - settings.cooldownHours * HOUR_MS);
      const recentDm = await ctx.trx
        .selectFrom('ludy_kernel.conversation_comment_log')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('identity_id', '=', identityId)
        .where('action_kind', '=', 'private_reply')
        .where('status', 'in', ['queued', 'done'])
        .where('created_at', '>', cooldownCutoff)
        .limit(1)
        .executeTakeFirst();
      if (recentDm) {
        return recordSkip('cooldown_active');
      }

      // Upsert or lock the Meta 1-private-reply-per-comment direct thread (`private:<commentId>`).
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
      const privateReplyDeadline = new Date(comment.sent_at.getTime() + PRIVATE_REPLY_WINDOW_MS);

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
          party_id: linked?.party_id ?? identity.party_id ?? null,
          party_linked_by: linked?.party_linked_by ?? null,
          reply_window_until: privateReplyDeadline,
          status: 'pending',
          assignee_user_id: null,
          assignment_manual: false,
          opened_at: ctx.now,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'channel_connection_id', 'kind', 'external_thread_id']).doNothing())
        .execute();

      const directConv = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'last_seq'])
        .where('org_id', '=', ctx.orgId)
        .where('channel_connection_id', '=', connection.id)
        .where('kind', '=', 'direct')
        .where('external_thread_id', '=', externalThreadId)
        .forUpdate()
        .executeTakeFirstOrThrow();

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
        return recordSkip('already_replied');
      }

      // Live re-validation of optional same-org link target before attaching to DM body.
      const linkPath = await findValidatedLinkPath(ctx, matched.rule.linkKind, matched.rule.linkSlug);
      const linkUrl = publicLinkUrlOf(linkPath, options.publicOrigin);
      const replyBody = composeCommentPrivateReplyText(matched.rule.replyText, linkUrl, connection.provider);

      const logRow = await ctx.trx
        .insertInto('ludy_kernel.conversation_comment_log')
        .values({
          org_id: ctx.orgId,
          action_kind: 'private_reply',
          comment_external_id: comment.external_message_id,
          conversation_id: parentConv.id,
          comment_message_id: comment.id,
          channel_connection_id: connection.id,
          identity_id: identityId,
          rule_id: matched.rule.id,
          dm_conversation_id: directConv.id,
          status: 'queued',
          reason_code: 'matched',
          matched_keyword: matched.matchedKeyword,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'action_kind', 'comment_external_id']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!logRow) {
        return { queued: false, reason: 'already_processed' };
      }

      const nextSeq = directConv.last_seq + 1;
      const insertedMsg = await ctx.trx
        .insertInto('ludy_kernel.conversation_message')
        .values({
          org_id: ctx.orgId,
          conversation_id: directConv.id,
          channel_connection_id: connection.id,
          kind: 'direct',
          seq: nextSeq,
          direction: 'out',
          sent_at: ctx.now,
          received_at: ctx.now,
          author_kind: 'system',
          author_user_id: null,
          body: replyBody,
          send_state: 'queued',
          send_attempt: 1,
          tainted: false,
          sender_verified: true,
          is_auto_reply: true,
          auto_reply_kind: 'comment_keyword',
          // conversation_message.auto_reply_rule_id references conversation_faq_rule; comment rules are linked via conversation_comment_log.rule_id.
          auto_reply_rule_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await ctx.trx
        .updateTable('ludy_kernel.conversation')
        .set({
          last_seq: nextSeq,
          last_message_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', directConv.id)
        .execute();

      await ctx.trx
        .updateTable('ludy_kernel.conversation_comment_log')
        .set({ dm_message_id: insertedMsg.id, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', logRow.id)
        .execute();

      await ctx.emit(REPLY_QUEUED, {
        conversationId: directConv.id,
        messageId: insertedMsg.id,
        connectionId: connection.id,
      });

      ctx.audit({
        log_id: logRow.id,
        conversation_id: parentConv.id,
        dm_conversation_id: directConv.id,
        dm_message_id: insertedMsg.id,
        rule_id: matched.rule.id,
        matched_keyword: matched.matchedKeyword,
        has_link: linkUrl !== null,
      });
      return {
        queued: true,
        reason: 'matched',
        logId: logRow.id,
        dmConversationId: directConv.id,
      };
    },
  });
}
export const conversationCommentAutoDmEnqueue = buildCommentAutoDmEnqueueCommand();

async function recordCommentOptOutInTx(
  ctx: CommandContext,
  input: z.infer<typeof zConversationCommentOptOutRecord>,
  recordedBy: string | null,
): Promise<{ recorded: boolean }> {
  const conn = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['id', 'provider'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.channelConnectionId)
    .executeTakeFirst();
  if (!conn || !ALLOWED_CHANNEL_SET.has(conn.provider)) {
    throw new DomainError('CHANNEL_NOT_SUPPORTED', 409, 'Kênh này không hỗ trợ danh sách chặn bình luận sang DM');
  }
  const hashInput = commentOptOutHashInput(ctx.orgId, input.channelConnectionId, input.externalUserId);
  let resolvedIdentityId = input.identityId ?? null;
  if (!resolvedIdentityId) {
    const matchedIdentity = await ctx.trx
      .selectFrom('ludy_kernel.conversation_identity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', conn.provider)
      .where('external_user_id', '=', input.externalUserId)
      .where('erased_at', 'is', null)
      .limit(1)
      .executeTakeFirst();
    resolvedIdentityId = matchedIdentity?.id ?? null;
  }
  const res = await sql<{ id: string }>`
    INSERT INTO ludy_kernel.conversation_comment_opt_out (
      org_id, channel_connection_id, external_user_id_hash, identity_id, reason, recorded_by, recorded_at
    )
    VALUES (
      ${ctx.orgId}::uuid,
      ${input.channelConnectionId}::uuid,
      ludy_kernel.mail_address_hash(${hashInput}),
      ${resolvedIdentityId}::uuid,
      ${input.reason},
      ${recordedBy}::uuid,
      ${ctx.now}
    )
    ON CONFLICT (org_id, channel_connection_id, external_user_id_hash) DO NOTHING
    RETURNING id`.execute(ctx.trx);

  const recorded = res.rows.length > 0;
  let optOutKind: ConversationCommentOptOutReason = 'manual';
  if (input.reason === 'stop_request') optOutKind = 'stop_request';
  else if (input.reason === 'recipient_unavailable') optOutKind = 'recipient_unavailable';
  ctx.audit({
    channel_connection_id: input.channelConnectionId,
    opt_out_reason: optOutKind,
    recorded,
  });
  return { recorded };
}

export const conversationCommentOptOutRecord = defineCommand({
  name: 'kernel.conversation.comment_opt_out_record',
  input: zConversationCommentOptOutRecord,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    const me = requireUser(ctx);
    return recordCommentOptOutInTx(ctx, input, me);
  },
});

export const conversationCommentOptOutRecordSystem = defineCommand({
  name: 'kernel.conversation.comment_opt_out_record_system',
  input: zConversationCommentOptOutRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    requireSystem(ctx);
    return recordCommentOptOutInTx(ctx, input, null);
  },
});

export const conversationCommentOptOutRemove = defineCommand({
  name: 'kernel.conversation.comment_opt_out_remove',
  input: zConversationCommentOptOutRemove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_opt_out', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const gone = await ctx.trx
      .deleteFrom('ludy_kernel.conversation_comment_opt_out')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!gone) {
      throw new DomainError('COMMENT_OPT_OUT_NOT_FOUND', 404, 'Không tìm thấy mục chặn gửi DM');
    }
    ctx.audit({ opt_out_id: gone.id });
    return { id: gone.id };
  },
});

export const conversationCommentLeadDecide = defineCommand({
  name: 'kernel.conversation.comment_lead_decide',
  input: zConversationCommentLeadDecide,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_log', id: input.logId }),
  handler: async (ctx, input): Promise<{ logId: string; status: 'followed_up' | 'dismissed' }> => {
    const me = requireUser(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_log')
      .set({
        lead_follow_up_status: input.status,
        decided_by: me,
        decided_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.logId)
      .where('action_kind', '=', 'auto_hide')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('COMMENT_LEAD_NOT_FOUND', 404, 'Không tìm thấy khách để lại SĐT cần xử lý');
    }
    ctx.audit({ log_id: updated.id, lead_status: input.status });
    return { logId: updated.id, status: input.status };
  },
});

export const conversationCommentSuggestionsStore = defineCommand({
  name: 'kernel.conversation.comment_suggestions_store',
  input: zConversationCommentSuggestionsStoreInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    return storeCommentSuggestionsInTx(ctx, input);
  },
});

export const conversationCommentSuggestionsStoreSystem = defineCommand({
  name: 'kernel.conversation.comment_suggestions_store_system',
  input: zConversationCommentSuggestionsStoreInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    return storeCommentSuggestionsInTx(ctx, input);
  },
});

export const conversationCommentSuggestionApprove = defineCommand({
  name: 'kernel.conversation.comment_suggestion_approve',
  input: zConversationCommentSuggestionApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_suggestion', id: input.id }),
  handler: async (
    ctx,
    input,
  ): Promise<ConversationCommentRuleView> => {
    const me = requireUser(ctx);
    const suggestion = (await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_suggestion')
      .select(COMMENT_SUGGESTION_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as CommentSuggestionRow | undefined;
    if (!suggestion) {
      throw new DomainError('COMMENT_SUGGESTION_NOT_FOUND', 404, 'Không tìm thấy gợi ý quy tắc bình luận');
    }
    if (suggestion.status !== 'pending') {
      throw new DomainError('COMMENT_SUGGESTION_DECIDED', 409, 'Gợi ý này đã được xử lý trước đó');
    }

    const keywords = normalizeCommentKeywords(input.keywords ?? suggestion.keywords);
    if (keywords.length === 0) {
      throw new DomainError('COMMENT_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    const replyText = (input.replyText ?? suggestion.draft_reply_text).trim();
    if (replyText === '' || hasUnfilledFaqPlaceholder(replyText)) {
      throw new DomainError(
        'COMMENT_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt gợi ý',
      );
    }

    const linkKind = input.linkKind ?? null;
    const linkSlug = input.linkSlug ?? null;
    if (linkKind !== null && linkSlug !== null) {
      const validPath = await findValidatedLinkPath(ctx, linkKind, linkSlug);
      if (!validPath) {
        throw new DomainError(
          'COMMENT_LINK_TARGET_INVALID',
          422,
          'Đường dẫn đính kèm không tồn tại hoặc chưa được xuất bản trong tổ chức này',
        );
      }
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:comment_rule:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const existingRules = await ctx.trx
      .selectFrom('ludy_kernel.conversation_comment_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existingRules.length >= CONVERSATION_COMMENT_RULES_MAX) {
      throw new DomainError(
        'COMMENT_RULE_LIMIT',
        422,
        `Mỗi tổ chức có tối đa ${CONVERSATION_COMMENT_RULES_MAX} quy tắc nhắn tin tự động từ bình luận`,
      );
    }
    const maxPriority = existingRules.reduce((max, r) => Math.max(max, r.priority), -1);

    const ruleRow = (await ctx.trx
      .insertInto('ludy_kernel.conversation_comment_rule')
      .values({
        org_id: ctx.orgId,
        name: (input.name ?? suggestion.title).trim().slice(0, CONVERSATION_COMMENT_NAME_MAX),
        priority: Math.min(10000, maxPriority + 1),
        match_mode: input.matchMode ?? (suggestion.match_mode === 'exact' ? 'exact' : 'contains'),
        keywords,
        reply_text: replyText,
        channels: input.channels ?? suggestion.channels,
        link_kind: linkKind,
        link_slug: linkSlug,
        enabled: input.enabled,
        approved_at: ctx.now,
        approved_by: me,
        created_by: me,
        updated_by: me,
      })
      .returning(COMMENT_RULE_COLUMNS)
      .executeTakeFirstOrThrow()) as CommentRuleRow;

    const updatedSug = (await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_suggestion')
      .set({
        status: 'approved',
        approved_rule_id: ruleRow.id,
        decided_by: me,
        decided_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', suggestion.id)
      .returning(COMMENT_SUGGESTION_COLUMNS)
      .executeTakeFirstOrThrow()) as CommentSuggestionRow;

    const ruleView = toCommentRuleView(ruleRow);
    ctx.audit({
      suggestion_id: updatedSug.id,
      rule_id: ruleView.id,
      enabled: ruleView.enabled,
    });
    return ruleView;
  },
});

export const conversationCommentSuggestionDismiss = defineCommand({
  name: 'kernel.conversation.comment_suggestion_dismiss',
  input: zConversationCommentSuggestionDismiss,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_comment_suggestion', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const me = requireUser(ctx);
    const updated = (await ctx.trx
      .updateTable('ludy_kernel.conversation_comment_suggestion')
      .set({
        status: 'dismissed',
        decided_by: me,
        decided_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .where('status', '=', 'pending')
      .returning(COMMENT_SUGGESTION_COLUMNS)
      .executeTakeFirst()) as CommentSuggestionRow | undefined;
    if (!updated) {
      throw new DomainError('COMMENT_SUGGESTION_NOT_FOUND', 404, 'Không tìm thấy gợi ý quy tắc đang chờ duyệt');
    }
    ctx.audit({ suggestion_id: updated.id });
    return { id: updated.id };
  },
});

export function buildConversationCommentCommands(options: CommentAutomationCommandOptions = {}) {
  return [
    conversationCommentSettingsSet,
    conversationCommentRuleCreate,
    conversationCommentRuleUpdate,
    conversationCommentRuleApprove,
    conversationCommentRuleDelete,
    conversationCommentAutoHideEnqueue,
    options.publicOrigin !== undefined ? buildCommentAutoDmEnqueueCommand(options) : conversationCommentAutoDmEnqueue,
    conversationCommentOptOutRecord,
    conversationCommentOptOutRecordSystem,
    conversationCommentOptOutRemove,
    conversationCommentLeadDecide,
    conversationCommentSuggestionsStore,
    conversationCommentSuggestionsStoreSystem,
    conversationCommentSuggestionApprove,
    conversationCommentSuggestionDismiss,
  ];
}

export const conversationCommentCommands = buildConversationCommentCommands();

export const conversationCommentQueries = [
  conversationCommentSettings,
  conversationCommentRules,
  conversationCommentLinkTargets,
  conversationCommentLogs,
  conversationCommentOptOuts,
  conversationCommentTestMatch,
  conversationCommentSuggestions,
  conversationCommentMineCandidates,
  conversationCommentMineCandidatesSystem,
  conversationCommentAiGate,
  conversationCommentAiGateSystem,
  mcpCommentAutomation,
];
