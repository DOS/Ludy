// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards books contracts (Refs #11594, #11253):
// Zod schemas for finance.books.configure_global and finance.books.effective.
// Kept in a dedicated file to avoid overlap with Slice 4B finance-intl-reports.ts.
import { z } from 'zod';
import { zAccountingRegime, zInternationalAccountingRegime } from './accounting-standards.ts';
import { zCountryFinancePreset } from './country-presets.ts';
import { zId, zLocalDate } from './schemas.ts';

export const zBooksConfigureGlobalInput = z.object({
  legalEntityId: zId.optional(),
  regime: zInternationalAccountingRegime,
  fiscalYearEndMonth: z.number().int().min(1).max(12).optional(),
});
export type BooksConfigureGlobalInput = z.infer<typeof zBooksConfigureGlobalInput>;

export const zBooksConfigureGlobalResult = z.object({
  legalEntityId: zId,
  regime: zInternationalAccountingRegime,
  chartVersion: z.string(),
  effectiveFrom: zLocalDate,
  fiscalYearEndMonth: z.number().int().min(1).max(12),
});
export type BooksConfigureGlobalResult = z.infer<typeof zBooksConfigureGlobalResult>;

export const zBooksEffectiveInput = z.object({
  legalEntityId: zId.optional(),
  date: zLocalDate.optional(),
});
export type BooksEffectiveInput = z.infer<typeof zBooksEffectiveInput>;

export const zBooksEffective = z.object({
  legalEntityId: zId,
  regime: zAccountingRegime,
  version: z.string(),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  locked: z.boolean(),
  isInternational: z.boolean(),
  countryPreset: zCountryFinancePreset,
  availableRegimes: z.array(zAccountingRegime),
});
export type BooksEffective = z.infer<typeof zBooksEffective>;
