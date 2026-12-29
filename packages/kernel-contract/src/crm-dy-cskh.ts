// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Automation Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// Shared contracts for org-scoped Help Center RAG cited reply drafts and automatic safe
// internal lead intent classification, fit scoring (0-100), rationale, and tagging.
// Owner Decision A2: safe internal triage writes run via Runtime.execute(); every outbound
// customer message requires explicit human 1-tap insert/send approval (AI never auto-sends).
import { z } from 'zod';
import { zDealAmount, zDealCurrency } from './crm-deals.ts';
import { zId, zLocalDate } from './schemas.ts';

export const DY_TRIAGE_INTENTS = [
  'support',
  'sales_lead',
  'pricing_quote',
  'complaint',
  'other',
] as const;
export type DyTriageIntent = (typeof DY_TRIAGE_INTENTS)[number];

export const DY_TRIAGE_TIERS = ['hot', 'warm', 'cold'] as const;
export type DyTriageTier = (typeof DY_TRIAGE_TIERS)[number];

export const DY_TRIAGE_SOURCES = ['ai', 'deterministic'] as const;
export type DyTriageSource = (typeof DY_TRIAGE_SOURCES)[number];

export const DY_TRIAGE_TAG_ALLOWLIST = [
  'support',
  'sales-lead',
  'pricing-quote',
  'complaint',
  'high-intent',
  'urgent',
  'order-issue',
  'warranty-return',
  'shipping-question',
  'payment-invoice',
  'booking-inquiry',
  'help-center-match',
  'general-inquiry',
] as const;
export type DyTriageTag = (typeof DY_TRIAGE_TAG_ALLOWLIST)[number];

export const DY_TRIAGE_TAGS_MAX = 5;
export const DY_TRIAGE_RATIONALE_MAX = 240;
export const DY_HELP_REPLY_DRAFT_MAX = 1_800;
export const DY_HELP_RAG_CITATIONS_MAX = 3;
export const DY_HELP_RAG_MATCHES_MAX = 3;

