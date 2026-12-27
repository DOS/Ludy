// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 3 (#12480): Metered @Vy (gm) Payment Certificate Audit Advisor
// contract schemas for Subcontractor Work Packages & Progress Acceptance Certificates.
// Strict closed enums, decimal-string money fields (zero JS floats), bounded scan/proposal caps,
// tainted=true, and humanApprovalRequired=true on both top-level results and individual proposals.
import { z } from 'zod';
import { zProjectSubcontractCurrency } from './projects-subcontracts.ts';
import { zId, zLocalDate } from './schemas.ts';

const DECIMAL_OUTPUT_2DP_RE = /^-?\d+\.\d{2}$/;
const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_SUBCONTRACT_ADVISOR_PACKAGES_SCAN_MAX = 50;
export const PROJECT_SUBCONTRACT_ADVISOR_CERTS_SCAN_MAX = 100;
export const PROJECT_SUBCONTRACT_ADVISOR_PROMPT_PACKAGES_MAX = 20;
export const PROJECT_SUBCONTRACT_ADVISOR_PROMPT_CERTS_MAX = 30;
export const PROJECT_SUBCONTRACT_ADVISOR_FINDINGS_MAX = 20;
export const PROJECT_SUBCONTRACT_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_SUBCONTRACT_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_SUBCONTRACT_ADVISOR_STALE_DAYS = 7;
export const PROJECT_SUBCONTRACT_ADVISOR_HIGH_CERT_PCT = 90;

export const PROJECT_SUBCONTRACT_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectSubcontractAdvisorSeverity =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_SEVERITIES)[number];
export const zProjectSubcontractAdvisorSeverity = z.enum(PROJECT_SUBCONTRACT_ADVISOR_SEVERITIES);

export const PROJECT_SUBCONTRACT_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectSubcontractAdvisorPriority =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_PRIORITIES)[number];
export const zProjectSubcontractAdvisorPriority = z.enum(PROJECT_SUBCONTRACT_ADVISOR_PRIORITIES);

export const PROJECT_SUBCONTRACT_ADVISOR_PROPOSAL_KINDS = [
  'create_verification_task',
  'create_audit_checklist_task',
] as const;
export type ProjectSubcontractAdvisorProposalKind =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_PROPOSAL_KINDS)[number];
export const zProjectSubcontractAdvisorProposalKind = z.enum(
  PROJECT_SUBCONTRACT_ADVISOR_PROPOSAL_KINDS,
);

export const PROJECT_SUBCONTRACT_ADVISOR_FLAG_CODES = [
  'NO_SUBCONTRACTS',
  'NO_PENDING_CERTS',
  'MISSING_SITE_LOG',
  'DRAFT_SITE_LOG',
  'SITE_LOG_NO_PHOTOS',
  'OVER_CONTRACT_CLAIM',
  'NEAR_CONTRACT_CEILING',
  'RETENTION_BELOW_CONTRACT',
  'BOQ_LINE_ARCHIVED',
  'BOQ_UNALLOCATED',
  'BOQ_HEADROOM_EXCEEDED',
  'STALE_SUBMITTED_CERT',
  'INCOMPLETE_CERT_PERIOD',
] as const;
export type ProjectSubcontractAdvisorFlagCode =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_FLAG_CODES)[number];
export const zProjectSubcontractAdvisorFlagCode = z.enum(PROJECT_SUBCONTRACT_ADVISOR_FLAG_CODES);

export const PROJECT_SUBCONTRACT_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectSubcontractAdvisorAiState =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_AI_STATES)[number];
export const zProjectSubcontractAdvisorAiState = z.enum(PROJECT_SUBCONTRACT_ADVISOR_AI_STATES);

