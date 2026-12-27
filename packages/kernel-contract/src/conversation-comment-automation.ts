// SPDX-License-Identifier: AGPL-3.0-only
// Facebook/Instagram Comment Anti-Sniping Auto-Hide and Keyword Comment-to-DM Funnel contracts (#12845, Wave I1).
// Strict safety invariants:
//   - Auto-hide and keyword-to-DM are opt-in (default OFF) and 100% deterministic (zero AI free-text auto-send).
//   - Raw customer phone numbers are NEVER persisted in logs, audit events, suggestions, MCP reads, or wake payloads.
//   - Dy weekly/on-demand rule suggestions are always tainted and require explicit owner/admin approval before activating.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const CONVERSATION_COMMENT_ALLOWED_CHANNELS = ['facebook_page', 'instagram'] as const;
export type ConversationCommentChannel = (typeof CONVERSATION_COMMENT_ALLOWED_CHANNELS)[number];

export const CONVERSATION_COMMENT_MATCH_MODES = ['contains', 'exact'] as const;
export type ConversationCommentMatchMode = (typeof CONVERSATION_COMMENT_MATCH_MODES)[number];

export const CONVERSATION_COMMENT_LINK_KINDS = ['landing_page', 'bio_page', 'booking'] as const;
export type ConversationCommentLinkKind = (typeof CONVERSATION_COMMENT_LINK_KINDS)[number];

export const CONVERSATION_COMMENT_ACTION_KINDS = ['auto_hide', 'private_reply'] as const;
export type ConversationCommentActionKind = (typeof CONVERSATION_COMMENT_ACTION_KINDS)[number];

export const CONVERSATION_COMMENT_LOG_STATUSES = ['queued', 'done', 'skipped', 'failed'] as const;
export type ConversationCommentLogStatus = (typeof CONVERSATION_COMMENT_LOG_STATUSES)[number];

export const CONVERSATION_COMMENT_LEAD_STATUSES = ['pending', 'followed_up', 'dismissed'] as const;
export type ConversationCommentLeadStatus = (typeof CONVERSATION_COMMENT_LEAD_STATUSES)[number];

export const CONVERSATION_COMMENT_OPT_OUT_REASONS = ['stop_request', 'recipient_unavailable', 'manual'] as const;
export type ConversationCommentOptOutReason = (typeof CONVERSATION_COMMENT_OPT_OUT_REASONS)[number];

export const CONVERSATION_COMMENT_SUGGESTION_STATUSES = ['pending', 'approved', 'dismissed'] as const;
export type ConversationCommentSuggestionStatus = (typeof CONVERSATION_COMMENT_SUGGESTION_STATUSES)[number];

export const CONVERSATION_COMMENT_COOLDOWN_DEFAULT_HOURS = 24;
export const CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS = 1;
export const CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS = 168;
export const CONVERSATION_COMMENT_PRIVATE_REPLY_WINDOW_DAYS = 7;

export const CONVERSATION_COMMENT_RULES_MAX = 50;
export const CONVERSATION_COMMENT_KEYWORDS_MAX = 20;
export const CONVERSATION_COMMENT_KEYWORD_MAX = 80;
export const CONVERSATION_COMMENT_NAME_MAX = 120;
export const CONVERSATION_COMMENT_REPLY_TEXT_MAX = 1000;
export const CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX = 5;
export const CONVERSATION_COMMENT_SUGGESTIONS_MAX = 50;
export const CONVERSATION_COMMENT_LOGS_MAX = 100;
export const CONVERSATION_COMMENT_OPT_OUTS_MAX = 100;

export const COMMENT_PHONE_LEAD_WAKE_TYPE = 'engage.comment_phone_lead';

const zCommentChannel = z.enum(CONVERSATION_COMMENT_ALLOWED_CHANNELS);
const zCommentMatchMode = z.enum(CONVERSATION_COMMENT_MATCH_MODES);
const zCommentLinkKind = z.enum(CONVERSATION_COMMENT_LINK_KINDS);
const zCommentKeyword = z.string().trim().min(1).max(CONVERSATION_COMMENT_KEYWORD_MAX);
const zCommentLinkSlug = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9_-]{0,119}$/i);

