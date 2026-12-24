// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic owner-approved fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306, Wave E4).
// CRITICAL SAFETY INVARIANT: Auto-replies send ONLY exact, deterministic, owner-approved fixed text.
// AI free-text auto-send is NEVER permitted; Uy/Dy mining only creates tainted suggestions for explicit human approval.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CONVERSATION_FAQ_ALLOWED_CHANNELS,
  CONVERSATION_FAQ_COOLDOWN_DEFAULT_MINUTES,
  CONVERSATION_FAQ_HUMAN_SILENCE_DEFAULT_MINUTES,
  CONVERSATION_FAQ_KEYWORDS_MAX,
  CONVERSATION_FAQ_KEYWORD_MAX,
  CONVERSATION_FAQ_NAME_MAX,
  CONVERSATION_FAQ_RULES_MAX,
  CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX,
  CONVERSATION_FAQ_SUGGESTIONS_MAX,
  zConversationFaqMineInput,
  zConversationFaqReplyEnqueue,
  zConversationFaqRuleApprove,
  zConversationFaqRuleCreate,
  zConversationFaqRuleDelete,
  zConversationFaqRuleUpdate,
  zConversationFaqSettingsSet,
  zConversationFaqSuggestionApprove,
  zConversationFaqSuggestionDismiss,
  zConversationFaqSuggestionsStoreInput,
  zConversationFaqTestMatchInput,
  type ConversationFaqChannel,
  type ConversationFaqMatchMode,
  type ConversationFaqMineCandidatesOutput,
  type ConversationFaqMineCluster,
  type ConversationFaqRuleList,
  type ConversationFaqRuleView,
  type ConversationFaqSettings,
  type ConversationFaqSuggestionCoworker,
  type ConversationFaqSuggestionList,
  type ConversationFaqSuggestionSource,
  type ConversationFaqSuggestionStatus,
  type ConversationFaqSuggestionView,
  type ConversationFaqTemplateKey,
  type ConversationFaqTestMatchResult,
} from '@ludy/kernel-contract';
import {
  defineCommand,
  defineQuery,
  DomainError,
  sha256Hex,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { AWAY_REPLY_STALE_MS, AWAY_REPLY_WINDOW_HOURS, VIETNAM_TIMEZONE } from './conversations-away-reply.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const ALLOWED_CHANNEL_SET: ReadonlySet<string> = new Set(CONVERSATION_FAQ_ALLOWED_CHANNELS);
const REPLY_QUEUED = 'kernel.conversation.reply_queued';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MINING_MESSAGE_SCAN_LIMIT = 1_500;
const MINING_MAX_CLUSTERS = 8;
const MINING_MIN_DISTINCT_CONVERSATIONS = 2;

const requireUser = (ctx: Pick<CommandContext, 'actor'>): string => {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
};

const requireSystem = (ctx: Pick<CommandContext, 'actor'>): void => {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
  }
};

// ---------------------------------------------------------------------------------------------------------------------
// Pure deterministic Vietnamese/ASCII normalization & linear-time ReDoS-free FAQ matching
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Normalizes customer text and FAQ keywords for deterministic Vietnamese diacritic-insensitive matching.
 * Strictly linear time O(n), bounded to 10,000 characters, zero nested regex quantifiers (ReDoS-free).
 */
export function normalizeFaqText(value: string): string {
  const folded = value
    .slice(0, 10_000)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/đ/g, 'd');
  return folded.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function normalizeFaqKeywords(keywords: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of keywords) {
    const trimmed = raw.trim().slice(0, CONVERSATION_FAQ_KEYWORD_MAX);
    const norm = normalizeFaqText(trimmed);
    if (norm === '' || seen.has(norm)) continue;
    seen.add(norm);
    out.push(trimmed);
    if (out.length >= CONVERSATION_FAQ_KEYWORDS_MAX) break;
  }
  return out;
}

export interface FaqRuleCandidate {
  readonly id: string;
  readonly name: string;
  readonly priority: number;
  readonly matchMode: ConversationFaqMatchMode;
  readonly keywords: readonly string[];
  readonly replyText: string;
  readonly channels: readonly ConversationFaqChannel[];
  readonly enabled: boolean;
  readonly approved: boolean;
  readonly approvedAt: string | null;
  readonly approvedBy: string | null;
}

export interface FaqRuleMatch {
  readonly rule: FaqRuleCandidate;
  readonly matchedKeyword: string;
}

/**
 * Evaluates pre-ordered FAQ rules (priority ASC, created_at ASC, id ASC) against a customer message.
 * - 'exact': normalized whole message equals normalized keyword/phrase.
 * - 'contains': normalized word-boundary phrase match inside normalized message (prevents false positives like 'gia' matching 'giao hang').
 */