export const PROJECT_SUBCONTRACT_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectSubcontractAdvisorFallbackReason =
  (typeof PROJECT_SUBCONTRACT_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectSubcontractAdvisorFallbackReason = z.enum(
  PROJECT_SUBCONTRACT_ADVISOR_FALLBACK_REASONS,
);

export const zProjectSubcontractAdvisorInput = z.strictObject({
  projectId: zId,
  subcontractId: zId.optional(),
  certificateId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectSubcontractAdvisorInput = z.input<typeof zProjectSubcontractAdvisorInput>;

export const zProjectSubcontractAdvisorStats = z.strictObject({
  currency: zProjectSubcontractCurrency,
  scannedPackageCount: z.number().int().nonnegative(),
  scannedCertCount: z.number().int().nonnegative(),
  pendingCertCount: z.number().int().nonnegative(),
  totalContracted: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalCertified: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalPendingGross: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalPendingNetPayable: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalRemaining: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  criticalCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
  missingEvidenceCertCount: z.number().int().nonnegative(),
  overContractCertCount: z.number().int().nonnegative(),
  retentionAnomalyCertCount: z.number().int().nonnegative(),
  boqRiskCount: z.number().int().nonnegative(),
  staleCertCount: z.number().int().nonnegative(),
});
export type ProjectSubcontractAdvisorStats = z.infer<typeof zProjectSubcontractAdvisorStats>;

export const zProjectSubcontractAdvisorFinding = z.strictObject({
  id: z.string().min(1).max(64),
  severity: zProjectSubcontractAdvisorSeverity,
  flagCode: zProjectSubcontractAdvisorFlagCode,
  subcontractId: zId,
  subcontractCode: z.string().min(1).max(32),
  certificateId: zId.nullable(),
  certNo: z.number().int().min(1).nullable(),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(500),
  affectedAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE).nullable(),
});
export type ProjectSubcontractAdvisorFinding = z.infer<typeof zProjectSubcontractAdvisorFinding>;

export const zProjectSubcontractAdvisorProposal = z.strictObject({
  id: z.string().min(1).max(64),
  kind: zProjectSubcontractAdvisorProposalKind,
  priority: zProjectSubcontractAdvisorPriority,
  subcontractId: zId,
  subcontractCode: z.string().min(1).max(32),
  certificateId: zId.nullable(),
  certNo: z.number().int().min(1).nullable(),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(800),
  rationale: z.string().min(1).max(260),
  flagCodes: z.array(zProjectSubcontractAdvisorFlagCode).min(1).max(6),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectSubcontractAdvisorProposal = z.infer<
  typeof zProjectSubcontractAdvisorProposal
>;

export const zProjectSubcontractAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  subcontractId: zId.nullable(),
  certificateId: zId.nullable(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectSubcontractAdvisorAiState,
  fallbackReason: zProjectSubcontractAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.subcontract_advisor'),
  summary: z.string().min(1).max(600),
  stats: zProjectSubcontractAdvisorStats,
  highlights: z
    .array(z.string().min(1).max(260))
    .max(PROJECT_SUBCONTRACT_ADVISOR_HIGHLIGHTS_MAX),
  findings: z
    .array(zProjectSubcontractAdvisorFinding)
    .max(PROJECT_SUBCONTRACT_ADVISOR_FINDINGS_MAX),
  clarificationChecklistDraft: z.string().min(1).max(1600),
  proposals: z
    .array(zProjectSubcontractAdvisorProposal)
    .max(PROJECT_SUBCONTRACT_ADVISOR_PROPOSALS_MAX),
  verifiedFlagCodes: z.array(zProjectSubcontractAdvisorFlagCode),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectSubcontractAdvisorResult = z.infer<typeof zProjectSubcontractAdvisorResult>;

export const zProjectSubcontractApplyProposalInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  certificateId: zId.nullable().optional(),
  kind: zProjectSubcontractAdvisorProposalKind.default('create_verification_task'),
  title: z.string().trim().min(1).max(300).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(10_000).refine(noNul, 'NUL is not allowed').optional(),
  priority: zProjectSubcontractAdvisorPriority.default('high'),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectSubcontractApplyProposalInput = z.input<
  typeof zProjectSubcontractApplyProposalInput
>;

export const zProjectSubcontractApplyProposalResult = z.strictObject({
  taskId: zId,
  subcontractId: zId,
  certificateId: zId.nullable(),
  kind: zProjectSubcontractAdvisorProposalKind,
  tainted: z.literal(true),
});
export type ProjectSubcontractApplyProposalResult = z.infer<
  typeof zProjectSubcontractApplyProposalResult
>;
