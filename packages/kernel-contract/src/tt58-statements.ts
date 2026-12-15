// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC financial statements (B01-DNSN & B02-DNSN) contract schemas (issue #8906, TT58-2; parent #8461).
// Draft/Preview watermarked until accountant (#61) primary-text verification (V1-V6) is signed off.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';
import { zTt58ProfileRow } from './tt58-profile.ts';

export const TT58_CIT_PERCENTAGE_EXEMPT_REASON = 'TT58_CIT_PERCENTAGE_EXEMPT' as const;
export const TT58_NOT_ACTIVE_REASON = 'TT58_NOT_ACTIVE' as const;

export const TT58_STATEMENT_REASONS = [
  TT58_CIT_PERCENTAGE_EXEMPT_REASON,
  TT58_NOT_ACTIVE_REASON,
] as const;
export type Tt58StatementReason = (typeof TT58_STATEMENT_REASONS)[number];

export const zTt58StatementReason = z.enum(TT58_STATEMENT_REASONS);

export const zTt58StatementsInput = z.strictObject({
  year: z.number().int().min(2026).max(2100),
  legalEntityId: zId.optional(),
});
export type Tt58StatementsInput = z.infer<typeof zTt58StatementsInput>;

export const zTt58StatementLine = z.strictObject({
  code: z.string(),
  label: z.string(),
  amount: z.string(),
  priorAmount: z.string().nullable(),
  total: z.boolean(),
});
export type Tt58StatementLine = z.infer<typeof zTt58StatementLine>;

export const zTt58UnmappedAccount = z.strictObject({
  accountCode: z.string(),
  accountName: z.string().nullable(),
  partyName: z.string().nullable(),
  amount: z.string(),
});
export type Tt58UnmappedAccount = z.infer<typeof zTt58UnmappedAccount>;

export const zTt58B01Report = z.strictObject({
  asOf: zLocalDate,
  priorAsOf: zLocalDate.nullable(),
  lines: z.array(zTt58StatementLine),
  balanced: z.boolean(),
  priorBalanced: z.boolean().nullable(),
  totalAssets: z.string(),
  totalSources: z.string(),
  unmappedCount: z.number().int().min(0),
  unmappedAccounts: z.array(zTt58UnmappedAccount),
  priorUnmappedCount: z.number().int().min(0),
});
export type Tt58B01Report = z.infer<typeof zTt58B01Report>;

export const zTt58B02Report = z.strictObject({
  from: zLocalDate,
  to: zLocalDate,
  priorFrom: zLocalDate.nullable(),
  priorTo: zLocalDate.nullable(),
  lines: z.array(zTt58StatementLine),
  unmappedCount: z.number().int().min(0),
  unmappedAccounts: z.array(zTt58UnmappedAccount),
  priorUnmappedCount: z.number().int().min(0),
});
export type Tt58B02Report = z.infer<typeof zTt58B02Report>;

export const zTt58StatementsView = z.strictObject({
  legalEntityId: zId,
  entityName: z.string(),
  year: z.number().int(),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  period: z.strictObject({ from: zLocalDate, to: zLocalDate }),
  priorPeriod: z.strictObject({ from: zLocalDate, to: zLocalDate, asOf: zLocalDate }).nullable(),
  draftPreview: z.literal(true),
  watermark: z.string(),
  active: z.boolean(),
  exempt: z.boolean(),
  reason: zTt58StatementReason.nullable(),
  profile: zTt58ProfileRow.nullable(),
  group: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).nullable(),
  b01: zTt58B01Report.nullable(),
  b02: zTt58B02Report.nullable(),
});
export type Tt58StatementsView = z.infer<typeof zTt58StatementsView>;

export const zTt58StatementsExportXlsxOutput = z.strictObject({
  filename: z.string(),
  mimeType: z.string(),
  xlsxBase64: z.string(),
  draftPreview: z.literal(true),
});
export type Tt58StatementsExportXlsxOutput = z.infer<typeof zTt58StatementsExportXlsxOutput>;