export const zConversationCommentAutoCandidate = z.strictObject({
  conversationId: zId,
  inboundMessageId: zId,
  connectionId: zId,
  provider: z.string().min(1).max(40),
  commentExternalId: z.string().min(1).max(255),
  identityId: zId.nullable(),
  externalUserId: z.string().min(1).max(255).nullable(),
  messageSentAt: z.iso.datetime({ offset: true }),
  fromBot: z.boolean(),
  isHistorySync: z.boolean(),
  removed: z.boolean(),
  edited: z.boolean(),
  hiddenOnly: z.boolean(),
  expectedBodySha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type ConversationCommentAutoCandidate = z.infer<typeof zConversationCommentAutoCandidate>;

export const zConversationCommentSettings = z.strictObject({
  autoHidePhoneEnabled: z.boolean(),
  autoDmEnabled: z.boolean(),
  cooldownHours: z.number().int().min(CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS).max(CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS),
  miningLastWeek: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/).nullable(),
});
export type ConversationCommentSettings = z.infer<typeof zConversationCommentSettings>;

export const zConversationCommentSettingsSet = z.strictObject({
  autoHidePhoneEnabled: z.boolean(),
  autoDmEnabled: z.boolean(),
  cooldownHours: z.number().int().min(CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS).max(CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS).optional(),
});
export type ConversationCommentSettingsSet = z.infer<typeof zConversationCommentSettingsSet>;

export const zConversationCommentRuleView = z.strictObject({
  id: zId,
  name: z.string().min(1).max(CONVERSATION_COMMENT_NAME_MAX),
  priority: z.number().int().min(0).max(10000),
  matchMode: zCommentMatchMode,
  keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX),
  replyText: z.string().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX),
  channels: z.array(zCommentChannel).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length),
  linkKind: zCommentLinkKind.nullable(),
  linkSlug: z.string().min(1).max(120).nullable(),
  enabled: z.boolean(),
  approved: z.boolean(),
  approvedAt: z.iso.datetime({ offset: true }).nullable(),
  approvedBy: zId.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ConversationCommentRuleView = z.infer<typeof zConversationCommentRuleView>;

export const zConversationCommentRuleList = z.strictObject({
  rules: z.array(zConversationCommentRuleView).max(CONVERSATION_COMMENT_RULES_MAX),
  canManage: z.boolean(),
});
export type ConversationCommentRuleList = z.infer<typeof zConversationCommentRuleList>;

export const zConversationCommentRuleCreate = z
  .strictObject({
    name: z.string().trim().min(1).max(CONVERSATION_COMMENT_NAME_MAX),
    priority: z.number().int().min(0).max(10000).optional(),
    matchMode: zCommentMatchMode.default('contains'),
    keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX),
    replyText: z.string().trim().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX),
    channels: z.array(zCommentChannel).min(1).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length).default(['facebook_page', 'instagram']),
    linkKind: zCommentLinkKind.nullable().optional(),
    linkSlug: zCommentLinkSlug.nullable().optional(),
    approveNow: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((v) => (v.linkKind ?? null) === null ? (v.linkSlug ?? null) === null : (v.linkSlug ?? null) !== null, {
    message: 'linkKind and linkSlug must be provided together',
  });
export type ConversationCommentRuleCreate = z.infer<typeof zConversationCommentRuleCreate>;

export const zConversationCommentRuleUpdate = z
  .strictObject({
    id: zId,
    name: z.string().trim().min(1).max(CONVERSATION_COMMENT_NAME_MAX).optional(),
    priority: z.number().int().min(0).max(10000).optional(),
    matchMode: zCommentMatchMode.optional(),
    keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX).optional(),
    replyText: z.string().trim().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX).optional(),
    channels: z.array(zCommentChannel).min(1).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length).optional(),
    linkKind: zCommentLinkKind.nullable().optional(),
    linkSlug: zCommentLinkSlug.nullable().optional(),
    enabled: z.boolean().optional(),
    reapprove: z.boolean().optional(),
  })
  .refine(
    (v) =>
      (v.linkKind === undefined && v.linkSlug === undefined) ||
      (v.linkKind === null && v.linkSlug === null) ||
      (typeof v.linkKind === 'string' && typeof v.linkSlug === 'string'),
    { message: 'linkKind and linkSlug must be updated together' },
  );
