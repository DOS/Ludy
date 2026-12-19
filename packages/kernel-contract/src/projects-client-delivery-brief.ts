// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Wave 33A Slice 3 (#10461):
// Metered @Vy Client Account Delivery & Renewal Brief (projects.clientDeliveryBrief).
// Leaf file exported via packages/kernel-contract/src/index.ts with zero circular ESM imports.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PROJECT_CLIENT_DELIVERY_BRIEF_MAX_PROJECTS = 10;
export const PROJECT_CLIENT_DELIVERY_BRIEF_MAX_MILESTONES_PER_PROJECT = 3;
export const PROJECT_CLIENT_DELIVERY_BRIEF_SUMMARY_MAX = 800;
export const PROJECT_CLIENT_DELIVERY_BRIEF_BULLET_MAX = 240;
export const PROJECT_CLIENT_DELIVERY_BRIEF_LIST_MAX = 5;

export const PROJECT_CLIENT_DELIVERY_BRIEF_LOCALES = ['vi', 'en'] as const;
export type ProjectClientDeliveryBriefLocale = (typeof PROJECT_CLIENT_DELIVERY_BRIEF_LOCALES)[number];
export const zProjectClientDeliveryBriefLocale = z.enum(PROJECT_CLIENT_DELIVERY_BRIEF_LOCALES);

export const PROJECT_CLIENT_DELIVERY_BRIEF_HEALTH_VERDICTS = ['healthy', 'watch', 'at_risk'] as const;
export type ProjectClientDeliveryBriefHealthVerdict =
  (typeof PROJECT_CLIENT_DELIVERY_BRIEF_HEALTH_VERDICTS)[number];
export const zProjectClientDeliveryBriefHealthVerdict = z.enum(PROJECT_CLIENT_DELIVERY_BRIEF_HEALTH_VERDICTS);

export const PROJECT_CLIENT_DELIVERY_BRIEF_RENEWAL_READINESS = [
  'ready',
  'needs_attention',
  'not_applicable',
] as const;
export type ProjectClientDeliveryBriefRenewalReadiness =
  (typeof PROJECT_CLIENT_DELIVERY_BRIEF_RENEWAL_READINESS)[number];
export const zProjectClientDeliveryBriefRenewalReadiness = z.enum(
  PROJECT_CLIENT_DELIVERY_BRIEF_RENEWAL_READINESS,
);

export const PROJECT_CLIENT_DELIVERY_BRIEF_AI_STATES = [
  'used',
  'empty',
  'forbidden',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type ProjectClientDeliveryBriefAiState = (typeof PROJECT_CLIENT_DELIVERY_BRIEF_AI_STATES)[number];
export const zProjectClientDeliveryBriefAiState = z.enum(PROJECT_CLIENT_DELIVERY_BRIEF_AI_STATES);

export const PROJECT_CLIENT_DELIVERY_BRIEF_FALLBACK_REASONS = [
  'empty',
  'forbidden',
  'ai_off',
  'paused',
  'budget_exceeded',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectClientDeliveryBriefFallbackReason =
  (typeof PROJECT_CLIENT_DELIVERY_BRIEF_FALLBACK_REASONS)[number];
export const zProjectClientDeliveryBriefFallbackReason = z.enum(
  PROJECT_CLIENT_DELIVERY_BRIEF_FALLBACK_REASONS,
);

export const zProjectClientDeliveryBriefInput = z.strictObject({
  partyId: zId,
  locale: zProjectClientDeliveryBriefLocale.optional(),
});
export type ProjectClientDeliveryBriefInput = z.input<typeof zProjectClientDeliveryBriefInput>;

// Strictly client-safe delivery counters: zero budget, cost rate, margin, internal notes, or contact PII.
export const zProjectClientDeliveryBriefMetrics = z.strictObject({
  totalVisible: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  onHoldCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
  overdueProjectCount: z.number().int().nonnegative(),
  overdueTaskCount: z.number().int().nonnegative(),
  overdueMilestoneCount: z.number().int().nonnegative(),
  pendingPortalDocCount: z.number().int().nonnegative(),
  overduePortalDocCount: z.number().int().nonnegative(),
  pendingDeliverableApprovalCount: z.number().int().nonnegative(),
  changesRequestedDeliverableCount: z.number().int().nonnegative(),
  handoverCompletedCount: z.number().int().nonnegative(),
  handoverPublishedCount: z.number().int().nonnegative(),
  avgProgressPct: z.number().int().min(0).max(100),
});
export type ProjectClientDeliveryBriefMetrics = z.infer<typeof zProjectClientDeliveryBriefMetrics>;

export const zProjectClientDeliveryBriefResult = z.strictObject({
  partyId: zId,
  locale: zProjectClientDeliveryBriefLocale,
  aiState: zProjectClientDeliveryBriefAiState,
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: zProjectClientDeliveryBriefFallbackReason.optional(),
  healthVerdict: zProjectClientDeliveryBriefHealthVerdict,
  renewalReadiness: zProjectClientDeliveryBriefRenewalReadiness,
  summary: z.string().max(PROJECT_CLIENT_DELIVERY_BRIEF_SUMMARY_MAX),
  highlights: z
    .array(z.string().max(PROJECT_CLIENT_DELIVERY_BRIEF_BULLET_MAX))
    .max(PROJECT_CLIENT_DELIVERY_BRIEF_LIST_MAX),
  risks: z
    .array(z.string().max(PROJECT_CLIENT_DELIVERY_BRIEF_BULLET_MAX))
    .max(PROJECT_CLIENT_DELIVERY_BRIEF_LIST_MAX),
  nextSteps: z
    .array(z.string().max(PROJECT_CLIENT_DELIVERY_BRIEF_BULLET_MAX))
    .max(PROJECT_CLIENT_DELIVERY_BRIEF_LIST_MAX),
  metrics: zProjectClientDeliveryBriefMetrics,
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectClientDeliveryBriefResult = z.infer<typeof zProjectClientDeliveryBriefResult>;
