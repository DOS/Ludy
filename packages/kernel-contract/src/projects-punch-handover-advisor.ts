// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 3 (#12815): Metered @Vy (gm) Handover Readiness & Snag Triage
// Advisor contract schemas for Project Punch List, Site Verification Photos, and Client
// Handover Sign-Off.
// Strict closed enums, bounded scan/proposal caps, server-computed readiness verdict & stats,
// tainted=true, and humanApprovalRequired=true on both top-level results and proposals.
// Strict action allowlist: create_remediation_task | add_punch_item_draft only (NEVER handover
// sign/void/markReady, NEVER punch delete/verify/waive, NEVER money/expense mutations).
import { z } from 'zod';
import {
  PROJECT_PUNCH_ITEM_CODE_MAX,
  PROJECT_PUNCH_ITEM_LOCATION_MAX,
  PROJECT_HANDOVER_NUMBER_MAX,
  zProjectPunchItemSeverity,
} from './projects-punch-handover.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_PUNCH_HANDOVER_ADVISOR_PUNCH_ITEMS_SCAN_MAX = 100;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_HANDOVERS_SCAN_MAX = 30;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_PUNCH_ITEMS_MAX = 30;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_PROMPT_HANDOVERS_MAX = 15;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_FINDINGS_MAX = 20;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_PUNCH_HANDOVER_ADVISOR_STALE_READY_DAYS = 7;

export const PROJECT_PUNCH_HANDOVER_ADVISOR_VERDICTS = ['ready', 'caution', 'blocked'] as const;
export type ProjectPunchHandoverAdvisorVerdict =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_VERDICTS)[number];
export const zProjectPunchHandoverAdvisorVerdict = z.enum(PROJECT_PUNCH_HANDOVER_ADVISOR_VERDICTS);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectPunchHandoverAdvisorSeverity =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_SEVERITIES)[number];
export const zProjectPunchHandoverAdvisorSeverity = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_SEVERITIES,
);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectPunchHandoverAdvisorPriority =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_PRIORITIES)[number];
export const zProjectPunchHandoverAdvisorPriority = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_PRIORITIES,
);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSAL_KINDS = [
  'create_remediation_task',
  'add_punch_item_draft',
] as const;
export type ProjectPunchHandoverAdvisorProposalKind =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSAL_KINDS)[number];
export const zProjectPunchHandoverAdvisorProposalKind = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSAL_KINDS,
);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_FLAG_CODES = [
  'NO_PUNCH_OR_HANDOVERS',
  'READY_FOR_SIGN_OFF',
  'OPEN_CRITICAL_SNAGS',
  'MISSING_VERIFICATION_PHOTO',
  'OVERDUE_PUNCH_ITEMS',
  'UNASSIGNED_OPEN_SNAG',
  'READY_FOR_VERIFY_BACKLOG',
  'UNSIGNED_READY_HANDOVER',
  'HANDOVER_READY_WITH_OPEN_CRITICAL',
  'HANDOVER_MISSING_CLIENT_DETAILS',
  'STALE_READY_HANDOVER',
  'NO_HANDOVER_DRAFT',
] as const;
export type ProjectPunchHandoverAdvisorFlagCode =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_FLAG_CODES)[number];
export const zProjectPunchHandoverAdvisorFlagCode = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_FLAG_CODES,
);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectPunchHandoverAdvisorAiState =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_AI_STATES)[number];
export const zProjectPunchHandoverAdvisorAiState = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_AI_STATES,
);

