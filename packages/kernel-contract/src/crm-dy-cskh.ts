// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Automation Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// Shared contracts for org-scoped Help Center RAG cited reply drafts and automatic safe
// internal lead intent classification, fit scoring (0-100), rationale, and tagging.
// Owner Decision A2: safe internal triage writes run via Runtime.execute(); every outbound
// customer message requires explicit human 1-tap insert/send approval (AI never auto-sends).
import { z } from 'zod';
import { zId } from './schemas.ts';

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

export const zDyConversationTriageSaveInput = z.strictObject({
  conversationId: zId,
  triage: zDyConversationTriage,
});
export type DyConversationTriageSaveInput = z.infer<typeof zDyConversationTriageSaveInput>;
