// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic + AI Lead Scoring Rules and Hot-Lead Priority Queue (#13109, Wave J2):
// - Zero-setup SME Vietnamese default rules across inbox, catalog/waitlist, booking, email, quote, and repeat paid orders
// - Deterministic 0..100 scoring with automatic recency decay, hot/warm/cold tiering, and top-factor explanations
// - Indexed paginated Hot Leads priority queue for Contacts & Deals
// - Metered Dy "why hot" brief + approval-gated follow-up draft / CRM task proposal with 100% deterministic AI-off fallback
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const LEAD_SCORE_SIGNAL_TYPES = [
  'inbox_reply',
  'catalog_checkout',
  'restock_waitlist',
  'booking_scheduled',
  'email_engagement',
  'quote_viewed',
  'quote_requested',
  'repeat_paid_order',
  'email_bounced',
] as const;
export type LeadScoreSignalType = (typeof LEAD_SCORE_SIGNAL_TYPES)[number];
export const zLeadScoreSignalType = z.enum(LEAD_SCORE_SIGNAL_TYPES);

export const LEAD_SCORE_TIERS = ['hot', 'warm', 'cold'] as const;
export type LeadScoreTier = (typeof LEAD_SCORE_TIERS)[number];
export const zLeadScoreTier = z.enum(LEAD_SCORE_TIERS);

export const LEAD_SCORE_MIN = 0;
export const LEAD_SCORE_MAX = 100;
export const LEAD_SCORE_HOT_THRESHOLD = 70;
export const LEAD_SCORE_WARM_THRESHOLD = 35;
export const LEAD_SCORE_SURGE_DELTA_MIN = 15;
export const LEAD_SCORE_RULE_POINTS_MIN = -100;
export const LEAD_SCORE_RULE_POINTS_MAX = 100;
export const LEAD_SCORE_DECAY_DAYS_MIN = 1;
export const LEAD_SCORE_DECAY_DAYS_MAX = 365;
export const LEAD_SCORE_TOP_FACTORS_MAX = 10;
export const LEAD_SCORE_QUEUE_LIMIT_DEFAULT = 25;
export const LEAD_SCORE_QUEUE_LIMIT_MAX = 100;
export const LEAD_SCORE_RECOMPUTE_BATCH_MAX = 250;

export const LEAD_SCORE_AI_OUTCOMES = ['used', 'off', 'busy', 'budget', 'refused', 'failed'] as const;
export type LeadScoreAiOutcome = (typeof LEAD_SCORE_AI_OUTCOMES)[number];
export const zLeadScoreAiOutcome = z.enum(LEAD_SCORE_AI_OUTCOMES);

export const LEAD_SCORE_FOLLOWUP_ACTIONS = ['message', 'task', 'quote'] as const;
export type LeadScoreFollowupAction = (typeof LEAD_SCORE_FOLLOWUP_ACTIONS)[number];
export const zLeadScoreFollowupAction = z.enum(LEAD_SCORE_FOLLOWUP_ACTIONS);

export interface LeadScoreRuleSeed {
  readonly signalType: LeadScoreSignalType;
  readonly points: number;
  readonly decayDays: number;
  readonly active: boolean;
  readonly position: number;
}

/** Smart Vietnamese SME default lead scoring rules out of the box (zero manual setup). */
export const DEFAULT_VN_LEAD_SCORE_RULES: readonly LeadScoreRuleSeed[] = [
  { signalType: 'inbox_reply', points: 25, decayDays: 14, active: true, position: 0 },
  { signalType: 'catalog_checkout', points: 30, decayDays: 21, active: true, position: 1 },
  { signalType: 'quote_requested', points: 30, decayDays: 21, active: true, position: 2 },
  { signalType: 'quote_viewed', points: 20, decayDays: 14, active: true, position: 3 },
  { signalType: 'booking_scheduled', points: 25, decayDays: 14, active: true, position: 4 },
  { signalType: 'restock_waitlist', points: 20, decayDays: 30, active: true, position: 5 },
  { signalType: 'repeat_paid_order', points: 25, decayDays: 90, active: true, position: 6 },
  { signalType: 'email_engagement', points: 10, decayDays: 21, active: true, position: 7 },
  { signalType: 'email_bounced', points: -25, decayDays: 90, active: true, position: 8 },
] as const;

export function tierForLeadScore(score: number): LeadScoreTier {
  if (score >= LEAD_SCORE_HOT_THRESHOLD) return 'hot';
  if (score >= LEAD_SCORE_WARM_THRESHOLD) return 'warm';
  return 'cold';
}

