// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): 1-Click Monthly Filing Pack Export (GL Tie-Out 334/338/3335 + D02-LT + 05/KK-TNCN .xlsx).
// Readiness summary returns zero-PII counts and GL tie-out figures; export builds an audited 3-sheet Excel workbook.
import { z } from 'zod';
import { zId, zPeriodMonth } from './schemas.ts';

export const HR_FILING_PACK_REGIMES = ['tt133', 'tt99'] as const;
export type HrFilingPackRegime = (typeof HR_FILING_PACK_REGIMES)[number];

export const zHrFilingPackAsk = z.strictObject({
  month: zPeriodMonth,
  legalEntityId: zId.optional(),
});
export type HrFilingPackAsk = z.infer<typeof zHrFilingPackAsk>;

export const zHrFilingPackGlRow = z.object({
  accountCode: z.string(),
  accountLabel: z.string(),
  expectedAccrued: z.string(),
  glCredit: z.string(),
  glDebit: z.string(),
  variance: z.string(),
  matched: z.boolean(),
});
export type HrFilingPackGlRow = z.infer<typeof zHrFilingPackGlRow>;

export const zHrFilingPackSummary = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  month: zPeriodMonth,
  quarter: z.string(),
  regime: z.enum(HR_FILING_PACK_REGIMES),
  runCount: z.number().int().nonnegative(),
  approvedMonth: z.boolean(),
  d02EmployeeCount: z.number().int().nonnegative(),
  d02ChangeCount: z.number().int().nonnegative(),
  kkQuarterMonths: z.array(zPeriodMonth),
  kkTaxableTotal: z.string(),
  kkPitWithheldTotal: z.string(),
  monthPitWithheldTotal: z.string(),
  gl3335Credit: z.string(),
  glQuarter3335Credit: z.string(),
  glAvailable: z.boolean(),
  pitMatchesGl: z.boolean(),
  glAllMatched: z.boolean(),
  glTieOut: z.array(zHrFilingPackGlRow),
  ready: z.boolean(),
  warnings: z.array(z.string()),
});
export type HrFilingPackSummary = z.infer<typeof zHrFilingPackSummary>;

export const zHrFilingPackExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  xlsxBase64: z.string(),
  month: zPeriodMonth,
  quarter: z.string(),
  d02Rows: z.number().int().nonnegative(),
  kkRows: z.number().int().nonnegative(),
});
export type HrFilingPackExportResult = z.infer<typeof zHrFilingPackExportResult>;