export type ConversationCommentRuleUpdate = z.infer<typeof zConversationCommentRuleUpdate>;

export const zConversationCommentRuleApprove = z.strictObject({
  id: zId,
  enabled: z.boolean().optional(),
});
export type ConversationCommentRuleApprove = z.infer<typeof zConversationCommentRuleApprove>;

export const zConversationCommentRuleDelete = z.strictObject({
  id: zId,
});
export type ConversationCommentRuleDelete = z.infer<typeof zConversationCommentRuleDelete>;

export const zConversationCommentLinkTarget = z.strictObject({
  kind: zCommentLinkKind,
  slug: z.string().min(1).max(120),
  label: z.string().min(1).max(160),
  path: z.string().min(1).max(240),
});
export type ConversationCommentLinkTarget = z.infer<typeof zConversationCommentLinkTarget>;

export const zConversationCommentLinkTargets = z.strictObject({
  targets: z.array(zConversationCommentLinkTarget).max(150),
});
export type ConversationCommentLinkTargets = z.infer<typeof zConversationCommentLinkTargets>;

export const zConversationCommentLogView = z.strictObject({
  id: zId,
  actionKind: z.enum(CONVERSATION_COMMENT_ACTION_KINDS),
  conversationId: zId,
  commentMessageId: zId.nullable(),
  channelConnectionId: zId,
  provider: z.string().min(1).max(40),
  channelName: z.string().max(160),
  ruleId: zId.nullable(),
  ruleName: z.string().max(CONVERSATION_COMMENT_NAME_MAX).nullable(),
  dmConversationId: zId.nullable(),
  status: z.enum(CONVERSATION_COMMENT_LOG_STATUSES),
  reasonCode: z.string().max(80).nullable(),
  matchedKeyword: z.string().max(CONVERSATION_COMMENT_KEYWORD_MAX).nullable(),
  leadFollowUpStatus: z.enum(CONVERSATION_COMMENT_LEAD_STATUSES).nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ConversationCommentLogView = z.infer<typeof zConversationCommentLogView>;

export const zConversationCommentLogListInput = z.strictObject({
  actionKind: z.enum(CONVERSATION_COMMENT_ACTION_KINDS).optional(),
  leadStatus: z.enum(CONVERSATION_COMMENT_LEAD_STATUSES).optional(),
  limit: z.number().int().min(1).max(CONVERSATION_COMMENT_LOGS_MAX).default(50),
});
export type ConversationCommentLogListInput = z.infer<typeof zConversationCommentLogListInput>;

export const zConversationCommentLogList = z.strictObject({
  logs: z.array(zConversationCommentLogView).max(CONVERSATION_COMMENT_LOGS_MAX),
  counts: z.strictObject({
    autoHidden7d: z.number().int().min(0),
    privateReplies7d: z.number().int().min(0),
    pendingPhoneLeads: z.number().int().min(0),
  }),
});
export type ConversationCommentLogList = z.infer<typeof zConversationCommentLogList>;

export const zConversationCommentLeadDecide = z.strictObject({
  logId: zId,
  status: z.enum(['followed_up', 'dismissed']),
});
export type ConversationCommentLeadDecide = z.infer<typeof zConversationCommentLeadDecide>;

export const zConversationCommentOptOutView = z.strictObject({
  id: zId,
  channelConnectionId: zId,
  provider: z.string().min(1).max(40),
  channelName: z.string().max(160),
  hashTail: z.string().min(6).max(12),
  reason: z.enum(CONVERSATION_COMMENT_OPT_OUT_REASONS),
  recordedAt: z.iso.datetime({ offset: true }),
});
export type ConversationCommentOptOutView = z.infer<typeof zConversationCommentOptOutView>;

export const zConversationCommentOptOutList = z.strictObject({
  optOuts: z.array(zConversationCommentOptOutView).max(CONVERSATION_COMMENT_OPT_OUTS_MAX),
  canManage: z.boolean(),
});
export type ConversationCommentOptOutList = z.infer<typeof zConversationCommentOptOutList>;

export const zConversationCommentOptOutRecord = z.strictObject({
  channelConnectionId: zId,
  externalUserId: z.string().trim().min(1).max(255),
  identityId: zId.nullable().optional(),
  reason: z.enum(CONVERSATION_COMMENT_OPT_OUT_REASONS),
});
export type ConversationCommentOptOutRecord = z.infer<typeof zConversationCommentOptOutRecord>;

export const zConversationCommentOptOutRemove = z.strictObject({
  id: zId,
});
export type ConversationCommentOptOutRemove = z.infer<typeof zConversationCommentOptOutRemove>;

export const zConversationCommentTestMatchInput = z.strictObject({
  text: z.string().trim().min(1).max(2000),
  channel: zCommentChannel.default('facebook_page'),
});
export type ConversationCommentTestMatchInput = z.infer<typeof zConversationCommentTestMatchInput>;

export const zConversationCommentTestMatchResult = z.strictObject({
  containsVietnamesePhone: z.boolean(),
  phoneCount: z.number().int().min(0).max(20),
  matchedRule: z
    .strictObject({
      ruleId: zId,
      ruleName: z.string(),
      matchedKeyword: z.string(),
      replyPreview: z.string(),
      linkPath: z.string().nullable(),
      enabled: z.boolean(),
      approved: z.boolean(),
    })
    .nullable(),
});
export type ConversationCommentTestMatchResult = z.infer<typeof zConversationCommentTestMatchResult>;

export const zConversationCommentSuggestionView = z.strictObject({
  id: zId,
  weekKey: z.string().min(1).max(32),
  clusterKey: z.string().min(1).max(120),
  coworker: z.literal('dy'),
  title: z.string().min(1).max(CONVERSATION_COMMENT_NAME_MAX),
  keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX),
  matchMode: zCommentMatchMode,
  suggestedReply: z.string().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX),
  channels: z.array(zCommentChannel).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length),
  sampleCount: z.number().int().min(1),
  sampleComments: z.array(z.string().max(300)).max(CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX),
  source: z.enum(['deterministic', 'ai']),
  tainted: z.literal(true),
  status: z.enum(CONVERSATION_COMMENT_SUGGESTION_STATUSES),
  approvedRuleId: zId.nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  decidedBy: zId.nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ConversationCommentSuggestionView = z.infer<typeof zConversationCommentSuggestionView>;

export const zConversationCommentSuggestionList = z.strictObject({
  suggestions: z.array(zConversationCommentSuggestionView).max(CONVERSATION_COMMENT_SUGGESTIONS_MAX),
  miningLastWeek: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/).nullable(),
  canManage: z.boolean(),
});
export type ConversationCommentSuggestionList = z.infer<typeof zConversationCommentSuggestionList>;