export function matchFaqRule(
  rules: readonly FaqRuleCandidate[],
  messageText: string,
  channel?: string,
): FaqRuleMatch | null {
  const textNorm = normalizeFaqText(messageText);
  if (textNorm === '') return null;
  const paddedText = ` ${textNorm} `;
  for (const rule of rules) {
    if (channel !== undefined && !rule.channels.includes(channel as ConversationFaqChannel)) continue;
    for (const kw of rule.keywords) {
      const kwNorm = normalizeFaqText(kw);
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

export type FaqReplySkipReason =
  | 'disabled'
  | 'not_inbound'
  | 'not_direct'
  | 'from_bot'
  | 'history_sync'
  | 'not_new_message'
  | 'channel_not_allowed'
  | 'window_closed'
  | 'stale_message'
  | 'human_replied_recently'
  | 'global_cooldown'
  | 'no_match'
  | 'rule_cooldown_24h';

export interface FaqReplyGateInput {
  readonly settings: Pick<ConversationFaqSettings, 'enabled' | 'cooldownMinutes' | 'humanSilenceMinutes'>;
  readonly rules: readonly FaqRuleCandidate[];
  readonly provider: string;
  readonly conversationKind: string;
  readonly direction: 'in' | 'out';
  readonly fromBot: boolean;
  readonly isHistorySync: boolean;
  readonly messageSentAt: Date;
  readonly messageBody: string;
  readonly removed: boolean;
  readonly edited: boolean;
  readonly hiddenOnly: boolean;
  readonly predatesResolution: boolean;
  readonly replyWindowClosed: boolean;
  readonly replyWindowUntil: Date | null;
  readonly lastInboundAt: Date | null;
  readonly lastHumanReplyAt: Date | null;
  readonly lastAnyFaqHitAt: Date | null;
  readonly recentRuleIds24h: ReadonlySet<string>;
  readonly now: Date;
}

export type FaqReplyGateDecision =
  | {
      readonly send: true;
      readonly ruleId: string;
      readonly ruleName: string;
      readonly matchedKeyword: string;
      readonly text: string;
    }
  | {
      readonly send: false;
      readonly reason: FaqReplySkipReason;
    };

/**
 * Pure deterministic anti-loop & policy gate for fixed owner-approved FAQ auto-replies.
 * Mirrors and extends #6830 away auto-reply guards: Messenger 24h standard window only (never HUMAN_AGENT),
 * Zalo OA 48h window, WhatsApp excluded, human-reply suppression, global cooldown, and per-rule 24h cap.
 */
export function evaluateFaqReplyGate(input: FaqReplyGateInput): FaqReplyGateDecision {
  if (!input.settings.enabled) return { send: false, reason: 'disabled' };
  if (input.direction !== 'in') return { send: false, reason: 'not_inbound' };
  if (input.conversationKind !== 'direct') return { send: false, reason: 'not_direct' };
  if (input.fromBot) return { send: false, reason: 'from_bot' };
  if (input.isHistorySync) return { send: false, reason: 'history_sync' };
  if (input.removed || input.edited || input.hiddenOnly || input.predatesResolution) {
    return { send: false, reason: 'not_new_message' };
  }
  if (!ALLOWED_CHANNEL_SET.has(input.provider)) {
    return { send: false, reason: 'channel_not_allowed' };
  }
  const channel = input.provider as ConversationFaqChannel;
  const maxWindowMs = AWAY_REPLY_WINDOW_HOURS[channel] * HOUR_MS;
  const nowMs = input.now.getTime();
  if (input.replyWindowClosed || input.replyWindowUntil === null || input.lastInboundAt === null) {
    return { send: false, reason: 'window_closed' };
  }
  const effectiveWindowEndMs = Math.min(input.replyWindowUntil.getTime(), input.lastInboundAt.getTime() + maxWindowMs);
  if (effectiveWindowEndMs <= nowMs) {
    return { send: false, reason: 'window_closed' };
  }
  if (nowMs - input.messageSentAt.getTime() > AWAY_REPLY_STALE_MS) {
    return { send: false, reason: 'stale_message' };
  }
  if (
    input.lastHumanReplyAt !== null &&
    nowMs - input.lastHumanReplyAt.getTime() < input.settings.humanSilenceMinutes * 60_000
  ) {
    return { send: false, reason: 'human_replied_recently' };
  }
  if (
    input.lastAnyFaqHitAt !== null &&
    nowMs - input.lastAnyFaqHitAt.getTime() < input.settings.cooldownMinutes * 60_000
  ) {
    return { send: false, reason: 'global_cooldown' };
  }

  const activeApprovedRules = input.rules.filter(
    (r) =>
      r.enabled &&
      r.approved &&
      r.approvedAt !== null &&
      r.approvedBy !== null &&
      r.replyText.trim() !== '' &&
      r.channels.includes(channel),
  );
  if (activeApprovedRules.length === 0) return { send: false, reason: 'no_match' };

  const matched = matchFaqRule(activeApprovedRules, input.messageBody, channel);
  if (!matched) return { send: false, reason: 'no_match' };
  if (input.recentRuleIds24h.has(matched.rule.id)) {
    return { send: false, reason: 'rule_cooldown_24h' };
  }

  return {
    send: true,
    ruleId: matched.rule.id,
    ruleName: matched.rule.name,
    matchedKeyword: matched.matchedKeyword,
    text: matched.rule.replyText.trim(),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure PII scrubbing & deterministic weekly repeated-question clustering (100% AI-off parity)
// ---------------------------------------------------------------------------------------------------------------------

const FAQ_PLACEHOLDER_RE = /\[[^\]\n]{2,120}\]/;

export function hasUnfilledFaqPlaceholder(text: string): boolean {
  return FAQ_PLACEHOLDER_RE.test(text);
}

const FAQ_MINING_STOP_WORDS: ReadonlySet<string> = new Set([
  'a', 'ad', 'admin', 'ah', 'ak', 'al', 'alo', 'anh', 'ban', 'ben', 'cac', 'cai', 'can', 'chao', 'chi',
  'cho', 'co', 'con', 'cua', 'da', 'dang', 'day', 'de', 'di', 'do', 'duoc', 'e', 'em', 'gi', 'gui',
  'hello', 'hey', 'hi', 'hoi', 'is', 'khong', 'ko', 'k', 'la', 'lam', 'len', 'luon', 'ma', 'minh',
  'muon', 'nay', 'ne', 'ngay', 'nguoi', 'nha', 'nhe', 'nho', 'noi', 'oi', 'ok', 'page', 'please',
  'qua', 'ra', 'roi', 'sao', 'shop', 'sp', 'the', 'thi', 'to', 'toi', 'tu', 'va', 'vay', 've', 'voi',
  'vui', 'long', 'xin', 'xuong', 'you', 'your', 'for', 'and', 'with', 'how', 'much', 'what', 'when',
]);

const SCRUB_MARKER_RE = /\[(?:LINK|EMAIL|MA|SDT|DIA_CHI|KHACH)\]/g;

/**
 * Strips URLs, email addresses, phone/account digit runs, order codes, street addresses, and named
 * honorific phrases before clustering or optional AI refinement.
 * Strictly linear patterns with bounded input length (500 chars) so no PII leaves or enters the miner.
 * Uses explicit non-ASCII-safe boundaries and case-sensitive prefix lists so ordinary unaccented
 * Vietnamese questions (e.g. "tinh phi ship", "quan ao size") are never falsely redacted.
 */
export function scrubFaqMiningText(raw: string): string {
  const bounded = raw.slice(0, 500);
  const scrubbed = bounded
    .replace(/https?:\/\/\S+/gi, '[LINK]')
    .replace(/(^|[\s,.;:!?()[\]"'/-])www\.\S+/gi, '$1[LINK]')
    .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,24}/g, '[EMAIL]')
    .replace(/#[A-Za-z0-9_-]{3,32}/g, '[MA]')
    .replace(/\+?\d(?:[\s.-]?\d){6,15}/g, '[SDT]')
    // Strip street numbers + road/alley tokens (accented or unaccented) or 2+ capitalized street words.
    .replace(
      /(^|[\s,.;:!?()[\]"'/-])(?:(?:số|Số|so|So)\s+)?\d{1,5}[A-Za-z]?(?:\/\d{1,4})?\s+(?:(?:đường|Đường|duong|Duong|phố|Phố|pho|Pho|ngõ|Ngõ|ngo|Ngo|hẻm|Hẻm|hem|Hem)\s+\p{L}{2,20}(?:\s+\p{L}{1,20}){0,3}|\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){1,3})/gu,
      '$1[DIA_CHI]',
    )
    // Strip administrative district/ward/city tokens case-sensitively so "tinh phi ship" / "quan ao size" stay intact.
    .replace(
      /(^|[\s,.;:!?()[\]"'/-])(?:(?:Quận|quận|Phường|phường|Huyện|huyện|Thành phố|thành phố|Tỉnh|tỉnh)\s+(?:\d{1,2}|\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){0,2})|(?:TP\.|Q\.|P\.|H\.)\s*(?:\d{1,2}|\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){0,2}))/gu,
      '$1[DIA_CHI]',
    )
    // Strip personal names following common Vietnamese honorifics with Unicode-safe boundaries (e.g. "ông Nam", "chị Lan").
    .replace(
      /(^|[\s,.;:!?()[\]"'/-])(?:anh|Anh|chị|Chị|chi|Chi|cô|Cô|chú|Chú|bác|Bác|ông|Ông|bà|Bà|bạn|Bạn|khách|Khách)\s+\p{Lu}\p{L}*(?:\s+\p{Lu}\p{L}*){0,2}/gu,
      '$1[KHACH]',
    )
    // Strip explicit self-introduced names even in lowercase (e.g. "mình tên lan", "em tên là minh").
    .replace(
      /(^|[\s,.;:!?()[\]"'/-])(mình|Mình|minh|Minh|em|Em|anh|Anh|chị|Chị|chi|Chi|tôi|Tôi|toi|Toi)\s+(?:tên|Tên|ten|Ten)\s+(?:(?:là|la)\s+)?\p{L}{2,20}/gu,
      '$1$2 tên [KHACH]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.slice(0, 280);
}

/** Computes the ISO-8601 week key (YYYY-Www) in Vietnam time (Asia/Ho_Chi_Minh). */
export function vietnamIsoWeekKey(now: Date): string {
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: VIETNAM_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const [yStr, mStr, dStr] = dateStr.split('-');
  const utc = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr)));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export interface FaqMiningInboundSample {
  readonly messageId?: string;
  readonly conversationId: string;
  readonly provider: string;
  readonly body: string;
}

/**
 * Deterministically clusters repeated customer questions from resolved direct conversations (zero model calls).
 * Groups by shared contiguous non-stop-word bigrams so minor wording variations merge naturally and every
 * proposed keyword is a contiguous phrase verified to match its source sample questions.
 * Deduplicates per conversation so one customer repeating a message does not inflate the cluster count.
 * Filters excludedClusterKeys (pending + recently dismissed) BEFORE ranking and slicing to top clusters.
 */
export function clusterRepeatedQuestions(
  samples: readonly FaqMiningInboundSample[],
  existingNormalizedKeywords: ReadonlySet<string>,
  excludedClusterKeys: ReadonlySet<string> = new Set(),
): ConversationFaqMineCluster[] {
  interface Bucket {
    readonly key: string;
    readonly phrase: string;
    readonly conversations: Set<string>;
    readonly sampleQuestions: string[];
    readonly sampleConversationIds: string[];
    readonly sampleMessages: Array<{ id: string; bodySha256: string }>;
    readonly seenSamples: Set<string>;
    readonly extraPhrases: Map<string, number>;
    facebookCount: number;
    zaloCount: number;
  }

  const buckets = new Map<string, Bucket>();
  const seenConvMsg = new Set<string>();

  for (const sample of samples) {
    const scrubbed = scrubFaqMiningText(sample.body);
    if (scrubbed.length < 6) continue;
    const norm = normalizeFaqText(scrubbed);
    if (norm.length < 6) continue;
    const convKey = `${sample.conversationId}:${norm}`;
    if (seenConvMsg.has(convKey)) continue;
    seenConvMsg.add(convKey);

    // Skip questions already covered by an existing FAQ rule keyword.
    const padded = ` ${norm} `;
    let alreadyCovered = false;
    for (const existingKw of existingNormalizedKeywords) {
      if (existingKw !== '' && (norm === existingKw || padded.includes(` ${existingKw} `))) {
        alreadyCovered = true;
        break;
      }
    }
    if (alreadyCovered) continue;

    // Split around scrub markers BEFORE normalizing so scrubbed PII markers never become keywords
    // and words separated by a redacted token, number, or 1-char token are never falsely joined.
    const isEligibleWord = (w: string): boolean =>
      w.length >= 2 && !/^\d+$/.test(w) && !FAQ_MINING_STOP_WORDS.has(w);

    const bigrams = new Set<string>();
    const trigrams = new Set<string>();
    for (const seg of scrubbed.split(SCRUB_MARKER_RE)) {
      const segNorm = normalizeFaqText(seg);
      if (segNorm.length < 4) continue;
      const rawWords = segNorm.split(' ');
      if (rawWords.length < 2) continue;
      for (let i = 0; i < rawWords.length - 1; i += 1) {
        const w1 = rawWords[i]!;
        const w2 = rawWords[i + 1]!;
        if (!isEligibleWord(w1) || !isEligibleWord(w2)) continue;
        if (w1 === w2) continue;
        bigrams.add(`${w1} ${w2}`);
        if (i + 2 < rawWords.length) {
          const w3 = rawWords[i + 2]!;
          if (isEligibleWord(w3) && w3 !== w2) {
            trigrams.add(`${w1} ${w2} ${w3}`);
          }
        }
      }
    }
    if (bigrams.size === 0) continue;

    for (const bigram of bigrams) {
      const clusterKey = bigram.replace(/\s+/g, '-').slice(0, 120);
      if (clusterKey.length < 4 || excludedClusterKeys.has(clusterKey)) continue;

      let bucket = buckets.get(clusterKey);
      if (!bucket) {
        bucket = {
          key: clusterKey,
          phrase: bigram.slice(0, CONVERSATION_FAQ_KEYWORD_MAX),
          conversations: new Set(),
          sampleQuestions: [],
          sampleConversationIds: [],
          sampleMessages: [],
          seenSamples: new Set(),
          extraPhrases: new Map(),
          facebookCount: 0,
          zaloCount: 0,
        };
        buckets.set(clusterKey, bucket);
      }

      if (bucket.conversations.has(sample.conversationId)) continue;
      bucket.conversations.add(sample.conversationId);
      if (sample.provider === 'facebook_page') bucket.facebookCount += 1;
      else if (sample.provider === 'zalo_oa') bucket.zaloCount += 1;

      for (const tri of trigrams) {
        if (tri.includes(bigram)) {
          const boundedTri = tri.slice(0, CONVERSATION_FAQ_KEYWORD_MAX);
          bucket.extraPhrases.set(boundedTri, (bucket.extraPhrases.get(boundedTri) ?? 0) + 1);
        }
      }
      if (bucket.sampleQuestions.length < CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX && !bucket.seenSamples.has(norm)) {
        bucket.seenSamples.add(norm);
        bucket.sampleQuestions.push(scrubbed);
        bucket.sampleConversationIds.push(sample.conversationId);
        if (sample.messageId) {
          bucket.sampleMessages.push({ id: sample.messageId, bodySha256: sha256Hex(sample.body) });
        }
      }
    }
  }

  const candidates = [...buckets.values()]
    .filter((b) => b.conversations.size >= MINING_MIN_DISTINCT_CONVERSATIONS)
    .sort((a, b) => b.conversations.size - a.conversations.size || a.key.localeCompare(b.key));

  // Deduplicate overlapping clusters that represent the same underlying conversations (>50% overlap).
  const selected: Bucket[] = [];
  for (const cand of candidates) {
    if (selected.length >= MINING_MAX_CLUSTERS) break;
    const overlapsExisting = selected.some((picked) => {
      let shared = 0;
      for (const cid of cand.conversations) {
        if (picked.conversations.has(cid)) shared += 1;
      }
      return shared * 2 > cand.conversations.size;
    });
    if (overlapsExisting) continue;
    selected.push(cand);
  }

  const results: ConversationFaqMineCluster[] = [];
  for (const b of selected) {
    const extra = [...b.extraPhrases.entries()]
      .filter(([, count]) => count >= MINING_MIN_DISTINCT_CONVERSATIONS)
      .sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
      .map(([p]) => p)
      .slice(0, 2);
    const rawKeywords = normalizeFaqKeywords([b.phrase, ...extra]);
    // Verify each proposed keyword actually matches at least one source sample via matchFaqRule.
    const verifiedKeywords = rawKeywords.filter((kw) => {
      const probe: FaqRuleCandidate = {
        id: 'probe',
        name: 'probe',
        priority: 0,
        matchMode: 'contains',
        keywords: [kw],
        replyText: 'probe',
        channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
        enabled: true,
        approved: true,
        approvedAt: null,
        approvedBy: null,
      };
      return b.sampleQuestions.some((q) => matchFaqRule([probe], q) !== null);
    });
    if (verifiedKeywords.length === 0) continue;
    const title = `Câu hỏi lặp lại: ${b.phrase}`.slice(0, CONVERSATION_FAQ_NAME_MAX);
    const coworker: ConversationFaqSuggestionCoworker = b.facebookCount > b.zaloCount ? 'uy' : 'dy';
    results.push({
      clusterKey: b.key,
      title,
      keywords: verifiedKeywords,
      matchMode: 'contains' as const,
      suggestedReply:
        'Chào anh/chị, cảm ơn anh/chị đã nhắn shop. [Nhập nội dung trả lời cố định cho câu hỏi này rồi bấm Duyệt & bật.]',
      sampleCount: b.conversations.size,
      sampleQuestions: b.sampleQuestions,
      // Always place the conversations whose scrubbed sample text was captured FIRST so none can be
      // truncated past the 25-id cap and every sample text remains erasable by source conversation id.
      sourceConversationIds: [...new Set([...b.sampleConversationIds, ...b.conversations])].slice(0, 25),
      sourceMessages: b.sampleMessages,
      coworker,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------------------------------------------------
// DB Row mappers & helpers
// ---------------------------------------------------------------------------------------------------------------------

interface FaqRuleRow {
  id: string;
  name: string;
  priority: number;
  match_mode: string;
  keywords: string[];
  reply_text: string;
  channels: string[];
  enabled: boolean;
  approved_at: Date | null;
  approved_by: string | null;
  template_key: string | null;
  created_at: Date;
  updated_at: Date;
}

interface FaqSuggestionRow {
  id: string;
  week_key: string;
  cluster_key: string;
  coworker: string;
  title: string;
  keywords: string[];
  match_mode: string;
  draft_reply_text: string;
  sample_count: number;
  sample_questions: string[];
  source: string;
  tainted: boolean;
  status: string;
  approved_rule_id: string | null;
  decided_at: Date | null;
  decided_by: string | null;
  created_at: Date;
}

const FAQ_RULE_COLUMNS = [
  'id',
  'name',
  'priority',
  'match_mode',
  'keywords',
  'reply_text',
  'channels',
  'enabled',
  'approved_at',
  'approved_by',
  'template_key',
  'created_at',
  'updated_at',
] as const;

const FAQ_SUGGESTION_COLUMNS = [
  'id',
  'week_key',
  'cluster_key',
  'coworker',
  'title',
  'keywords',
  'match_mode',
  'draft_reply_text',
  'sample_count',
  'sample_questions',
  'source',
  'tainted',
  'status',
  'approved_rule_id',
  'decided_at',
  'decided_by',
  'created_at',
] as const;

function toFaqRuleView(row: FaqRuleRow): ConversationFaqRuleView {
  const approved = row.approved_at !== null && row.approved_by !== null;
  const channels = row.channels.filter((c): c is ConversationFaqChannel => ALLOWED_CHANNEL_SET.has(c));
  return {
    id: row.id,
    name: row.name,
    priority: row.priority,
    matchMode: row.match_mode === 'exact' ? 'exact' : 'contains',
    keywords: row.keywords,
    replyText: row.reply_text,
    channels,
    enabled: row.enabled,
    approved,
    approvedAt: approved && row.approved_at ? row.approved_at.toISOString() : null,
    approvedBy: approved ? row.approved_by : null,
    templateKey: (row.template_key as ConversationFaqTemplateKey | null) ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toFaqSuggestionView(row: FaqSuggestionRow): ConversationFaqSuggestionView {
  return {
    id: row.id,
    weekKey: row.week_key,
    clusterKey: row.cluster_key,
    coworker: row.coworker === 'uy' ? 'uy' : 'dy',
    title: row.title,
    keywords: row.keywords,
    matchMode: row.match_mode === 'exact' ? 'exact' : 'contains',
    suggestedReply: row.draft_reply_text,
    sampleCount: row.sample_count,
    sampleQuestions: row.sample_questions,
    source: row.source === 'ai' ? 'ai' : 'deterministic',
    tainted: true,
    status: row.status as ConversationFaqSuggestionStatus,
    approvedRuleId: row.approved_rule_id,
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    decidedBy: row.decided_by,
    createdAt: row.created_at.toISOString(),
  };
}

async function readFaqSettings(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<ConversationFaqSettings> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_setting')
    .select([
      'faq_reply_enabled',
      'faq_reply_cooldown_minutes',
      'faq_reply_human_silence_minutes',
      'faq_mining_last_week',
    ])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!row) {
    return {
      enabled: false,
      cooldownMinutes: CONVERSATION_FAQ_COOLDOWN_DEFAULT_MINUTES,
      humanSilenceMinutes: CONVERSATION_FAQ_HUMAN_SILENCE_DEFAULT_MINUTES,
      miningLastWeek: null,
    };
  }
  return {
    enabled: row.faq_reply_enabled,
    cooldownMinutes: row.faq_reply_cooldown_minutes,
    humanSilenceMinutes: row.faq_reply_human_silence_minutes,
    miningLastWeek: row.faq_mining_last_week,
  };
}

async function listFaqRuleRows(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<FaqRuleRow[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.conversation_faq_rule')
    .select(FAQ_RULE_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .orderBy('priority', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows as FaqRuleRow[];
}

function isDirectReplyWindowClosed(
  provider: string,
  kind: string,
  externalThreadId: string,
  replyWindowUntil: Date | null,
  lastInboundAt: Date | null,
  nowMs: number,
): boolean {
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
}

async function readAiMiningGate(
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
      .select(['auto_draft', 'faq_mining_last_week'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);
  return {
    stopped: Boolean(res.rows[0]?.stopped),
    autoDraft: setting ? setting.auto_draft : true,
    miningLastWeek: setting?.faq_mining_last_week ?? null,
    currentWeek: vietnamIsoWeekKey(new Date()),
  };
}

async function mineFaqCandidatesInTx(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  days: number,
): Promise<ConversationFaqMineCandidatesOutput> {
  const now = new Date();
  const weekKey = vietnamIsoWeekKey(now);
  const since = new Date(now.getTime() - days * DAY_MS);
  const dismissedSince = new Date(now.getTime() - 30 * DAY_MS);

  const [existingRules, existingPendingOrDismissed, inboundRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_rule')
      .select(['keywords'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_suggestion')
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
      .where('c.kind', '=', 'direct')
      .where('c.status', '=', 'resolved')
      .where('ch.provider', 'in', [...CONVERSATION_FAQ_ALLOWED_CHANNELS])
      .where('m.direction', '=', 'in')
      .where('m.from_bot', '=', false)
      .where('m.is_history_sync', '=', false)
      .where('m.platform_removed_at', 'is', null)
      .where('m.sent_at', '>=', since)
      .orderBy('m.sent_at', 'desc')
      .orderBy('m.id', 'desc')
      .limit(MINING_MESSAGE_SCAN_LIMIT)
      .execute(),
  ]);

  const existingNormalized = new Set<string>();
  const existingKeywords: string[] = [];
  for (const r of existingRules) {
    for (const kw of r.keywords) {
      const norm = normalizeFaqText(kw);
      if (norm !== '' && !existingNormalized.has(norm)) {
        existingNormalized.add(norm);
        existingKeywords.push(kw);
      }
    }
  }
  const excludedClusterKeys = new Set(existingPendingOrDismissed.map((p) => p.cluster_key));

  const clusters = clusterRepeatedQuestions(
    inboundRows.map((row) => ({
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
    scannedMessages: inboundRows.length,
    existingKeywords: existingKeywords.slice(0, 100),
    clusters,
  };
}

async function storeFaqSuggestionsInTx(
  ctx: CommandContext,
  input: z.infer<typeof zConversationFaqSuggestionsStoreInput>,
): Promise<{ createdCount: number; suggestions: ConversationFaqSuggestionView[] }> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:faq_sug:${ctx.orgId}`}, 0))`.execute(
    ctx.trx,
  );

  // Acquire batch-wide locks ONCE in canonical lock hierarchy (conversation FOR KEY SHARE -> conversation_message FOR SHARE ->
  // conversation_faq_suggestion, each in strictly ascending id order) so concurrent erase/unsend/edit transactions never deadlock
  // with the store step and removed or edited customer text can never be reinserted after an unsend/edit landed during AI refinement.
  const allConvIds = [
    ...new Set(input.items.flatMap((it) => it.sourceConversationIds ?? [])),
  ].sort();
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

  const allMsgIds = [
    ...new Set(input.items.flatMap((it) => (it.sourceMessages ?? []).map((m) => m.id))),
  ].sort();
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

  // Expire unreviewed pending suggestions older than 30 days so customer sample text never lingers indefinitely.
  const staleCutoff = new Date(ctx.now.getTime() - 30 * DAY_MS);
  await ctx.trx
    .deleteFrom('ludy_kernel.conversation_faq_suggestion')
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .where('created_at', '<', staleCutoff)
    .execute();

  const existingPending = await ctx.trx
    .selectFrom('ludy_kernel.conversation_faq_suggestion')
    .select(['cluster_key'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .execute();
  const pendingKeys = new Set(existingPending.map((r) => r.cluster_key));
  const remainingSlots = Math.max(0, CONVERSATION_FAQ_SUGGESTIONS_MAX - existingPending.length);

  const windowEnd = ctx.now;
  const windowStart = new Date(ctx.now.getTime() - input.days * DAY_MS);

  const created: FaqSuggestionRow[] = [];
  for (const item of input.items) {
    if (created.length >= remainingSlots) break;
    if (pendingKeys.has(item.clusterKey)) continue;
    const keywords = normalizeFaqKeywords(item.keywords);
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
      .insertInto('ludy_kernel.conversation_faq_suggestion')
      .values({
        org_id: ctx.orgId,
        week_key: input.weekKey,
        cluster_key: item.clusterKey,
        coworker: item.coworker,
        title: item.title.trim().slice(0, CONVERSATION_FAQ_NAME_MAX),
        keywords,
        match_mode: item.matchMode,
        draft_reply_text: item.suggestedReply.trim(),
        channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
        sample_count: item.sampleCount,
        sample_questions: item.sampleQuestions
          .map((q) => scrubFaqMiningText(q))
          .filter((q) => q !== '')
          .slice(0, CONVERSATION_FAQ_SAMPLE_QUESTIONS_MAX),
        source_conversation_ids: sourceIds,
        source: input.source,
        tainted: true,
        status: 'pending',
        window_start: windowStart,
        window_end: windowEnd,
      })
      .onConflict((oc) => oc.doNothing())
      .returning(FAQ_SUGGESTION_COLUMNS)
      .executeTakeFirst();
    if (inserted) created.push(inserted as FaqSuggestionRow);
  }

  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  await ctx.trx
    .insertInto('ludy_kernel.conversation_setting')
    .values({
      org_id: ctx.orgId,
      faq_mining_last_week: input.weekKey,
      set_by: actorUserId,
    })
    .onConflict((oc) =>
      oc.column('org_id').doUpdateSet({
        faq_mining_last_week: input.weekKey,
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
    .selectFrom('ludy_kernel.conversation_faq_suggestion')
    .select(FAQ_SUGGESTION_COLUMNS)
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'pending')
    .orderBy('sample_count', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(CONVERSATION_FAQ_SUGGESTIONS_MAX)
    .execute();

  return {
    createdCount: created.length,
    suggestions: (allPending as FaqSuggestionRow[]).map(toFaqSuggestionView),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------------------------------

export const conversationFaqSettings = defineQuery({
  name: 'kernel.conversation.faq_settings',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationFaqSettings> => readFaqSettings(ctx),
});

export const conversationFaqRules = defineQuery({
  name: 'kernel.conversation.faq_rules',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ConversationFaqRuleList> => {
    const rows = await listFaqRuleRows(ctx);
    return { rules: rows.map(toFaqRuleView) };
  },
});

export const conversationFaqTestMatch = defineQuery({
  name: 'kernel.conversation.faq_test_match',
  input: zConversationFaqTestMatchInput,
  access: ALL,
  handler: async (ctx, input): Promise<ConversationFaqTestMatchResult> => {
    const [settings, rows] = await Promise.all([readFaqSettings(ctx), listFaqRuleRows(ctx)]);
    const allRules = rows.map(toFaqRuleView);
    const channel = input.channel ?? 'facebook_page';

    // First try active, approved rules matching the channel (exact runtime behavior).
    const activeApproved = allRules.filter((r) => r.enabled && r.approved && r.channels.includes(channel));
    const liveMatch = matchFaqRule(activeApproved, input.messageText, channel);
    if (liveMatch) {
      return {
        matched: true,
        ruleId: liveMatch.rule.id,
        ruleName: liveMatch.rule.name,
        matchedKeyword: liveMatch.matchedKeyword,
        matchMode: liveMatch.rule.matchMode,
        replyText: liveMatch.rule.replyText,
        wouldSend: settings.enabled,
        skipReason: settings.enabled ? null : 'faq_disabled',
      };
    }

    if (input.includeInactive !== false) {
      const anyMatch = matchFaqRule(allRules, input.messageText);
      if (anyMatch) {
        const skipReason = !anyMatch.rule.channels.includes(channel)
          ? 'channel_not_allowed'
          : !anyMatch.rule.approved
            ? 'rule_unapproved'
            : !anyMatch.rule.enabled
              ? 'rule_disabled'
              : settings.enabled
                ? null
                : 'faq_disabled';
        return {
          matched: true,
          ruleId: anyMatch.rule.id,
          ruleName: anyMatch.rule.name,
          matchedKeyword: anyMatch.matchedKeyword,
          matchMode: anyMatch.rule.matchMode,
          replyText: anyMatch.rule.replyText,
          wouldSend: false,
          skipReason,
        };
      }
    }

    return {
      matched: false,
      ruleId: null,
      ruleName: null,
      matchedKeyword: null,
      matchMode: null,
      replyText: null,
      wouldSend: false,
      skipReason: 'no_match',
    };
  },
});

export const conversationFaqSuggestions = defineQuery({
  name: 'kernel.conversation.faq_suggestions',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<ConversationFaqSuggestionList> => {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_suggestion')
      .select(FAQ_SUGGESTION_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'pending')
      .orderBy('sample_count', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(CONVERSATION_FAQ_SUGGESTIONS_MAX)
      .execute();
    return { suggestions: (rows as FaqSuggestionRow[]).map(toFaqSuggestionView) };
  },
});

export const conversationFaqMineCandidates = defineQuery({
  name: 'kernel.conversation.faq_mine_candidates',
  input: zConversationFaqMineInput,
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationFaqMineCandidatesOutput> =>
    mineFaqCandidatesInTx(ctx, input.days ?? 14),
});

export const conversationFaqMineCandidatesSystem = defineQuery({
  name: 'kernel.conversation.faq_mine_candidates_system',
  input: zConversationFaqMineInput,
  access: 'system',
  handler: async (ctx, input): Promise<ConversationFaqMineCandidatesOutput> =>
    mineFaqCandidatesInTx(ctx, input.days ?? 14),
});

export const conversationFaqAiGate = defineQuery({
  name: 'kernel.conversation.faq_ai_gate',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (ctx): Promise<{ stopped: boolean; autoDraft: boolean }> => readAiMiningGate(ctx),
});

export const conversationFaqAiGateSystem = defineQuery({
  name: 'kernel.conversation.faq_ai_gate_system',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<{ stopped: boolean; autoDraft: boolean }> => readAiMiningGate(ctx),
});

// ---------------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------------

export const conversationFaqSettingsSet = defineCommand({
  name: 'kernel.conversation.faq_settings_set',
  input: zConversationFaqSettingsSet,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationFaqSettings> => {
    const me = requireUser(ctx);
    const saved = await ctx.trx
      .insertInto('ludy_kernel.conversation_setting')
      .values({
        org_id: ctx.orgId,
        faq_reply_enabled: input.enabled,
        faq_reply_cooldown_minutes: input.cooldownMinutes,
        faq_reply_human_silence_minutes: input.humanSilenceMinutes,
        set_by: me,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          faq_reply_enabled: input.enabled,
          faq_reply_cooldown_minutes: input.cooldownMinutes,
          faq_reply_human_silence_minutes: input.humanSilenceMinutes,
          set_by: me,
          updated_at: ctx.now,
        }),
      )
      .returning([
        'faq_reply_enabled',
        'faq_reply_cooldown_minutes',
        'faq_reply_human_silence_minutes',
        'faq_mining_last_week',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      enabled: saved.faq_reply_enabled,
      cooldown_minutes: saved.faq_reply_cooldown_minutes,
      human_silence_minutes: saved.faq_reply_human_silence_minutes,
    });
    return {
      enabled: saved.faq_reply_enabled,
      cooldownMinutes: saved.faq_reply_cooldown_minutes,
      humanSilenceMinutes: saved.faq_reply_human_silence_minutes,
      miningLastWeek: saved.faq_mining_last_week,
    };
  },
});

export const conversationFaqRuleCreate = defineCommand({
  name: 'kernel.conversation.faq_rule_create',
  input: zConversationFaqRuleCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<ConversationFaqRuleView> => {
    const me = requireUser(ctx);
    const keywords = normalizeFaqKeywords(input.keywords);
    if (keywords.length === 0) {
      throw new DomainError('FAQ_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    if (input.enabled && !input.approveNow) {
      throw new DomainError('FAQ_APPROVAL_REQUIRED', 409, 'Hãy duyệt nội dung trả lời tự động trước khi bật quy tắc');
    }
    if ((input.approveNow || input.enabled) && hasUnfilledFaqPlaceholder(input.replyText)) {
      throw new DomainError(
        'FAQ_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
      );
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:faq_rule:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existing.length >= CONVERSATION_FAQ_RULES_MAX) {
      throw new DomainError(
        'FAQ_RULE_LIMIT',
        422,
        `Mỗi tổ chức có tối đa ${CONVERSATION_FAQ_RULES_MAX} quy tắc trả lời FAQ`,
      );
    }
    const maxPriority = existing.reduce((max, r) => Math.max(max, r.priority), -1);
    const priority = input.priority ?? Math.min(1000, maxPriority + 1);
    const approvedAt = input.approveNow ? ctx.now : null;
    const approvedBy = input.approveNow ? me : null;

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.conversation_faq_rule')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        priority,
        match_mode: input.matchMode,
        keywords,
        reply_text: input.replyText,
        channels: input.channels,
        enabled: input.approveNow ? input.enabled : false,
        approved_at: approvedAt,
        approved_by: approvedBy,
        template_key: input.templateKey ?? null,
        created_by: me,
        updated_by: me,
      })
      .returning(FAQ_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toFaqRuleView(inserted as FaqRuleRow);
    ctx.audit({
      rule_id: view.id,
      enabled: view.enabled,
      approved: view.approved,
      match_mode: view.matchMode,
      keyword_count: view.keywords.length,
      channels: view.channels,
      template_key: view.templateKey,
    });
    return view;
  },
});

export const conversationFaqRuleUpdate = defineCommand({
  name: 'kernel.conversation.faq_rule_update',
  input: zConversationFaqRuleUpdate,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_faq_rule', id: input.id }),
  handler: async (ctx, input): Promise<ConversationFaqRuleView> => {
    const me = requireUser(ctx);
    const keywords = normalizeFaqKeywords(input.keywords);
    if (keywords.length === 0) {
      throw new DomainError('FAQ_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_rule')
      .select(FAQ_RULE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy quy tắc trả lời FAQ');
    }
    if (input.expectedUpdatedAt !== undefined && existing.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Quy tắc FAQ vừa được người khác cập nhật, hãy tải lại trang trước khi lưu',
      );
    }
    const replyTextChanged = existing.reply_text !== input.replyText;
    let approvedAt: Date | null;
    let approvedBy: string | null;
    if (input.approveNow === true) {
      approvedAt = ctx.now;
      approvedBy = me;
    } else if (replyTextChanged) {
      approvedAt = null;
      approvedBy = null;
    } else {
      approvedAt = existing.approved_at;
      approvedBy = existing.approved_by;
    }

    if (input.enabled && (approvedAt === null || approvedBy === null)) {
      throw new DomainError(
        'FAQ_APPROVAL_REQUIRED',
        409,
        replyTextChanged
          ? 'Nội dung trả lời đã thay đổi, hãy duyệt lại trước khi bật quy tắc'
          : 'Hãy duyệt nội dung trả lời tự động trước khi bật quy tắc',
      );
    }
    if ((input.approveNow === true || input.enabled) && hasUnfilledFaqPlaceholder(input.replyText)) {
      throw new DomainError(
        'FAQ_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation_faq_rule')
      .set({
        name: input.name,
        priority: input.priority,
        match_mode: input.matchMode,
        keywords,
        reply_text: input.replyText,
        channels: input.channels,
        enabled: input.enabled,
        approved_at: approvedAt,
        approved_by: approvedBy,
        updated_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(FAQ_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toFaqRuleView(updated as FaqRuleRow);
    ctx.audit({
      rule_id: view.id,
      enabled: view.enabled,
      approved: view.approved,
      reply_text_changed: replyTextChanged,
      match_mode: view.matchMode,
      keyword_count: view.keywords.length,
      channels: view.channels,
    });
    return view;
  },
});

export const conversationFaqRuleApprove = defineCommand({
  name: 'kernel.conversation.faq_rule_approve',
  input: zConversationFaqRuleApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_faq_rule', id: input.id }),
  handler: async (ctx, input): Promise<ConversationFaqRuleView> => {
    const me = requireUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_rule')
      .select(FAQ_RULE_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy quy tắc trả lời FAQ');
    }
    if (input.expectedUpdatedAt !== undefined && existing.updated_at.toISOString() !== input.expectedUpdatedAt) {
      throw new DomainError(
        'CONFLICT',
        409,
        'Quy tắc FAQ vừa được người khác cập nhật, hãy tải lại trang trước khi lưu',
      );
    }
    if (existing.reply_text !== input.replyText) {
      throw new DomainError(
        'FAQ_REPLY_TEXT_CHANGED',
        409,
        'Nội dung trả lời tự động vừa thay đổi, hãy tải lại rồi duyệt',
      );
    }
    if (hasUnfilledFaqPlaceholder(existing.reply_text)) {
      throw new DomainError(
        'FAQ_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt quy tắc',
      );
    }
    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation_faq_rule')
      .set({
        approved_at: ctx.now,
        approved_by: me,
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        updated_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(FAQ_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    const view = toFaqRuleView(updated as FaqRuleRow);
    ctx.audit({
      rule_id: view.id,
      approved: true,
      enabled: view.enabled,
      text_length: input.replyText.length,
    });
    return view;
  },
});

export const conversationFaqRuleDelete = defineCommand({
  name: 'kernel.conversation.faq_rule_delete',
  input: zConversationFaqRuleDelete,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_faq_rule', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    requireUser(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_kernel.conversation_faq_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy quy tắc trả lời FAQ');
    }
    ctx.audit({ rule_id: deleted.id });
    return { id: deleted.id };
  },
});

// System R2/external command that evaluates deterministic fixed FAQ rules and queues the exact owner-approved text via REPLY_QUEUED.
export const conversationFaqReplyEnqueue = defineCommand({
  name: 'kernel.conversation.faq_reply_enqueue',
  input: zConversationFaqReplyEnqueue,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (
    ctx,
    input,
  ): Promise<{ queued: boolean; messageId: string | null; ruleId: string | null }> => {
    requireSystem(ctx);
    const conversation = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select([
        'id',
        'channel_connection_id',
        'kind',
        'status',
        'last_seq',
        'external_thread_id',
        'reply_window_until',
        'last_inbound_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .forUpdate()
      .executeTakeFirst();
    if (!conversation || conversation.status !== 'new' || conversation.channel_connection_id !== input.connectionId) {
      return { queued: false, messageId: null, ruleId: null };
    }

    const settings = await readFaqSettings(ctx);
    if (!settings.enabled) {
      return { queued: false, messageId: null, ruleId: null };
    }

    const inboundMsg = await ctx.trx
      .selectFrom('ludy_kernel.conversation_message')
      .select(['id', 'direction', 'body', 'from_bot', 'is_history_sync', 'platform_removed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('conversation_id', '=', conversation.id)
      .where('id', '=', input.inboundMessageId)
      .executeTakeFirst();
    if (!inboundMsg || inboundMsg.direction !== 'in' || inboundMsg.platform_removed_at !== null) {
      return { queued: false, messageId: null, ruleId: null };
    }

    const cutoff24h = new Date(ctx.now.getTime() - DAY_MS);
    const [ruleRows, lastHuman, recentHits] = await Promise.all([
      listFaqRuleRows(ctx),
      // Count ALL non-auto-reply outbound messages (both Ludy members and staff replying directly from Messenger/Zalo OA apps).
      ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select(['sent_at'])
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conversation.id)
        .where('direction', '=', 'out')
        .where('is_auto_reply', '=', false)
        .orderBy('sent_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.conversation_faq_hit')
        .select(['rule_id', 'sent_at'])
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conversation.id)
        .where('sent_at', '>=', cutoff24h)
        .orderBy('sent_at', 'desc')
        .execute(),
    ]);

    const recentRuleIds24h = new Set<string>();
    let lastAnyFaqHitAt: Date | null = null;
    for (const hit of recentHits) {
      recentRuleIds24h.add(hit.rule_id);
      if (lastAnyFaqHitAt === null || hit.sent_at.getTime() > lastAnyFaqHitAt.getTime()) {
        lastAnyFaqHitAt = hit.sent_at;
      }
    }

    const decision = evaluateFaqReplyGate({
      settings,
      rules: ruleRows.map(toFaqRuleView),
      provider: input.provider,
      conversationKind: input.conversationKind,
      direction: input.direction,
      fromBot: input.fromBot || inboundMsg.from_bot,
      isHistorySync: input.isHistorySync || inboundMsg.is_history_sync,
      messageSentAt: new Date(input.messageSentAt),
      messageBody: inboundMsg.body,
      removed: input.removed,
      edited: input.edited,
      hiddenOnly: input.hiddenOnly,
      predatesResolution: input.predatesResolution,
      replyWindowClosed: isDirectReplyWindowClosed(
        input.provider,
        conversation.kind,
        conversation.external_thread_id,
        conversation.reply_window_until,
        conversation.last_inbound_at,
        ctx.now.getTime(),
      ),
      replyWindowUntil: conversation.reply_window_until,
      lastInboundAt: conversation.last_inbound_at,
      lastHumanReplyAt: lastHuman?.sent_at ?? null,
      lastAnyFaqHitAt,
      recentRuleIds24h,
      now: ctx.now,
    });

    if (!decision.send) {
      return { queued: false, messageId: null, ruleId: null };
    }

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
        auto_reply_kind: 'faq',
        auto_reply_rule_id: decision.ruleId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_kernel.conversation_faq_hit')
      .values({
        org_id: ctx.orgId,
        conversation_id: conversation.id,
        rule_id: decision.ruleId,
        message_id: autoReply.id,
        sent_at: ctx.now,
      })
      .execute();

    // Keep status as 'new' so a human still sees the customer's inquiry in the open queue.
    await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        last_seq: nextSeq,
        last_message_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', conversation.id)
      .execute();

    await ctx.emit(REPLY_QUEUED, {
      conversationId: conversation.id,
      messageId: autoReply.id,
      connectionId: input.connectionId,
    });
    // Zero PII in audit: ids only.
    ctx.audit({
      conversation_id: conversation.id,
      message_id: autoReply.id,
      rule_id: decision.ruleId,
    });
    return { queued: true, messageId: autoReply.id, ruleId: decision.ruleId };
  },
});

export const conversationFaqSuggestionsStore = defineCommand({
  name: 'kernel.conversation.faq_suggestions_store',
  input: zConversationFaqSuggestionsStoreInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input) => {
    requireUser(ctx);
    return storeFaqSuggestionsInTx(ctx, input);
  },
});

export const conversationFaqSuggestionsStoreSystem = defineCommand({
  name: 'kernel.conversation.faq_suggestions_store_system',
  input: zConversationFaqSuggestionsStoreInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    requireSystem(ctx);
    return storeFaqSuggestionsInTx(ctx, input);
  },
});

export const conversationFaqSuggestionApprove = defineCommand({
  name: 'kernel.conversation.faq_suggestion_approve',
  input: zConversationFaqSuggestionApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_faq_suggestion', id: input.id }),
  handler: async (ctx, input): Promise<ConversationFaqRuleView> => {
    const me = requireUser(ctx);
    const keywords = normalizeFaqKeywords(input.keywords);
    if (keywords.length === 0) {
      throw new DomainError('FAQ_KEYWORDS_REQUIRED', 422, 'Hãy nhập ít nhất một từ khóa hợp lệ');
    }
    if (hasUnfilledFaqPlaceholder(input.replyText)) {
      throw new DomainError(
        'FAQ_PLACEHOLDER_UNFILLED',
        422,
        'Hãy điền đầy đủ thông tin thay cho phần trong ngoặc vuông [...] trước khi duyệt đề xuất',
      );
    }
    const suggestion = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_suggestion')
      .select(FAQ_SUGGESTION_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!suggestion) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất FAQ');
    }
    if (suggestion.status !== 'pending') {
      throw new DomainError('FAQ_SUGGESTION_DECIDED', 409, 'Đề xuất FAQ này đã được xử lý trước đó');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy:faq_rule:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const existingRules = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_rule')
      .select(['id', 'priority'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    if (existingRules.length >= CONVERSATION_FAQ_RULES_MAX) {
      throw new DomainError(
        'FAQ_RULE_LIMIT',
        422,
        `Mỗi tổ chức có tối đa ${CONVERSATION_FAQ_RULES_MAX} quy tắc trả lời FAQ`,
      );
    }
    const maxPriority = existingRules.reduce((max, r) => Math.max(max, r.priority), -1);
    const priority = Math.min(1000, maxPriority + 1);

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.conversation_faq_rule')
      .values({
        org_id: ctx.orgId,
        name: input.name,
        priority,
        match_mode: input.matchMode,
        keywords,
        reply_text: input.replyText,
        channels: input.channels,
        enabled: input.enabled,
        approved_at: ctx.now,
        approved_by: me,
        template_key: null,
        created_by: me,
        updated_by: me,
      })
      .returning(FAQ_RULE_COLUMNS)
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_kernel.conversation_faq_suggestion')
      .set({
        status: 'approved',
        approved_rule_id: inserted.id,
        sample_questions: [],
        source_conversation_ids: [],
        decided_at: ctx.now,
        decided_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', suggestion.id)
      .execute();

    const view = toFaqRuleView(inserted as FaqRuleRow);
    ctx.audit({
      suggestion_id: suggestion.id,
      rule_id: view.id,
      coworker: suggestion.coworker,
      source: suggestion.source,
      enabled: view.enabled,
    });
    return view;
  },
});

export const conversationFaqSuggestionDismiss = defineCommand({
  name: 'kernel.conversation.faq_suggestion_dismiss',
  input: zConversationFaqSuggestionDismiss,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'kernel.conversation_faq_suggestion', id: input.id }),
  handler: async (ctx, input): Promise<{ id: string }> => {
    const me = requireUser(ctx);
    const suggestion = await ctx.trx
      .selectFrom('ludy_kernel.conversation_faq_suggestion')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!suggestion) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đề xuất FAQ');
    }
    if (suggestion.status !== 'pending') {
      throw new DomainError('FAQ_SUGGESTION_DECIDED', 409, 'Đề xuất FAQ này đã được xử lý trước đó');
    }
    await ctx.trx
      .updateTable('ludy_kernel.conversation_faq_suggestion')
      .set({
        status: 'dismissed',
        sample_questions: [],
        source_conversation_ids: [],
        decided_at: ctx.now,
        decided_by: me,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', suggestion.id)
      .execute();

    ctx.audit({ suggestion_id: suggestion.id });
    return { id: suggestion.id };
  },
});

export const conversationFaqCommands = [
  conversationFaqSettingsSet,
  conversationFaqRuleCreate,
  conversationFaqRuleUpdate,
  conversationFaqRuleApprove,
  conversationFaqRuleDelete,
  conversationFaqReplyEnqueue,
  conversationFaqSuggestionsStore,
  conversationFaqSuggestionsStoreSystem,
  conversationFaqSuggestionApprove,
  conversationFaqSuggestionDismiss,
];

export const conversationFaqQueries = [
  conversationFaqSettings,
  conversationFaqRules,
  conversationFaqTestMatch,
  conversationFaqSuggestions,
  conversationFaqMineCandidates,
  conversationFaqMineCandidatesSystem,
  conversationFaqAiGate,
  conversationFaqAiGateSystem,
];