export const PROJECT_PUNCH_HANDOVER_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectPunchHandoverAdvisorFallbackReason =
  (typeof PROJECT_PUNCH_HANDOVER_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectPunchHandoverAdvisorFallbackReason = z.enum(
  PROJECT_PUNCH_HANDOVER_ADVISOR_FALLBACK_REASONS,
);

export const zProjectPunchHandoverAdvisorInput = z.strictObject({
  projectId: zId,
  punchItemId: zId.optional(),
  handoverId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectPunchHandoverAdvisorInput = z.input<typeof zProjectPunchHandoverAdvisorInput>;

export const zProjectPunchHandoverAdvisorStats = z.strictObject({
  totalPunchItems: z.number().int().nonnegative(),
  openPunchCount: z.number().int().nonnegative(),
  openCriticalCount: z.number().int().nonnegative(),
  openMajorCount: z.number().int().nonnegative(),
  openMinorCount: z.number().int().nonnegative(),
  readyForVerifyCount: z.number().int().nonnegative(),
  verifiedCount: z.number().int().nonnegative(),
  waivedCount: z.number().int().nonnegative(),
  missingVerificationPhotoCount: z.number().int().nonnegative(),
  overdueSnagCount: z.number().int().nonnegative(),
  unassignedOpenCount: z.number().int().nonnegative(),
  totalHandoverCount: z.number().int().nonnegative(),
  draftHandoverCount: z.number().int().nonnegative(),
  unsignedReadyHandoverCount: z.number().int().nonnegative(),
  signedHandoverCount: z.number().int().nonnegative(),
  criticalCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
});
export type ProjectPunchHandoverAdvisorStats = z.infer<typeof zProjectPunchHandoverAdvisorStats>;

export const zProjectPunchHandoverAdvisorFinding = z.strictObject({
  id: z.string().min(1).max(64),
  severity: zProjectPunchHandoverAdvisorSeverity,
  flagCode: zProjectPunchHandoverAdvisorFlagCode,
  punchItemId: zId.nullable(),
  punchItemCode: z.string().min(1).max(PROJECT_PUNCH_ITEM_CODE_MAX).nullable(),
  handoverId: zId.nullable(),
  handoverNumber: z.string().min(1).max(PROJECT_HANDOVER_NUMBER_MAX).nullable(),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(500),
});
export type ProjectPunchHandoverAdvisorFinding = z.infer<
  typeof zProjectPunchHandoverAdvisorFinding
>;

export const zProjectPunchHandoverAdvisorProposal = z.strictObject({
  id: z.string().min(1).max(64),
  kind: zProjectPunchHandoverAdvisorProposalKind,
  priority: zProjectPunchHandoverAdvisorPriority,
  punchItemId: zId.nullable(),
  punchItemCode: z.string().min(1).max(PROJECT_PUNCH_ITEM_CODE_MAX).nullable(),
  handoverId: zId.nullable(),
  handoverNumber: z.string().min(1).max(PROJECT_HANDOVER_NUMBER_MAX).nullable(),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(800),
  rationale: z.string().min(1).max(260),
  location: z.string().max(PROJECT_PUNCH_ITEM_LOCATION_MAX).default(''),
  severity: zProjectPunchItemSeverity.default('major'),
  flagCodes: z.array(zProjectPunchHandoverAdvisorFlagCode).min(1).max(6),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectPunchHandoverAdvisorProposal = z.infer<
  typeof zProjectPunchHandoverAdvisorProposal
>;

export const zProjectPunchHandoverAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  punchItemId: zId.nullable(),
  handoverId: zId.nullable(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectPunchHandoverAdvisorAiState,
  fallbackReason: zProjectPunchHandoverAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.punch_handover_advisor'),
  verdict: zProjectPunchHandoverAdvisorVerdict,
  summary: z.string().min(1).max(600),
  stats: zProjectPunchHandoverAdvisorStats,
  highlights: z
    .array(z.string().min(1).max(260))
    .max(PROJECT_PUNCH_HANDOVER_ADVISOR_HIGHLIGHTS_MAX),
  findings: z
    .array(zProjectPunchHandoverAdvisorFinding)
    .max(PROJECT_PUNCH_HANDOVER_ADVISOR_FINDINGS_MAX),
  handoverChecklistDraft: z.string().min(1).max(1600),
  proposals: z
    .array(zProjectPunchHandoverAdvisorProposal)
    .max(PROJECT_PUNCH_HANDOVER_ADVISOR_PROPOSALS_MAX),
  verifiedFlagCodes: z.array(zProjectPunchHandoverAdvisorFlagCode),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectPunchHandoverAdvisorResult = z.infer<
  typeof zProjectPunchHandoverAdvisorResult
>;

export const zProjectPunchHandoverApplyProposalInput = z.strictObject({
  projectId: zId,
  punchItemId: zId.nullable().optional(),
  handoverId: zId.nullable().optional(),
  kind: zProjectPunchHandoverAdvisorProposalKind.default('create_remediation_task'),
  title: z.string().trim().min(1).max(200).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(4000).refine(noNul, 'NUL is not allowed').optional(),
  location: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_LOCATION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  severity: zProjectPunchItemSeverity.default('major'),
  priority: zProjectPunchHandoverAdvisorPriority.default('high'),
  flagCodes: z.array(zProjectPunchHandoverAdvisorFlagCode).min(1).max(6).optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectPunchHandoverApplyProposalInput = z.input<
  typeof zProjectPunchHandoverApplyProposalInput
>;

export const zProjectPunchHandoverApplyProposalResult = z.strictObject({
  taskId: zId.nullable(),
  createdPunchItemId: zId.nullable(),
  createdPunchItemCode: z.string().max(PROJECT_PUNCH_ITEM_CODE_MAX).nullable(),
  punchItemId: zId.nullable(),
  handoverId: zId.nullable(),
  kind: zProjectPunchHandoverAdvisorProposalKind,
  tainted: z.literal(true),
});
export type ProjectPunchHandoverApplyProposalResult = z.infer<
  typeof zProjectPunchHandoverApplyProposalResult
>;
