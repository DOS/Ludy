// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): 1-Click BHXH Dossier Pack (.xlsx) Contracts:
// 338x-C12 Tie-Out + D02-LT + TK1-TS Readiness + C12 Variance.
// Readiness summary returns zero-PII counts, 338x GL tie-out figures, and C12 discrepancy totals;
// export builds an audited 4-sheet Excel workbook without unsealing CCCD/MST/BHXH tokens.
import { z } from 'zod';
import { zId, zPeriodMonth } from './schemas.ts';

export const HR_BHXH_PACK_REGIMES = ['tt133', 'tt99'] as const;
export type HrBhxhPackRegime = (typeof HR_BHXH_PACK_REGIMES)[number];

export const HR_BHXH_PACK_C12_STATUSES = ['none', 'previewed', 'confirmed'] as const;
export type HrBhxhPackC12Status = (typeof HR_BHXH_PACK_C12_STATUSES)[number];

export const zHrBhxhPackAsk = z.strictObject({
  month: zPeriodMonth,
  legalEntityId: zId.optional(),
});
export type HrBhxhPackAsk = z.infer<typeof zHrBhxhPackAsk>;

export const zHrBhxhPackFundRow = z.object({
  accountCode: z.string(),
  accountLabel: z.string(),
  employeeAmount: z.string(),
  employerAmount: z.string(),
  expectedTotal: z.string(),
  glCredit: z.string(),
  glDebit: z.string(),
  variance: z.string(),
  matched: z.boolean(),
});
export type HrBhxhPackFundRow = z.infer<typeof zHrBhxhPackFundRow>;

export const zHrBhxhPackSummary = z.object({
  legalEntityId: zId,
  legalEntityName: z.string(),
  month: zPeriodMonth,
  regime: z.enum(HR_BHXH_PACK_REGIMES),
  ready: z.boolean(),
  approvedRunCount: z.number().int().nonnegative(),
  glAvailable: z.boolean(),
  glAllMatched: z.boolean(),
  fundRows: z.array(zHrBhxhPackFundRow),
  expectedSocialTotal: z.string(),
  expectedHealthTotal: z.string(),
  expectedUnemploymentTotal: z.string(),
  expectedUnionTotal: z.string(),
  expected338xTotal: z.string(),
  expectedBhxhC12Total: z.string(),
  gl338xCreditTotal: z.string(),
  gl338xDebitTotal: z.string(),
  glVarianceTotal: z.string(),
  c12Imported: z.boolean(),
  c12Status: z.enum(HR_BHXH_PACK_C12_STATUSES),
  c12RecordId: zId.nullable(),
  c12MatchedCount: z.number().int().nonnegative(),
  c12DiffCount: z.number().int().nonnegative(),
  c12TotalWage: z.string(),
  c12TotalEmployeeContrib: z.string(),
  c12TotalEmployerContrib: z.string(),
  ludyC12TotalWage: z.string(),
  ludyC12TotalEmployeeContrib: z.string(),
  ludyC12TotalEmployerContrib: z.string(),
  c12WageDiff: z.string(),
  c12EmployeeContribDiff: z.string(),
  c12EmployerContribDiff: z.string(),
  d02EmployeeCount: z.number().int().nonnegative(),
  d02MovementCount: z.number().int().nonnegative(),
  tk1tsTotalCount: z.number().int().nonnegative(),
  tk1tsReadyCount: z.number().int().nonnegative(),
  tk1tsMissingCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});
export type HrBhxhPackSummary = z.infer<typeof zHrBhxhPackSummary>;

export const zHrBhxhPackExportResult = z.object({
  filename: z.string(),
  mimeType: z.literal('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  xlsxBase64: z.string(),
  month: zPeriodMonth,
  legalEntityId: zId,
  regime: z.enum(HR_BHXH_PACK_REGIMES),
  d02Count: z.number().int().nonnegative(),
  tk1tsCount: z.number().int().nonnegative(),
  c12DiffCount: z.number().int().nonnegative(),
});
export type HrBhxhPackExportResult = z.infer<typeof zHrBhxhPackExportResult>;
