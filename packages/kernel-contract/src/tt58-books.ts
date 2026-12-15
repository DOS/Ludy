// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC simplified books (S1-DNSN..S3b-DNSN) contract schemas (issue #8907, TT58-3; parent #8461).
// Draft/Preview watermarked until accountant (#61) primary-text verification (V1-V6) is signed off.
import { z } from 'zod';
import { zId, zLedgerPeriod, zLocalDate } from './schemas.ts';
import { zTt58ProfileRow } from './tt58-profile.ts';
import { TT58_NOT_ACTIVE_REASON } from './tt58-statements.ts';

export const TT58_BOOK_CODES = [
  'S1-DNSN',
  'S2a-DNSN',
  'S2b-DNSN',
  'S2c-DNSN',
  'S2d-DNSN',
  'S3a-DNSN',
  'S3b-DNSN',
] as const;
export type Tt58BookCode = (typeof TT58_BOOK_CODES)[number];
export const zTt58BookCode = z.enum(TT58_BOOK_CODES);

export const TT58_BOOK_NOT_APPLICABLE_REASON = 'TT58_BOOK_NOT_APPLICABLE' as const;

export const TT58_BOOK_NORMAL_SIDES = ['debit', 'credit'] as const;
export type Tt58BookNormalSide = (typeof TT58_BOOK_NORMAL_SIDES)[number];
export const zTt58BookNormalSide = z.enum(TT58_BOOK_NORMAL_SIDES);

export const zTt58BookMeta = z.strictObject({
  code: zTt58BookCode,
  titleVi: z.string(),
  titleEn: z.string(),
  normalSide: zTt58BookNormalSide,
  accountPrefixes: z.array(z.string()),
});
export type Tt58BookMeta = z.infer<typeof zTt58BookMeta>;

export const zTt58BookRow = z.strictObject({
  entryId: zId,
  entryDate: zLocalDate,
  reference: z.string().nullable(),
  description: z.string(),
  accountCode: z.string(),
  debit: z.string(),
  credit: z.string(),
  netAmount: z.string(),
  reversal: z.boolean(),
});
export type Tt58BookRow = z.infer<typeof zTt58BookRow>;

export const zTt58BookTotals = z.strictObject({
  rowCount: z.number().int().min(0),
  totalDebit: z.string(),
  totalCredit: z.string(),
  netTotal: z.string(),
});
export type Tt58BookTotals = z.infer<typeof zTt58BookTotals>;

export const zTt58BookData = z.strictObject({
  code: zTt58BookCode,
  titleVi: z.string(),
  titleEn: z.string(),
  normalSide: zTt58BookNormalSide,
  accountPrefixes: z.array(z.string()),
  rows: z.array(zTt58BookRow),
  totals: zTt58BookTotals,
});
export type Tt58BookData = z.infer<typeof zTt58BookData>;

export const zTt58BooksInput = z.strictObject({
  year: z.number().int().min(2026).max(2100),
  period: zLedgerPeriod.optional(),
  book: zTt58BookCode.optional(),
  legalEntityId: zId.optional(),
});
export type Tt58BooksInput = z.infer<typeof zTt58BooksInput>;

export const zTt58BookExportXlsxInput = z.strictObject({
  year: z.number().int().min(2026).max(2100),
  period: zLedgerPeriod.optional(),
  book: zTt58BookCode,
  legalEntityId: zId.optional(),
});
export type Tt58BookExportXlsxInput = z.infer<typeof zTt58BookExportXlsxInput>;

export const zTt58BooksView = z.strictObject({
  legalEntityId: zId,
  entityName: z.string(),
  year: z.number().int(),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  period: z.strictObject({
    period: z.string(),
    from: zLocalDate,
    to: zLocalDate,
  }),
  draftPreview: z.literal(true),
  watermark: z.string(),
  active: z.boolean(),
  reason: z.literal(TT58_NOT_ACTIVE_REASON).nullable(),
  profile: zTt58ProfileRow.nullable(),
  group: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
  applicableBooks: z.array(zTt58BookMeta),
  selectedBook: zTt58BookData.nullable(),
});
export type Tt58BooksView = z.infer<typeof zTt58BooksView>;

export const zTt58BookExportXlsxOutput = z.strictObject({
  filename: z.string(),
  mimeType: z.string(),
  xlsxBase64: z.string(),
  book: zTt58BookCode,
  rowCount: z.number().int().min(0),
  draftPreview: z.literal(true),
});
export type Tt58BookExportXlsxOutput = z.infer<typeof zTt58BookExportXlsxOutput>;
