// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 31-1 Ly Auto-Close Autopilot (#13374):
// - finance.close.autopilot_preview: read/dry-run close readiness inspection for (org_id, legal_entity_id, month).
// - finance.close.autopilot_prepare: idempotent R1 draft-proposal pack generator (zero auto-posting; every ledger
//   mutation remains an unposted proposal requiring explicit human R3 approval).
// - finance.close_autopilot_brief: optional metered, zero-PII narrative summary brief via Ly inside packages/agent
//   (never a chat endpoint; Vy remains the sole conversational interface per DESIGN.md 1.1).
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zCloseMonth } from './finance-month-close.ts';
import { zId } from './schemas.ts';

export const CLOSE_AUTOPILOT_PACK_VERSION = 'v1' as const;
export const CLOSE_AUTOPILOT_PREVIEW_COMMAND = 'finance.close.autopilot_preview' as const;
export const CLOSE_AUTOPILOT_PREPARE_COMMAND = 'finance.close.autopilot_prepare' as const;
export const CLOSE_AUTOPILOT_STEPS_MAX = 50;
export const CLOSE_AUTOPILOT_OFFSET_MAX = 500;
export const CLOSE_AUTOPILOT_PROPOSALS_MAX = 120;
export const CLOSE_AUTOPILOT_PENDING_IDS_MAX = 20;

export const CLOSE_AUTOPILOT_STEP_KEYS = [
  'bank_reconciliation',
  'uncategorized_expenses',
  'missing_invoices',
  'pending_overhead_allocation',
  'depreciation_allocation',
  'recurring_expenses',
  'vat_offset',
  'cit_proposal',
  'accrual_proposals',
  'lock_blockers',
] as const;

export const zCloseAutopilotStepKey = z.enum(CLOSE_AUTOPILOT_STEP_KEYS);
export type CloseAutopilotStepKey = z.infer<typeof zCloseAutopilotStepKey>;

export const CLOSE_AUTOPILOT_STEP_STATUSES = [
  'ready',
  'action_needed',
  'blocked',
  'draft_prepared',
  'not_applicable',
] as const;

export const zCloseAutopilotStepStatus = z.enum(CLOSE_AUTOPILOT_STEP_STATUSES);
export type CloseAutopilotStepStatus = z.infer<typeof zCloseAutopilotStepStatus>;

export const zCloseAutopilotAmount = z
  .string()
  .regex(/^-?\d{1,24}(\.\d{1,8})?$/, 'decimal string');
export type CloseAutopilotAmount = z.infer<typeof zCloseAutopilotAmount>;

export const zCloseAutopilotPackVersion = z
  .string()
  .trim()
  .regex(/^v[1-9]\d{0,3}$/, 'pack version must match v<number>');

export const zFinanceCloseAutopilotPreviewInput = z.object({
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(CLOSE_AUTOPILOT_STEPS_MAX).default(CLOSE_AUTOPILOT_STEPS_MAX),
  offset: z.number().int().min(0).max(CLOSE_AUTOPILOT_OFFSET_MAX).default(0),
});
export type FinanceCloseAutopilotPreviewInput = z.infer<typeof zFinanceCloseAutopilotPreviewInput>;

export const zCloseAutopilotStep = z.object({
  key: zCloseAutopilotStepKey,
  status: zCloseAutopilotStepStatus,
  count: z.number().int().nonnegative(),
  totalAmount: zCloseAutopilotAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
  accountCodes: z.array(z.string().min(1).max(20)).max(8),
  eligibleForDraft: z.boolean(),
  alreadyPreparedCount: z.number().int().nonnegative(),
  pendingProposalIds: z.array(zId).max(CLOSE_AUTOPILOT_PENDING_IDS_MAX),
  blockerCode: z.string().max(64).nullable(),
  details: z.string().max(240),
});
export type CloseAutopilotStep = z.infer<typeof zCloseAutopilotStep>;

export const zCloseAutopilotSummary = z.object({
  actionNeededCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  draftEligibleCount: z.number().int().nonnegative(),
  pendingApprovalCount: z.number().int().nonnegative(),
  totalOpenItems: z.number().int().nonnegative(),
  totalEstimatedAmount: zCloseAutopilotAmount,
});
export type CloseAutopilotSummary = z.infer<typeof zCloseAutopilotSummary>;

