// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC micro-enterprise accounting profile (issue #8905, TT58-1; parent #8461).
// View-Over-TT133 pattern mirroring household.ts: TT133 remains the internal ledger engine and onboarding default;
// an eligible company entity may opt into Circular 58 from the first day of a fiscal year on or after 2026-07-01.
import { z } from 'zod';
import { zBooksRegimeCode, zId, zLocalDate } from './schemas.ts';

export const TT58_EFFECTIVE_FLOOR = '2026-07-01' as const;

export const MICRO_ENTERPRISE_VAT_METHODS = ['deduction', 'percentage'] as const;
export type MicroEnterpriseVatMethod = (typeof MICRO_ENTERPRISE_VAT_METHODS)[number];

export const MICRO_ENTERPRISE_CIT_METHODS = ['income', 'percentage'] as const;
export type MicroEnterpriseCitMethod = (typeof MICRO_ENTERPRISE_CIT_METHODS)[number];

export const TT58_INELIGIBLE_REASONS = ['HOUSEHOLD', 'TT99_ACTIVE'] as const;
export type Tt58IneligibleReason = (typeof TT58_INELIGIBLE_REASONS)[number];

export const zMicroEnterpriseVatMethod = z.enum(MICRO_ENTERPRISE_VAT_METHODS);
export const zMicroEnterpriseCitMethod = z.enum(MICRO_ENTERPRISE_CIT_METHODS);
export const zTt58IneligibleReason = z.enum(TT58_INELIGIBLE_REASONS);

export const zTt58ProfileRow = z.strictObject({
  id: zId,
  effectiveFrom: zLocalDate,
  enabled: z.boolean(),
  vatMethod: zMicroEnterpriseVatMethod,
  citMethod: zMicroEnterpriseCitMethod,
  createdAt: z.string(),
});
export type Tt58ProfileRow = z.infer<typeof zTt58ProfileRow>;

export const zTt58ProfileGetInput = z.strictObject({
  legalEntityId: zId.optional(),
  date: zLocalDate.optional(),
  year: z.number().int().min(2026).max(2100).optional(),
});
export type Tt58ProfileGetInput = z.infer<typeof zTt58ProfileGetInput>;

export const zTt58ProfileSetInput = z.strictObject({
  legalEntityId: zId,
  effectiveFrom: zLocalDate,
  enabled: z.boolean(),
  vatMethod: zMicroEnterpriseVatMethod,
  citMethod: zMicroEnterpriseCitMethod,
});
export type Tt58ProfileSetInput = z.infer<typeof zTt58ProfileSetInput>;

export const zTt58ProfileView = z.strictObject({
  legalEntityId: zId,
  entityName: z.string(),
  entityKind: z.string(),
  booksRegime: zBooksRegimeCode,
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  date: zLocalDate,
  eligible: z.boolean(),
  ineligibleReason: zTt58IneligibleReason.nullable(),
  lockedThrough: zLocalDate.nullable(),
  earliestEffectiveFrom: zLocalDate,
  active: zTt58ProfileRow.nullable(),
  history: z.array(zTt58ProfileRow),
});
export type Tt58ProfileView = z.infer<typeof zTt58ProfileView>;
