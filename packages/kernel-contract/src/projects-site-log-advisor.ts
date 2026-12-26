// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 3 (#12367): Metered @Vy (gm) Weekly Field Progress Report &
// Blocker Escalation Advisor contract schemas.
// Strict closed enums, bounded scan/proposal caps, client-safe draft isolation,
// tainted=true, humanApprovalRequired=true.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_SITE_LOG_ADVISOR_WINDOW_DAYS = [7, 14, 30] as const;
export type ProjectSiteLogAdvisorWindowDays = (typeof PROJECT_SITE_LOG_ADVISOR_WINDOW_DAYS)[number];
export const zProjectSiteLogAdvisorWindowDays = z.union([
  z.literal(7),
  z.literal(14),
  z.literal(30),
]);

export const PROJECT_SITE_LOG_ADVISOR_LOGS_SCAN_MAX = 30;
export const PROJECT_SITE_LOG_ADVISOR_LINKED_TASKS_SCAN_MAX = 50;
export const PROJECT_SITE_LOG_ADVISOR_PROMPT_LOGS_MAX = 20;
export const PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_SITE_LOG_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX = 10;

export const PROJECT_SITE_LOG_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectSiteLogAdvisorPriority = (typeof PROJECT_SITE_LOG_ADVISOR_PRIORITIES)[number];
export const zProjectSiteLogAdvisorPriority = z.enum(PROJECT_SITE_LOG_ADVISOR_PRIORITIES);

export const PROJECT_SITE_LOG_ADVISOR_PROPOSAL_KINDS = [
  'blocker',
  'safety',
  'weather_delay',
  'follow_up',
] as const;
export type ProjectSiteLogAdvisorProposalKind =
  (typeof PROJECT_SITE_LOG_ADVISOR_PROPOSAL_KINDS)[number];
export const zProjectSiteLogAdvisorProposalKind = z.enum(PROJECT_SITE_LOG_ADVISOR_PROPOSAL_KINDS);

export const PROJECT_SITE_LOG_ADVISOR_FLAG_CODES = [
  'NO_LOGS_IN_WINDOW',
  'BLOCKERS_REPORTED',
  'SAFETY_NOTES_REPORTED',
  'SEVERE_WEATHER_IMPACT',
  'UNPUBLISHED_DRAFTS',
  'NO_PORTAL_VISIBLE_LOGS',
  'MISSING_PHOTO_EVIDENCE',
] as const;
export type ProjectSiteLogAdvisorFlagCode = (typeof PROJECT_SITE_LOG_ADVISOR_FLAG_CODES)[number];
export const zProjectSiteLogAdvisorFlagCode = z.enum(PROJECT_SITE_LOG_ADVISOR_FLAG_CODES);

export const PROJECT_SITE_LOG_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectSiteLogAdvisorAiState = (typeof PROJECT_SITE_LOG_ADVISOR_AI_STATES)[number];
export const zProjectSiteLogAdvisorAiState = z.enum(PROJECT_SITE_LOG_ADVISOR_AI_STATES);

export const PROJECT_SITE_LOG_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectSiteLogAdvisorFallbackReason =
  (typeof PROJECT_SITE_LOG_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectSiteLogAdvisorFallbackReason = z.enum(
  PROJECT_SITE_LOG_ADVISOR_FALLBACK_REASONS,
);

export const zProjectSiteLogAdvisorInput = z.strictObject({
  projectId: zId,
  windowDays: zProjectSiteLogAdvisorWindowDays.default(7),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectSiteLogAdvisorInput = z.input<typeof zProjectSiteLogAdvisorInput>;

export const zProjectSiteLogAdvisorStats = z.strictObject({
  windowDays: zProjectSiteLogAdvisorWindowDays,
  logCount: z.number().int().nonnegative(),
  publishedCount: z.number().int().nonnegative(),
  portalVisibleCount: z.number().int().nonnegative(),
  totalCrewManDays: z.number().int().nonnegative(),
  avgCrewCount: z.number().int().nonnegative(),
  severeWeatherDays: z.number().int().nonnegative(),
  blockerLogCount: z.number().int().nonnegative(),
  safetyLogCount: z.number().int().nonnegative(),
  photoCount: z.number().int().nonnegative(),
  portalVisiblePhotoCount: z.number().int().nonnegative(),
  beforePhotoCount: z.number().int().nonnegative(),
  afterPhotoCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
});
export type ProjectSiteLogAdvisorStats = z.infer<typeof zProjectSiteLogAdvisorStats>;

export const zProjectSiteLogAdvisorTaskProposal = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(600),
  kind: zProjectSiteLogAdvisorProposalKind,
  priority: zProjectSiteLogAdvisorPriority,
  siteLogIds: z
    .array(zId)
    .min(1)
    .max(PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX),
  logDates: z
    .array(zLocalDate)
    .min(1)
    .max(PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX),
  rationale: z.string().min(1).max(260),
});
export type ProjectSiteLogAdvisorTaskProposal = z.infer<
  typeof zProjectSiteLogAdvisorTaskProposal
>;

export const zProjectSiteLogAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  asOfDate: zLocalDate,
  windowDays: zProjectSiteLogAdvisorWindowDays,
  fromDate: zLocalDate,
  toDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectSiteLogAdvisorAiState,
  fallbackReason: zProjectSiteLogAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.site_log_advisor'),
  summary: z.string().min(1).max(600),
  stats: zProjectSiteLogAdvisorStats,
  highlights: z
    .array(z.string().min(1).max(260))
    .max(PROJECT_SITE_LOG_ADVISOR_HIGHLIGHTS_MAX),
  workCompletedSummary: z.string().min(1).max(800),
  weatherCrewImpact: z.string().min(1).max(400),
  photoEvidenceSummary: z.string().min(1).max(400),
  clientUpdateDraft: z.string().min(1).max(1600),
  taskProposals: z
    .array(zProjectSiteLogAdvisorTaskProposal)
    .max(PROJECT_SITE_LOG_ADVISOR_PROPOSALS_MAX),
  verifiedFlagCodes: z.array(zProjectSiteLogAdvisorFlagCode),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectSiteLogAdvisorResult = z.infer<typeof zProjectSiteLogAdvisorResult>;

export const zProjectSiteLogApplyProposalInput = z.strictObject({
  projectId: zId,
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(10_000).optional(),
  kind: zProjectSiteLogAdvisorProposalKind.default('blocker'),
  priority: zProjectSiteLogAdvisorPriority.default('high'),
  siteLogIds: z
    .array(zId)
    .min(1)
    .max(PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectSiteLogApplyProposalInput = z.input<typeof zProjectSiteLogApplyProposalInput>;

export const zProjectSiteLogApplyProposalResult = z.strictObject({
  taskId: zId,
  siteLogIds: z
    .array(zId)
    .min(1)
    .max(PROJECT_SITE_LOG_ADVISOR_LOGS_PER_PROPOSAL_MAX),
  tainted: z.literal(true),
});
export type ProjectSiteLogApplyProposalResult = z.infer<
  typeof zProjectSiteLogApplyProposalResult
>;
