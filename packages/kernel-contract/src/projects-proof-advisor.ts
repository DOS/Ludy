// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 3 (#12230): Metered @Vy (gm) Proof Feedback Consolidation &
// Change-List Proposal Advisor contract schemas.
// Strict closed enums, bounded scan/cluster/proposal caps, tainted=true, humanApprovalRequired=true.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_PROOF_ADVISOR_REVISIONS_SCAN_MAX = 20;
export const PROJECT_PROOF_ADVISOR_PINS_SCAN_MAX = 200;
export const PROJECT_PROOF_ADVISOR_LINKED_TASKS_SCAN_MAX = 50;
export const PROJECT_PROOF_ADVISOR_CLUSTERS_MAX = 8;
export const PROJECT_PROOF_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_PROOF_ADVISOR_HIGHLIGHTS_MAX = 5;
export const PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX = 30;
export const PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX = 20;

export const PROJECT_PROOF_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectProofAdvisorPriority = (typeof PROJECT_PROOF_ADVISOR_PRIORITIES)[number];
export const zProjectProofAdvisorPriority = z.enum(PROJECT_PROOF_ADVISOR_PRIORITIES);

export const PROJECT_PROOF_ADVISOR_CHANGE_KINDS = [
  'minor_fix',
  'revision_request',
  'scope_change',
  'clarification',
] as const;
export type ProjectProofAdvisorChangeKind = (typeof PROJECT_PROOF_ADVISOR_CHANGE_KINDS)[number];
export const zProjectProofAdvisorChangeKind = z.enum(PROJECT_PROOF_ADVISOR_CHANGE_KINDS);

export const PROJECT_PROOF_ADVISOR_FLAG_CODES = [
  'OPEN_PINS_PENDING',
  'NO_OPEN_PINS',
  'CLIENT_TAINTED_FEEDBACK',
  'CHANGES_REQUESTED',
  'UNLINKED_OPEN_PINS',
  'MULTI_REVISION_FEEDBACK',
  'SCOPE_CHANGE_SIGNAL',
] as const;
export type ProjectProofAdvisorFlagCode = (typeof PROJECT_PROOF_ADVISOR_FLAG_CODES)[number];
export const zProjectProofAdvisorFlagCode = z.enum(PROJECT_PROOF_ADVISOR_FLAG_CODES);

export const PROJECT_PROOF_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectProofAdvisorAiState = (typeof PROJECT_PROOF_ADVISOR_AI_STATES)[number];
export const zProjectProofAdvisorAiState = z.enum(PROJECT_PROOF_ADVISOR_AI_STATES);

export const PROJECT_PROOF_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectProofAdvisorFallbackReason =
  (typeof PROJECT_PROOF_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectProofAdvisorFallbackReason = z.enum(PROJECT_PROOF_ADVISOR_FALLBACK_REASONS);

export const zProjectProofAdvisorInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  revisionId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectProofAdvisorInput = z.input<typeof zProjectProofAdvisorInput>;

export const zProjectProofAdvisorStats = z.strictObject({
  revisionCount: z.number().int().nonnegative(),
  totalPinCount: z.number().int().nonnegative(),
  openPinCount: z.number().int().nonnegative(),
  resolvedPinCount: z.number().int().nonnegative(),
  clientTaintedPinCount: z.number().int().nonnegative(),
  unlinkedOpenPinCount: z.number().int().nonnegative(),
  linkedTaskCount: z.number().int().nonnegative(),
});
export type ProjectProofAdvisorStats = z.infer<typeof zProjectProofAdvisorStats>;

export const zProjectProofAdvisorCluster = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(160),
  summary: z.string().min(1).max(360),
  changeKind: zProjectProofAdvisorChangeKind,
  priority: zProjectProofAdvisorPriority,
  pageNos: z.array(z.number().int().min(1).max(500)).min(1).max(PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX),
  pinIds: z.array(zId).min(1).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  pinNos: z.array(z.number().int().positive()).min(1).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  openPinCount: z.number().int().nonnegative(),
  resolvedPinCount: z.number().int().nonnegative(),
  hasTaintedClientPin: z.boolean(),
});
export type ProjectProofAdvisorCluster = z.infer<typeof zProjectProofAdvisorCluster>;

export const zProjectProofAdvisorTaskProposal = z.strictObject({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(600),
  changeKind: zProjectProofAdvisorChangeKind,
  priority: zProjectProofAdvisorPriority,
  pinIds: z.array(zId).min(1).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  pinNos: z.array(z.number().int().positive()).min(1).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  unlinkedPinIds: z.array(zId).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  pageNos: z.array(z.number().int().min(1).max(500)).min(1).max(PROJECT_PROOF_ADVISOR_PAGES_PER_GROUP_MAX),
  hasTaintedClientPin: z.boolean(),
  rationale: z.string().min(1).max(260),
});
export type ProjectProofAdvisorTaskProposal = z.infer<typeof zProjectProofAdvisorTaskProposal>;

export const zProjectProofAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  proofId: zId,
  proofCode: z.string().max(32),
  proofTitle: z.string().max(200),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: z.enum(['ai', 'deterministic']),
  aiState: zProjectProofAdvisorAiState,
  fallbackReason: zProjectProofAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.proof_advisor'),
  summary: z.string().min(1).max(500),
  stats: zProjectProofAdvisorStats,
  clusters: z.array(zProjectProofAdvisorCluster).max(PROJECT_PROOF_ADVISOR_CLUSTERS_MAX),
  taskProposals: z.array(zProjectProofAdvisorTaskProposal).max(PROJECT_PROOF_ADVISOR_PROPOSALS_MAX),
  clientReplyDraft: z.string().min(1).max(1200),
  verifiedFlagCodes: z.array(zProjectProofAdvisorFlagCode),
  highlights: z.array(z.string().min(1).max(260)).max(PROJECT_PROOF_ADVISOR_HIGHLIGHTS_MAX),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectProofAdvisorResult = z.infer<typeof zProjectProofAdvisorResult>;

export const zProjectProofApplyProposalInput = z.strictObject({
  projectId: zId,
  proofId: zId,
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(10_000).optional(),
  priority: zProjectProofAdvisorPriority.default('medium'),
  pinIds: z.array(zId).min(1).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectProofApplyProposalInput = z.input<typeof zProjectProofApplyProposalInput>;

export const zProjectProofApplyProposalResult = z.strictObject({
  taskId: zId,
  linkedPinIds: z.array(zId).max(PROJECT_PROOF_ADVISOR_PINS_PER_GROUP_MAX),
  tainted: z.literal(true),
});
export type ProjectProofApplyProposalResult = z.infer<typeof zProjectProofApplyProposalResult>;