export const zFinanceCloseAutopilotPreviewResult = z.object({
  packVersion: zCloseAutopilotPackVersion,
  packKey: z.string().min(1).max(160),
  month: zCloseMonth,
  legalEntityId: zId,
  regime: zAccountingRegime,
  currency: z.string().regex(/^[A-Z]{3}$/),
  periodLocked: z.boolean(),
  yearClosed: z.boolean(),
  lockedThrough: z.string().nullable(),
  monthOver: z.boolean(),
  totalSteps: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(CLOSE_AUTOPILOT_STEPS_MAX),
  offset: z.number().int().min(0).max(CLOSE_AUTOPILOT_OFFSET_MAX),
  hasMore: z.boolean(),
  readyToLock: z.boolean(),
  canPrepare: z.boolean().default(false),
  summary: zCloseAutopilotSummary,
  steps: z.array(zCloseAutopilotStep).max(CLOSE_AUTOPILOT_STEPS_MAX),
});
export type FinanceCloseAutopilotPreviewResult = z.infer<typeof zFinanceCloseAutopilotPreviewResult>;

export const zFinanceCloseAutopilotPrepareInput = z.object({
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  packVersion: zCloseAutopilotPackVersion.default(CLOSE_AUTOPILOT_PACK_VERSION),
  includeSteps: z
    .array(zCloseAutopilotStepKey)
    .min(1)
    .max(CLOSE_AUTOPILOT_STEPS_MAX)
    .optional(),
});
export type FinanceCloseAutopilotPrepareInput = z.infer<typeof zFinanceCloseAutopilotPrepareInput>;

export const zCloseAutopilotPreparedItem = z.object({
  stepKey: zCloseAutopilotStepKey,
  proposalId: zId,
  command: z.string().min(1).max(120),
  kind: z.literal('proposal'),
  amount: zCloseAutopilotAmount,
  reused: z.boolean(),
});
export type CloseAutopilotPreparedItem = z.infer<typeof zCloseAutopilotPreparedItem>;

export const CLOSE_AUTOPILOT_SKIP_REASONS = [
  'already_prepared',
  'not_eligible',
  'period_not_ended',
  'empty',
  'manual_review_required',
  'not_applicable',
  'prerequisite_missing',
  'excluded_by_request',
] as const;
export const zCloseAutopilotSkipReason = z.enum(CLOSE_AUTOPILOT_SKIP_REASONS);
export type CloseAutopilotSkipReason = z.infer<typeof zCloseAutopilotSkipReason>;

export const zCloseAutopilotSkippedItem = z.object({
  stepKey: zCloseAutopilotStepKey,
  reason: zCloseAutopilotSkipReason,
  proposalId: zId.nullable(),
  code: z.string().max(64).optional(),
});
export type CloseAutopilotSkippedItem = z.infer<typeof zCloseAutopilotSkippedItem>;

export const zCloseAutopilotFailedItem = z.object({
  stepKey: zCloseAutopilotStepKey,
  code: z.string().min(1).max(64),
  message: z.string().min(1).max(300),
});
export type CloseAutopilotFailedItem = z.infer<typeof zCloseAutopilotFailedItem>;

export const zFinanceCloseAutopilotPrepareResult = z.object({
  packVersion: zCloseAutopilotPackVersion,
  packKey: z.string().min(1).max(160),
  month: zCloseMonth,
  legalEntityId: zId,
  regime: zAccountingRegime,
  currency: z.string().regex(/^[A-Z]{3}$/),
  postedEntriesCreated: z.literal(0),
  requiresHumanApproval: z.literal(true),
  created: z.array(zCloseAutopilotPreparedItem).max(CLOSE_AUTOPILOT_PROPOSALS_MAX),
  reused: z.array(zCloseAutopilotPreparedItem).max(CLOSE_AUTOPILOT_PROPOSALS_MAX),
  skipped: z.array(zCloseAutopilotSkippedItem).max(CLOSE_AUTOPILOT_STEPS_MAX),
  failed: z.array(zCloseAutopilotFailedItem).max(CLOSE_AUTOPILOT_PROPOSALS_MAX),
  preview: zFinanceCloseAutopilotPreviewResult,
});
export type FinanceCloseAutopilotPrepareResult = z.infer<typeof zFinanceCloseAutopilotPrepareResult>;

export const zCloseAutopilotBriefOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  summary: z.string().max(600),
  topSteps: z
    .array(
      z.object({
        stepKey: zCloseAutopilotStepKey,
        reason: z.string().max(200),
      }),
    )
    .max(3),
  fallback: z.boolean(),
  tainted: z.boolean(),
});
export type CloseAutopilotBriefOut = z.infer<typeof zCloseAutopilotBriefOut>;

export function closeAutopilotPackKey(
  legalEntityId: string,
  month: string,
  version: string = CLOSE_AUTOPILOT_PACK_VERSION,
): string {
  return `close-autopilot:${version}:${legalEntityId}:${month}`;
}
