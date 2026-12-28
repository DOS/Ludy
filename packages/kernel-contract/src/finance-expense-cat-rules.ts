// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Ly self-learning expense categorization & costObject rules engine (Wave 31-2, Refs #13375).
// Pure additive contracts: rules always enter pending_approval and only active human-approved rules match unposted drafts.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zAccountCode, zCostObjectTag, zId, zVatRate } from './schemas.ts';

export const EXPENSE_CAT_RULE_STATUSES = ['pending_approval', 'active', 'disabled', 'rejected'] as const;
export const zExpenseCatRuleStatus = z.enum(EXPENSE_CAT_RULE_STATUSES);
export type ExpenseCatRuleStatus = z.infer<typeof zExpenseCatRuleStatus>;

export const EXPENSE_CAT_RULE_SOURCE_KINDS = ['correction_detected', 'manual'] as const;
export const zExpenseCatRuleSourceKind = z.enum(EXPENSE_CAT_RULE_SOURCE_KINDS);
export type ExpenseCatRuleSourceKind = z.infer<typeof zExpenseCatRuleSourceKind>;

export const EXPENSE_CAT_RULE_PRIORITY_MIN = 1;
export const EXPENSE_CAT_RULE_PRIORITY_MAX = 10000;
export const EXPENSE_CAT_RULE_PRIORITY_DEFAULT = 100;
export const EXPENSE_CAT_MIN_OCCURRENCES_MIN = 2;
export const EXPENSE_CAT_MIN_OCCURRENCES_MAX = 20;
export const EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT = 2;
export const EXPENSE_CAT_SOURCE_REFS_MAX = 20;

export const zExpenseCatRule = z.object({
  id: zId,
  legalEntityId: zId,
  vendorPartyId: zId.nullable(),
  normalizedPayee: z.string().nullable(),
  keyword: z.string().nullable(),
  matchLabel: z.string().nullable(),
  regime: zAccountingRegime,
  expenseAccountCode: zAccountCode,
  vatRateCode: zVatRate.nullable(),
  costObject: zCostObjectTag.nullable(),
  status: zExpenseCatRuleStatus,
  priority: z.number().int().min(EXPENSE_CAT_RULE_PRIORITY_MIN).max(EXPENSE_CAT_RULE_PRIORITY_MAX),
  evidenceCount: z.number().int().nonnegative(),
  sourceKind: zExpenseCatRuleSourceKind,
  sourceRefs: z.array(z.string().max(120)).max(EXPENSE_CAT_SOURCE_REFS_MAX),
  createdBy: zId.nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  rejectedBy: zId.nullable(),
  rejectedAt: z.string().nullable(),
  disabledBy: zId.nullable(),
  disabledAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExpenseCatRuleOut = z.infer<typeof zExpenseCatRule>;

export const zExpenseCatCorrectionSample = z.object({
  vendorPartyId: zId.nullable().optional(),
  payee: z.string().trim().max(200).nullable().optional(),
  description: z.string().trim().min(1).max(500),
  expenseAccountCode: zAccountCode,
  vatRateCode: zVatRate.nullable().optional(),
  costObject: zCostObjectTag.nullable().optional(),
  sourceRef: z.string().trim().min(1).max(120).optional(),
  correctedAt: z.string().datetime().optional(),
});
export type ExpenseCatCorrectionSampleIn = z.infer<typeof zExpenseCatCorrectionSample>;

export const zExpenseCatDetectInput = z.object({
  legalEntityId: zId.optional(),
  minOccurrences: z.number().int().min(EXPENSE_CAT_MIN_OCCURRENCES_MIN).max(EXPENSE_CAT_MIN_OCCURRENCES_MAX).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  samples: z.array(zExpenseCatCorrectionSample).min(1).max(500),
});
export type ExpenseCatDetectInput = z.infer<typeof zExpenseCatDetectInput>;

export const zExpenseCatCreateInput = z.object({
  legalEntityId: zId.optional(),
  vendorPartyId: zId.nullable().optional(),
  payee: z.string().trim().min(1).max(200).nullable().optional(),
  keyword: z.string().trim().min(1).max(200).nullable().optional(),
  expenseAccountCode: zAccountCode,
  vatRateCode: zVatRate.nullable().optional(),
  costObject: zCostObjectTag.nullable().optional(),
  priority: z.number().int().min(EXPENSE_CAT_RULE_PRIORITY_MIN).max(EXPENSE_CAT_RULE_PRIORITY_MAX).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  approveNow: z.boolean().optional(),
});
export type ExpenseCatCreateInput = z.infer<typeof zExpenseCatCreateInput>;

export const zExpenseCatRuleApproveInput = z.object({
  id: zId,
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const zExpenseCatRuleRejectInput = z.object({
  id: zId,
});

export const zExpenseCatRuleSetEnabledInput = z.object({
  id: zId,
  enabled: z.boolean(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const zExpenseCatRuleUpdatePriorityInput = z.object({
  id: zId,
  priority: z.number().int().min(EXPENSE_CAT_RULE_PRIORITY_MIN).max(EXPENSE_CAT_RULE_PRIORITY_MAX),
});

export const zExpenseCatRuleDeleteInput = z.object({
  id: zId,
});

export const zExpenseCatRulesListInput = z.object({
  legalEntityId: zId.optional(),
  status: zExpenseCatRuleStatus.optional(),
});

export const zExpenseCatDraftLineIn = z.object({
  lineNo: z.number().int().positive(),
  vendorPartyId: zId.nullable().optional(),
  payee: z.string().trim().max(200).nullable().optional(),
  description: z.string().trim().min(1).max(500),
  expenseAccountCode: zAccountCode.nullable().optional(),
  vatRateCode: zVatRate.nullable().optional(),
  costObject: zCostObjectTag.nullable().optional(),
});
export type ExpenseCatDraftLineIn = z.infer<typeof zExpenseCatDraftLineIn>;

export const zExpenseCatPreviewApplyInput = z.object({
  legalEntityId: zId.optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  overwriteExisting: z.boolean().optional(),
  lines: z.array(zExpenseCatDraftLineIn).min(1).max(200),
});

export const zExpenseCatMatchSpecificity = z.enum(['vendor_and_keyword', 'vendor_only', 'keyword_only']);
export type ExpenseCatMatchSpecificity = z.infer<typeof zExpenseCatMatchSpecificity>;

export const zExpenseCatAppliedLine = z.object({
  lineNo: z.number().int().positive(),
  matched: z.boolean(),
  ruleId: zId.nullable(),
  specificity: zExpenseCatMatchSpecificity.nullable(),
  priority: z.number().int().nullable(),
  expenseAccountCode: zAccountCode.nullable(),
  vatRateCode: zVatRate.nullable(),
  costObject: zCostObjectTag.nullable(),
  appliedFields: z.array(z.enum(['expenseAccountCode', 'vatRateCode', 'costObject'])),
});
export type ExpenseCatAppliedLineOut = z.infer<typeof zExpenseCatAppliedLine>;
