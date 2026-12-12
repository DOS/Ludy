// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-2, #8479): 1-click contract addendum eSign bridge & auto-sync into payroll employment.
import { z } from 'zod';
import { HR_ADDENDUM_ESIGN_STATUSES } from './hr-addendum-assets.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_ADDENDUM_SYNC_OUTCOMES = ['pending', 'declined', 'synced', 'skipped_conflict'] as const;
export type HrAddendumSyncOutcome = (typeof HR_ADDENDUM_SYNC_OUTCOMES)[number];

export const zHrAddendumEsignLink = z.strictObject({
  addendumId: zId,
  signEnvelopeId: zId,
  pdfFileId: zId.optional(),
});
export type HrAddendumEsignLink = z.infer<typeof zHrAddendumEsignLink>;

export const zHrAddendumEsignSync = z.strictObject({
  addendumId: zId.optional(),
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
});
export type HrAddendumEsignSync = z.infer<typeof zHrAddendumEsignSync>;

export const zHrAddendumSyncItem = z.object({
  addendumId: zId,
  employeeId: zId,
  addendumNumber: z.string(),
  effectiveOn: zLocalDate,
  signEnvelopeId: zId,
  esignStatus: z.enum(HR_ADDENDUM_ESIGN_STATUSES),
  outcome: z.enum(HR_ADDENDUM_SYNC_OUTCOMES),
  syncedEmploymentId: zId.nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type HrAddendumSyncItem = z.infer<typeof zHrAddendumSyncItem>;

export const zHrAddendumEsignSyncResult = z.object({
  checkedCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  declinedCount: z.number().int().nonnegative(),
  syncedCount: z.number().int().nonnegative(),
  skippedConflictCount: z.number().int().nonnegative(),
  items: z.array(zHrAddendumSyncItem),
});
export type HrAddendumEsignSyncResult = z.infer<typeof zHrAddendumEsignSyncResult>;