export const zConversationCommentMineCluster = z.strictObject({
  clusterKey: z.string().min(1).max(120),
  title: z.string().trim().min(1).max(CONVERSATION_COMMENT_NAME_MAX),
  keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX),
  matchMode: zCommentMatchMode,
  suggestedReply: z.string().trim().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX),
  channels: z.array(zCommentChannel).min(1).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length).default(['facebook_page', 'instagram']),
  sampleCount: z.number().int().min(1).max(100000),
  sampleComments: z.array(z.string().max(300)).max(CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX),
  sourceConversationIds: z.array(zId).max(25).default([]),
  sourceMessages: z
    .array(
      z.strictObject({
        id: zId,
        bodySha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .max(CONVERSATION_COMMENT_SAMPLE_COMMENTS_MAX)
    .default([]),
});
export type ConversationCommentMineCluster = z.infer<typeof zConversationCommentMineCluster>;

export const zConversationCommentMineCandidatesOutput = z.strictObject({
  weekKey: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/),
  scannedComments: z.number().int().min(0),
  existingKeywords: z.array(z.string().max(CONVERSATION_COMMENT_KEYWORD_MAX)).max(500),
  clusters: z.array(zConversationCommentMineCluster).max(10),
});
export type ConversationCommentMineCandidatesOutput = z.infer<typeof zConversationCommentMineCandidatesOutput>;

export const zConversationCommentMineInput = z.strictObject({
  days: z.number().int().min(3).max(30).default(14),
});
export type ConversationCommentMineInput = z.infer<typeof zConversationCommentMineInput>;