export const zLeadScoreFactor = z.strictObject({
  signalType: zLeadScoreSignalType,
  points: z.number().int().min(LEAD_SCORE_RULE_POINTS_MIN).max(LEAD_SCORE_RULE_POINTS_MAX),
  rawPoints: z.number().int().min(LEAD_SCORE_RULE_POINTS_MIN).max(LEAD_SCORE_RULE_POINTS_MAX),
  decayFactor: z.number().min(0).max(1),
  count: z.number().int().min(1).max(10_000),
  lastOccurredAt: z.string(),
});
export type LeadScoreFactor = z.infer<typeof zLeadScoreFactor>;

export const zLeadScoreRuleItem = z.strictObject({
  id: zId.nullable(),
  signalType: zLeadScoreSignalType,
  points: z.number().int().min(LEAD_SCORE_RULE_POINTS_MIN).max(LEAD_SCORE_RULE_POINTS_MAX),
  decayDays: z.number().int().min(LEAD_SCORE_DECAY_DAYS_MIN).max(LEAD_SCORE_DECAY_DAYS_MAX),
  active: z.boolean(),
  position: z.number().int().min(0).max(100),
  isDefault: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type LeadScoreRuleItem = z.infer<typeof zLeadScoreRuleItem>;

export const zLeadScoreRulesListInput = z.strictObject({});
export type LeadScoreRulesListInput = z.infer<typeof zLeadScoreRulesListInput>;

export const zLeadScoreRulesListResult = z.strictObject({
  rules: z.array(zLeadScoreRuleItem),
  customized: z.boolean(),
});
export type LeadScoreRulesListResult = z.infer<typeof zLeadScoreRulesListResult>;

export const zLeadScoreRulePatch = z.strictObject({
  signalType: zLeadScoreSignalType,
  points: z.number().int().min(LEAD_SCORE_RULE_POINTS_MIN).max(LEAD_SCORE_RULE_POINTS_MAX),
  decayDays: z.number().int().min(LEAD_SCORE_DECAY_DAYS_MIN).max(LEAD_SCORE_DECAY_DAYS_MAX),
  active: z.boolean(),
});
export type LeadScoreRulePatch = z.infer<typeof zLeadScoreRulePatch>;

export const zLeadScoreRulesSaveInput = z.strictObject({
  rules: z.array(zLeadScoreRulePatch).min(1).max(LEAD_SCORE_SIGNAL_TYPES.length),
});
export type LeadScoreRulesSaveInput = z.infer<typeof zLeadScoreRulesSaveInput>;

export const zLeadScoreRulesSaveResult = z.strictObject({
  rules: z.array(zLeadScoreRuleItem),
  recomputed: z.number().int().min(0),
});
export type LeadScoreRulesSaveResult = z.infer<typeof zLeadScoreRulesSaveResult>;

export const zLeadScoreRulesResetInput = z.strictObject({});
export type LeadScoreRulesResetInput = z.infer<typeof zLeadScoreRulesResetInput>;

export const zLeadScoreRulesResetResult = z.strictObject({
  rules: z.array(zLeadScoreRuleItem),
  recomputed: z.number().int().min(0),
});
export type LeadScoreRulesResetResult = z.infer<typeof zLeadScoreRulesResetResult>;

export const zLeadScoreQueueListInput = z.strictObject({
  tier: z.enum(['all', ...LEAD_SCORE_TIERS]).optional(),
  surgingOnly: z.boolean().optional(),
  search: z.string().trim().max(120).optional(),
  limit: z.number().int().min(1).max(LEAD_SCORE_QUEUE_LIMIT_MAX).optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
});
export type LeadScoreQueueListInput = z.infer<typeof zLeadScoreQueueListInput>;

export const zHotLeadQueueItem = z.strictObject({
  partyId: zId,
  partyName: z.string(),
  partyKind: z.enum(['person', 'organization']),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  score: z.number().int().min(LEAD_SCORE_MIN).max(LEAD_SCORE_MAX),
  previousScore: z.number().int().min(LEAD_SCORE_MIN).max(LEAD_SCORE_MAX),
  scoreDelta: z.number().int().min(-LEAD_SCORE_MAX).max(LEAD_SCORE_MAX),
  tier: zLeadScoreTier,
  topFactors: z.array(zLeadScoreFactor).max(LEAD_SCORE_TOP_FACTORS_MAX),
  lastSignalAt: z.string().nullable(),
  computedAt: z.string(),
  openDealCount: z.number().int().min(0),
  latestDealId: zId.nullable(),
  latestDealTitle: z.string().nullable(),
  latestConversationId: zId.nullable(),
});
export type HotLeadQueueItem = z.infer<typeof zHotLeadQueueItem>;

export const zLeadScoreQueueCounts = z.strictObject({
  all: z.number().int().min(0),
  hot: z.number().int().min(0),
  warm: z.number().int().min(0),
  cold: z.number().int().min(0),
  surging: z.number().int().min(0),
});
export type LeadScoreQueueCounts = z.infer<typeof zLeadScoreQueueCounts>;

export const zLeadScoreQueueListResult = z.strictObject({
  items: z.array(zHotLeadQueueItem),
  counts: zLeadScoreQueueCounts,
  total: z.number().int().min(0),
  hasMore: z.boolean(),
  nextOffset: z.number().int().min(0).nullable(),
  lastComputedAt: z.string().nullable(),
});
export type LeadScoreQueueListResult = z.infer<typeof zLeadScoreQueueListResult>;

export const zLeadScorePartyGetInput = z.strictObject({
  partyId: zId,
});
export type LeadScorePartyGetInput = z.infer<typeof zLeadScorePartyGetInput>;

export const zLeadScorePartyGetResult = z.strictObject({
  partyId: zId,
  score: z.number().int().min(LEAD_SCORE_MIN).max(LEAD_SCORE_MAX),
  previousScore: z.number().int().min(LEAD_SCORE_MIN).max(LEAD_SCORE_MAX),
  scoreDelta: z.number().int().min(-LEAD_SCORE_MAX).max(LEAD_SCORE_MAX),
  tier: zLeadScoreTier,
  topFactors: z.array(zLeadScoreFactor).max(LEAD_SCORE_TOP_FACTORS_MAX),
  lastSignalAt: z.string().nullable(),
  computedAt: z.string(),
});
export type LeadScorePartyGetResult = z.infer<typeof zLeadScorePartyGetResult>;

export const zLeadScoreRecomputeInput = z.strictObject({
  partyId: zId.optional(),
  limit: z.number().int().min(1).max(LEAD_SCORE_RECOMPUTE_BATCH_MAX).optional(),
  onlyStaleBefore: z.iso.datetime({ offset: true }).optional(),
});
export type LeadScoreRecomputeInput = z.infer<typeof zLeadScoreRecomputeInput>;

export const zLeadScoreRecomputeResult = z.strictObject({
  recomputed: z.number().int().min(0),
  hotCount: z.number().int().min(0),
  warmCount: z.number().int().min(0),
  coldCount: z.number().int().min(0),
});
export type LeadScoreRecomputeResult = z.infer<typeof zLeadScoreRecomputeResult>;

export const zLeadScoreSuggestFollowupInput = z.strictObject({
  partyId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type LeadScoreSuggestFollowupInput = z.infer<typeof zLeadScoreSuggestFollowupInput>;

export const zLeadScoreSuggestFollowupResult = z.strictObject({
  ai: zLeadScoreAiOutcome,
  tainted: z.boolean(),
  partyId: zId,
  partyName: z.string(),
  score: z.number().int().min(LEAD_SCORE_MIN).max(LEAD_SCORE_MAX),
  scoreDelta: z.number().int().min(-LEAD_SCORE_MAX).max(LEAD_SCORE_MAX),
  tier: zLeadScoreTier,
  whyHotBrief: z.string(),
  suggestedAction: zLeadScoreFollowupAction,
  draftSubject: z.string(),
  draftBody: z.string(),
  suggestedTaskTitle: z.string(),
  approvalRequired: z.literal(true),
});
export type LeadScoreSuggestFollowupResult = z.infer<typeof zLeadScoreSuggestFollowupResult>;

export const zLeadScoreCreateFollowupTaskInput = z.strictObject({
  partyId: zId,
  dealId: zId.optional(),
  title: z.string().trim().min(1).max(200),
  dueOn: zLocalDate.optional(),
  notes: z.string().trim().max(1000).optional(),
});
export type LeadScoreCreateFollowupTaskInput = z.infer<typeof zLeadScoreCreateFollowupTaskInput>;

export const zLeadScoreCreateFollowupTaskResult = z.strictObject({
  activityId: zId,
  partyId: zId,
  dealId: zId.nullable(),
  title: z.string(),
  dueOn: zLocalDate.nullable(),
});
export type LeadScoreCreateFollowupTaskResult = z.infer<typeof zLeadScoreCreateFollowupTaskResult>;
