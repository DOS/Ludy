// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract for Accounting Workbench summary (Wave 69a, Issue #8102).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const zFinanceWorkbenchSummaryInput = z.object({
  legalEntityId: zId.optional(),
});
export type FinanceWorkbenchSummaryInput = z.infer<typeof zFinanceWorkbenchSummaryInput>;

export const zFinanceWorkbenchSummary = z.object({
  legalEntityId: zId,
  pendingPurchaseCount: z.number().int().min(0),
  pendingSaleCount: z.number().int().min(0),
  activeAssetsCount: z.number().int().min(0),
  activePrepaidCount: z.number().int().min(0),
  dueRecurringRulesCount: z.number().int().min(0),
  unmatchedBankLinesCount: z.number().int().min(0),
  periodicReadyCount: z.number().int().min(0),
});
export type FinanceWorkbenchSummary = z.infer<typeof zFinanceWorkbenchSummary>;
