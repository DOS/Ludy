// SPDX-License-Identifier: AGPL-3.0-only
// Unified Batch Periodic Operations Checklist (Wave 69b, Refs #8103):
// Read-only monthly summary of the 4 periodic accounting operations (fixed-asset depreciation TK 214,
// prepaid/CCDC allocation TK 242, recurring fixed expenses, and unmatched bank/FX review).
// The batch runner UI only prepares proposals via existing proposal-only routes; nothing posts here.
import { z } from 'zod';
import { zCloseMonth } from './finance-month-close.ts';
import { zId } from './schemas.ts';

export const PERIODIC_OPS_STEP_KEYS = [
  'depreciation_fixed_assets',
  'allocation_prepaid_tools',
  'recurring_expenses',
  'bank_and_fx_review',
] as const;

export const zPeriodicOpsStepKey = z.enum(PERIODIC_OPS_STEP_KEYS);
export type PeriodicOpsStepKey = z.infer<typeof zPeriodicOpsStepKey>;

export const PERIODIC_OPS_STEP_STATUSES = ['done', 'action_needed', 'not_applicable'] as const;
export const zPeriodicOpsStepStatus = z.enum(PERIODIC_OPS_STEP_STATUSES);
export type PeriodicOpsStepStatus = z.infer<typeof zPeriodicOpsStepStatus>;

// Aggregate periodic totals can exceed a single numeric(20,4) column's 16 integer digits when summing many assets (#8258).
export const zPeriodicOpsEstimatedAmount = z.string().regex(/^\d{1,24}(\.\d{1,8})?$/, 'decimal string');

export const zPeriodicOpsStep = z.object({
  key: zPeriodicOpsStepKey,
  status: zPeriodicOpsStepStatus,
  count: z.number().int().nonnegative(),
  estimatedAmount: zPeriodicOpsEstimatedAmount.nullable(),
});
export type PeriodicOpsStep = z.infer<typeof zPeriodicOpsStep>;

export const zFinancePeriodicChecklistInput = z.object({
  month: zCloseMonth,
  legalEntityId: zId.optional(),
});
export type FinancePeriodicChecklistInput = z.infer<typeof zFinancePeriodicChecklistInput>;

export const zFinancePeriodicChecklist = z.object({
  month: zCloseMonth,
  legalEntityId: zId,
  steps: z.array(zPeriodicOpsStep).length(PERIODIC_OPS_STEP_KEYS.length),
  doneCount: z.number().int().nonnegative(),
  actionNeededCount: z.number().int().nonnegative(),
  canRunBatch: z.boolean(),
  canPrepareDepreciation: z.boolean(),
  canGenerateRecurring: z.boolean(),
  depreciationPendingProposalId: zId.nullable(),
});
export type FinancePeriodicChecklist = z.infer<typeof zFinancePeriodicChecklist>;