export const DY_HELP_REPLY_AI_STATES = [
  'used',
  'off',
  'words_off',
  'no_articles',
  'no_text',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type DyHelpReplyAiState = (typeof DY_HELP_REPLY_AI_STATES)[number];

export const DY_TRIAGE_AI_STATES = [
  'used',
  'cached',
  'off',
  'words_off',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type DyTriageAiState = (typeof DY_TRIAGE_AI_STATES)[number];

const noNul = (value: string) => !value.includes('\u0000');

export function tierForDyTriageScore(score: number): DyTriageTier {
  if (score >= 70) return 'hot';
  if (score >= 40) return 'warm';
  return 'cold';
}

export const zDyTriageLocale = z.enum(['vi', 'en']);
export type DyTriageLocale = z.infer<typeof zDyTriageLocale>;

export const zDyTriageTag = z.enum(DY_TRIAGE_TAG_ALLOWLIST);

export const zDyConversationTriage = z.strictObject({
  intent: z.enum(DY_TRIAGE_INTENTS),
  score: z.number().int().min(0).max(100),
  tier: z.enum(DY_TRIAGE_TIERS),
  rationale: z.string().trim().max(DY_TRIAGE_RATIONALE_MAX).refine(noNul, 'Invalid control character'),
  tags: z.array(zDyTriageTag).max(DY_TRIAGE_TAGS_MAX),
  source: z.enum(DY_TRIAGE_SOURCES),
  lastSeq: z.number().int().min(0),
  triagedAt: z.iso.datetime({ offset: true }),
});
export type DyConversationTriage = z.infer<typeof zDyConversationTriage>;

export const zDyHelpCitation = z.strictObject({
  articleId: zId,
  slug: z.string().min(1).max(100),
  title: z.string().min(1).max(160),
  summary: z.string().max(400),
  publicPath: z.string().min(1).max(200),
});
export type DyHelpCitation = z.infer<typeof zDyHelpCitation>;

export const zDyHelpReplyDraftInput = z.strictObject({
  conversationId: zId,
  locale: zDyTriageLocale.optional(),
});
export type DyHelpReplyDraftInput = z.infer<typeof zDyHelpReplyDraftInput>;

export const zDyHelpReplyDraftResult = z.strictObject({
  ai: z.enum(DY_HELP_REPLY_AI_STATES),
  tainted: z.boolean(),
  portalEnabled: z.boolean(),
  orgSlug: z.string(),
  draft: z.string().max(DY_HELP_REPLY_DRAFT_MAX).nullable(),
  citations: z.array(zDyHelpCitation).max(DY_HELP_RAG_CITATIONS_MAX),
  matchedArticles: z.array(zDyHelpCitation).max(DY_HELP_RAG_MATCHES_MAX),
});
export type DyHelpReplyDraftResult = z.infer<typeof zDyHelpReplyDraftResult>;

export const zDyConversationTriageInput = z.strictObject({
  conversationId: zId,
  locale: zDyTriageLocale.optional(),
  force: z.boolean().optional(),
});
export type DyConversationTriageInput = z.infer<typeof zDyConversationTriageInput>;

export const zDyConversationTriageResult = z.strictObject({
  ai: z.enum(DY_TRIAGE_AI_STATES),
  persisted: z.boolean(),
  triage: zDyConversationTriage,
});
export type DyConversationTriageResult = z.infer<typeof zDyConversationTriageResult>;

export const zDyConversationTriageGetInput = z.strictObject({
  conversationId: zId,
});
export type DyConversationTriageGetInput = z.infer<typeof zDyConversationTriageGetInput>;

export const zDyConversationTriageGetResult = z.strictObject({
  triage: zDyConversationTriage.nullable(),
});
export type DyConversationTriageGetResult = z.infer<typeof zDyConversationTriageGetResult>;

// The hot buying leads among the listed conversations (#13721): a read for the Inbox list, so a person sees who to answer
// first without opening every thread. No model call, no write; a thread the caller may not read is simply left out.
export const DY_HOT_LEADS_BATCH_MAX = 50;
export const DY_HOT_LEAD_INTENTS = ['sales_lead', 'pricing_quote'] as const;
export type DyHotLeadIntent = (typeof DY_HOT_LEAD_INTENTS)[number];

export const zDyHotLeadsInput = z.strictObject({
  conversationIds: z.array(zId).min(1).max(DY_HOT_LEADS_BATCH_MAX),
});
export type DyHotLeadsInput = z.infer<typeof zDyHotLeadsInput>;

export const zDyHotLead = z.strictObject({
  conversationId: zId,
  intent: z.enum(DY_HOT_LEAD_INTENTS),
  score: z.number().int().min(0).max(100),
});
export type DyHotLead = z.infer<typeof zDyHotLead>;

export const zDyHotLeadsResult = z.strictObject({
  leads: z.array(zDyHotLead).max(DY_HOT_LEADS_BATCH_MAX),
});
export type DyHotLeadsResult = z.infer<typeof zDyHotLeadsResult>;

export const zDyConversationTriageSaveInput = z.strictObject({
  conversationId: zId,
  triage: zDyConversationTriage,
  expectedInboundHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type DyConversationTriageSaveInput = z.infer<typeof zDyConversationTriageSaveInput>;

// ---- Slice 2 (#13463): Stale-deal detection, safe internal priority/tag triage & 1-tap follow-up drafts ----

export const DY_STALE_DEAL_DAYS_DEFAULT = 5;
export const DY_STALE_DEAL_DAYS_MIN = 1;
export const DY_STALE_DEAL_DAYS_MAX = 60;
export const DY_STALE_DEALS_LIST_MAX = 100;
export const DY_STALE_DEALS_TRIAGE_BATCH_MAX = 50;

export const DY_STALE_DEAL_PRIORITIES = ['high', 'medium', 'low'] as const;
export type DyStaleDealPriority = (typeof DY_STALE_DEAL_PRIORITIES)[number];

export const DY_STALE_DEAL_TAGS = [
  'stale-deal',
  'high-value',
  'past-close',
  'quote-waiting',
  'needs-followup',
  're-engage',
] as const;
export type DyStaleDealTag = (typeof DY_STALE_DEAL_TAGS)[number];

export const DY_STALE_DEAL_TAGS_MAX = 4;

export const DY_DEAL_FOLLOWUP_CHANNELS = ['email', 'chat'] as const;
export type DyDealFollowupChannel = (typeof DY_DEAL_FOLLOWUP_CHANNELS)[number];

export const DY_DEAL_FOLLOWUP_SUBJECT_MAX = 160;
export const DY_DEAL_FOLLOWUP_DRAFT_MAX = 1_800;

export const DY_DEAL_FOLLOWUP_BLOCKED_REASONS = [
  'closed_deal',
  'suppressed',
  'guard_paused',
] as const;
export type DyDealFollowupBlockedReason = (typeof DY_DEAL_FOLLOWUP_BLOCKED_REASONS)[number];

export const DY_DEAL_FOLLOWUP_AI_STATES = [
  'used',
  'off',
  'words_off',
  'budget',
  'busy',
  'refused',
  'failed',
  'closed_deal',
  'suppressed',
  'guard_paused',
] as const;
export type DyDealFollowupAiState = (typeof DY_DEAL_FOLLOWUP_AI_STATES)[number];

export const zDyStaleDealTag = z.enum(DY_STALE_DEAL_TAGS);

export const zDyStaleDealTriage = z.strictObject({
  priority: z.enum(DY_STALE_DEAL_PRIORITIES),
  idleDays: z.number().int().min(0),
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  tags: z.array(zDyStaleDealTag).max(DY_STALE_DEAL_TAGS_MAX),
  activityWatermark: z.iso.datetime({ offset: true }),
  triagedAt: z.iso.datetime({ offset: true }),
});
export type DyStaleDealTriage = z.infer<typeof zDyStaleDealTriage>;

export const zDyStaleDealThresholdGetInput = z.strictObject({});
export type DyStaleDealThresholdGetInput = z.infer<typeof zDyStaleDealThresholdGetInput>;

export const zDyStaleDealThreshold = z.strictObject({
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  isDefault: z.boolean(),
});
export type DyStaleDealThreshold = z.infer<typeof zDyStaleDealThreshold>;

export const zDyStaleDealThresholdSetInput = z.strictObject({
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
});
export type DyStaleDealThresholdSetInput = z.infer<typeof zDyStaleDealThresholdSetInput>;

export const zDyStaleDealItem = z.strictObject({
  dealId: zId,
  title: z.string().min(1).max(200),
  partyId: zId,
  partyName: z.string().min(1).max(300),
  partyEmail: z.string().max(320).nullable(),
  stageId: zId,
  stageName: z.string().min(1).max(120),
  amount: zDealAmount,
  currency: zDealCurrency,
  expectedClose: zLocalDate.nullable(),
  ownerUserId: zId.nullable(),
  lastActivityAt: z.iso.datetime({ offset: true }),
  idleDays: z.number().int().min(0),
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  isOverdue: z.boolean(),
  hasUnansweredQuote: z.boolean(),
  priority: z.enum(DY_STALE_DEAL_PRIORITIES),
  tags: z.array(zDyStaleDealTag).max(DY_STALE_DEAL_TAGS_MAX),
  triage: zDyStaleDealTriage.nullable(),
});
export type DyStaleDealItem = z.infer<typeof zDyStaleDealItem>;

export const zDyStaleDealsListInput = z.strictObject({
  scope: z.enum(['mine', 'all']).optional(),
  limit: z.number().int().min(1).max(DY_STALE_DEALS_LIST_MAX).optional(),
});
export type DyStaleDealsListInput = z.infer<typeof zDyStaleDealsListInput>;

export const zDyStaleDealsListResult = z.strictObject({
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  isDefaultThreshold: z.boolean(),
  emailGuardPaused: z.boolean(),
  excludedSuppressedCount: z.number().int().min(0),
  items: z.array(zDyStaleDealItem),
});
export type DyStaleDealsListResult = z.infer<typeof zDyStaleDealsListResult>;

export const zDyStaleDealsTriageInput = z.strictObject({
  dealIds: z.array(zId).max(DY_STALE_DEALS_TRIAGE_BATCH_MAX).optional(),
  force: z.boolean().optional(),
});
export type DyStaleDealsTriageInput = z.infer<typeof zDyStaleDealsTriageInput>;

export const zDyStaleDealsTriageResult = z.strictObject({
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  emailGuardPaused: z.boolean(),
  triagedCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  items: z.array(zDyStaleDealItem),
});
export type DyStaleDealsTriageResult = z.infer<typeof zDyStaleDealsTriageResult>;

export const zDyDealFollowupDraftInput = z.strictObject({
  dealId: zId,
  channel: z.enum(DY_DEAL_FOLLOWUP_CHANNELS).optional(),
  locale: zDyTriageLocale.optional(),
});
export type DyDealFollowupDraftInput = z.infer<typeof zDyDealFollowupDraftInput>;

export const zDyDealFollowupDraftResult = z.strictObject({
  dealId: zId,
  dealTitle: z.string().min(1).max(200),
  partyName: z.string().min(1).max(300),
  partyEmail: z.string().max(320).nullable(),
  amount: zDealAmount,
  currency: zDealCurrency,
  idleDays: z.number().int().min(0),
  thresholdDays: z.number().int().min(DY_STALE_DEAL_DAYS_MIN).max(DY_STALE_DEAL_DAYS_MAX),
  channel: z.enum(DY_DEAL_FOLLOWUP_CHANNELS),
  ai: z.enum(DY_DEAL_FOLLOWUP_AI_STATES),
  tainted: z.boolean(),
  eligible: z.boolean(),
  blockedReason: z.enum(DY_DEAL_FOLLOWUP_BLOCKED_REASONS).nullable(),
  subject: z.string().max(DY_DEAL_FOLLOWUP_SUBJECT_MAX).nullable(),
  draft: z.string().max(DY_DEAL_FOLLOWUP_DRAFT_MAX).nullable(),
  triage: zDyStaleDealTriage.nullable(),
});
export type DyDealFollowupDraftResult = z.infer<typeof zDyDealFollowupDraftResult>;