export const zConversationCommentMineResult = z.strictObject({
  status: z.enum(['ok', 'ai_off_deterministic', 'budget_exceeded_deterministic', 'no_candidates']),
  weekKey: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/),
  scannedComments: z.number().int().min(0),
  createdCount: z.number().int().min(0),
  source: z.enum(['deterministic', 'ai']),
  suggestions: z.array(zConversationCommentSuggestionView).max(CONVERSATION_COMMENT_SUGGESTIONS_MAX),
});
export type ConversationCommentMineResult = z.infer<typeof zConversationCommentMineResult>;

export const zConversationCommentSuggestionsStoreInput = z.strictObject({
  weekKey: z.string().regex(/^[0-9]{4}-W[0-9]{2}$/),
  days: z.number().int().min(3).max(30).default(14),
  source: z.enum(['deterministic', 'ai']),
  items: z.array(zConversationCommentMineCluster).max(10),
});
export type ConversationCommentSuggestionsStoreInput = z.infer<typeof zConversationCommentSuggestionsStoreInput>;

export const zConversationCommentSuggestionApprove = z
  .strictObject({
    id: zId,
    name: z.string().trim().min(1).max(CONVERSATION_COMMENT_NAME_MAX).optional(),
    keywords: z.array(zCommentKeyword).min(1).max(CONVERSATION_COMMENT_KEYWORDS_MAX).optional(),
    matchMode: zCommentMatchMode.optional(),
    replyText: z.string().trim().min(1).max(CONVERSATION_COMMENT_REPLY_TEXT_MAX).optional(),
    channels: z.array(zCommentChannel).min(1).max(CONVERSATION_COMMENT_ALLOWED_CHANNELS.length).optional(),
    linkKind: zCommentLinkKind.nullable().optional(),
    linkSlug: zCommentLinkSlug.nullable().optional(),
    enabled: z.boolean().default(true),
  })
  .refine(
    (v) =>
      (v.linkKind === undefined && v.linkSlug === undefined) ||
      (v.linkKind === null && v.linkSlug === null) ||
      (typeof v.linkKind === 'string' && typeof v.linkSlug === 'string'),
    { message: 'linkKind and linkSlug must be provided together' },
  );
export type ConversationCommentSuggestionApprove = z.infer<typeof zConversationCommentSuggestionApprove>;

export const zConversationCommentSuggestionDismiss = z.strictObject({
  id: zId,
});
export type ConversationCommentSuggestionDismiss = z.infer<typeof zConversationCommentSuggestionDismiss>;

// Zero-PII company-grant MCP read output (`kernel.mcp.comment_automation`, tool `ludy_comment_automation`).
// Returns only org settings, rule metadata, aggregate 7-day counts, pending phone-lead IDs, and pending suggestion count.
// NEVER includes raw phone numbers, commenter names, external user IDs, or raw comment bodies.
export const zConversationCommentMcpOverview = z.strictObject({
  tainted: z.literal(true),
  settings: zConversationCommentSettings,
  counts: z.strictObject({
    activeRules: z.number().int().min(0),
    totalRules: z.number().int().min(0),
    autoHidden7d: z.number().int().min(0),
    privateReplies7d: z.number().int().min(0),
    pendingPhoneLeads: z.number().int().min(0),
    pendingSuggestions: z.number().int().min(0),
    optOutCount: z.number().int().min(0),
  }),
  rules: z
    .array(
      z.strictObject({
        id: zId,
        name: z.string().max(CONVERSATION_COMMENT_NAME_MAX),
        matchMode: zCommentMatchMode,
        keywordCount: z.number().int().min(1),
        channels: z.array(zCommentChannel),
        linkKind: zCommentLinkKind.nullable(),
        enabled: z.boolean(),
        approved: z.boolean(),
      }),
    )
    .max(CONVERSATION_COMMENT_RULES_MAX),
  pendingPhoneLeads: z
    .array(
      z.strictObject({
        logId: zId,
        conversationId: zId,
        detectedAt: z.iso.datetime({ offset: true }),
      }),
    )
    .max(50),
});
export type ConversationCommentMcpOverview = z.infer<typeof zConversationCommentMcpOverview>;
