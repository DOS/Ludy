// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): 1-Click Annual PIT Finalization Pack (.xlsx) & Batch 03/TNCN Certificate Issuance.
// Readiness summary returns zero-PII counts and GL 3335 annual tie-out; export builds an audited 4-sheet Excel workbook.
import { z } from 'zod';
import { zId, zPeriodMonth } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const zHrPitAnnualTaxYear = z.number().int().min(2020).max(2099);

export const zHrPitAnnualPackAsk = z.strictObject({
  taxYear: zHrPitAnnualTaxYear,
  legalEntityId: zId.optional(),
});
export type HrPitAnnualPackAsk = z.infer<typeof zHrPitAnnualPackAsk>;

export const zHrPitAnnualPackSummary = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  taxYear: zHrPitAnnualTaxYear,
  ready: z.boolean(),
  approvedMonths: z.array(zPeriodMonth),
  contractorPayoutCount: z.number().int().nonnegative(),
  row051Count: z.number().int().nonnegative(),
  row052Count: z.number().int().nonnegative(),
  employeePitTotal: z.string(),
  contractorPitTotal: z.string(),
  expectedTotalPit: z.string(),
  glAvailable: z.boolean(),
  gl3335AnnualCredit: z.string(),
  gl3335AnnualDebit: z.string(),
  annualDelta: z.string(),
  pitMatchesGl: z.boolean(),
  eligibleCount: z.number().int().nonnegative(),
  authorizedCount: z.number().int().nonnegative(),
  missing03TncnCount: z.number().int().nonnegative(),
  issued03TncnCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});
export type HrPitAnnualPackSummary = z.infer<typeof zHrPitAnnualPackSummary>;

export const zHrPitAnnualPackExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  xlsxBase64: z.string(),
  taxYear: zHrPitAnnualTaxYear,
  legalEntityId: zId,
  row051Count: z.number().int().nonnegative(),
  row052Count: z.number().int().nonnegative(),
  checklistCount: z.number().int().nonnegative(),
});
export type HrPitAnnualPackExportResult = z.infer<typeof zHrPitAnnualPackExportResult>;

export const zHrPitFinalizationBatchIssue03Ask = z.strictObject({
  taxYear: zHrPitAnnualTaxYear,
  legalEntityId: zId.optional(),
  refPrefix: z.string().trim().min(1).max(32).refine(noNul, 'no NUL character').optional(),
});
export type HrPitFinalizationBatchIssue03Ask = z.infer<typeof zHrPitFinalizationBatchIssue03Ask>;

export const zHrPitFinalizationBatchIssue03Result = z.object({
  taxYear: zHrPitAnnualTaxYear,
  legalEntityId: zId,
  issuedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  alreadyIssuedCount: z.number().int().nonnegative(),
});
export type HrPitFinalizationBatchIssue03Result = z.infer<typeof zHrPitFinalizationBatchIssue03Result>;
