// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for Wave 7C-1A (#10958): comparative financial statement variance (B01/B02/B03),
// line-item GL drilldown (finance.statement.line_drilldown), and metered PII-free Ly commentary.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zId, zLedgerPeriod, zLocalDate, zMoney } from './schemas.ts';

export const STATEMENT_VARIANCE_KINDS = ['b01', 'b02', 'b03'] as const;
export type StatementKind = (typeof STATEMENT_VARIANCE_KINDS)[number];
export const zStatementKind = z.enum(STATEMENT_VARIANCE_KINDS);

export const VARIANCE_DIRECTIONS = ['up', 'down', 'flat'] as const;
export type VarianceDirection = (typeof VARIANCE_DIRECTIONS)[number];
export const zVarianceDirection = z.enum(VARIANCE_DIRECTIONS);

export const STATEMENT_MOVER_CATEGORIES = [
  'revenue',
  'cogs',
  'margin',
  'operating_expense',
  'financial',
  'profit',
  'cash',
  'receivables',
  'inventory',
  'fixed_assets',
  'payables',
  'loans',
  'equity',
  'cash_flow',
  'other',
] as const;
export type StatementMoverCategory = (typeof STATEMENT_MOVER_CATEGORIES)[number];
export const zStatementMoverCategory = z.enum(STATEMENT_MOVER_CATEGORIES);

export const zDeltaMoney = z.string().regex(/^-?\d{1,17}(\.\d{1,4})?$/, 'decimal delta string');
// Signed percentage rounded to 2 decimal places (e.g. "25.00", "-12.50", "0.00"), or null when prior === 0.
export const zDeltaPct = z.string().regex(/^-?\d+\.\d{2}$/, 'decimal percentage string');

export const zStatementLineVariance = z.object({
  prior: zMoney,
  deltaVnd: zDeltaMoney,
  deltaPct: zDeltaPct.nullable(),
  direction: zVarianceDirection,
  material: z.boolean(),
});
export type StatementLineVariance = z.infer<typeof zStatementLineVariance>;

export const zStatementVarianceMap = z.record(z.string(), zStatementLineVariance);
export type StatementVarianceMap = z.infer<typeof zStatementVarianceMap>;

export const zStatementTopMover = z.object({
  statement: zStatementKind,
  code: z.string(),
  label: z.string(),
  category: zStatementMoverCategory,
  total: z.boolean(),
  current: zMoney,
  prior: zMoney,
  deltaVnd: zDeltaMoney,
  deltaPct: zDeltaPct.nullable(),
  direction: z.enum(['up', 'down']),
  isNew: z.boolean(),
});
export type StatementTopMover = z.infer<typeof zStatementTopMover>;

export const zStatementsVariance = z.object({
  b01StartOfYear: zStatementVarianceMap.nullable(),
  b02LastYear: zStatementVarianceMap.nullable(),
  b02Previous: zStatementVarianceMap.nullable(),
  b03LastYear: zStatementVarianceMap.nullable(),
  topMovers: z.object({
    b01: z.array(zStatementTopMover),
    b02: z.array(zStatementTopMover),
    b02Basis: z.enum(['previous', 'lastYear']).nullable(),
    b03: z.array(zStatementTopMover),
    combined: z.array(zStatementTopMover),
  }),
});
export type StatementsVariance = z.infer<typeof zStatementsVariance>;

export const STATEMENT_DRILLDOWN_LIMIT_DEFAULT = 20;
export const STATEMENT_DRILLDOWN_LIMIT_MAX = 50;
export const STATEMENT_DRILLDOWN_MAX_SPAN_DAYS = 366;

export const zStatementLineDrilldownInput = z.object({
  legalEntityId: zId.optional(),
  statement: zStatementKind,
  lineCode: z
    .string()
    .trim()
    .min(1)
    .max(48)
    .regex(/^[0-9a-zA-Z_]+$/, 'statement line code'),
  fromDate: zLocalDate,
  toDate: zLocalDate,
  compareFromDate: zLocalDate.optional(),
  compareToDate: zLocalDate.optional(),
  limit: z.number().int().min(1).max(STATEMENT_DRILLDOWN_LIMIT_MAX).optional(),
});
export type StatementLineDrilldownInput = z.infer<typeof zStatementLineDrilldownInput>;

export const DRILLDOWN_VOUCHER_SOURCE_KINDS = ['invoice', 'cash_bank', 'payroll', 'manual', 'opening', 'other'] as const;
export type DrilldownVoucherSourceKind = (typeof DRILLDOWN_VOUCHER_SOURCE_KINDS)[number];

export const zStatementLineDrilldownAccount = z.object({
  accountCode: z.string(),
  accountName: z.string(),
  current: zMoney,
  prior: zMoney.nullable(),
  deltaVnd: zDeltaMoney.nullable(),
  deltaPct: zDeltaPct.nullable(),
  direction: zVarianceDirection.nullable(),
});
export type StatementLineDrilldownAccount = z.infer<typeof zStatementLineDrilldownAccount>;

export const zStatementLineDrilldownVoucher = z.object({
  entryId: zId,
  voucherLabel: z.string(),
  entryDate: zLocalDate,
  description: z.string(),
  sourceKind: z.enum(DRILLDOWN_VOUCHER_SOURCE_KINDS),
  accountCodes: z.array(z.string()),
  partyName: z.string().nullable(),
  amountVnd: zMoney,
  reversal: z.boolean(),
});
export type StatementLineDrilldownVoucher = z.infer<typeof zStatementLineDrilldownVoucher>;

export const zStatementLineDrilldown = z.object({
  legalEntityId: zId,
  regime: zAccountingRegime,
  statement: zStatementKind,
  lineCode: z.string(),
  lineLabel: z.string(),
  fromDate: zLocalDate,
  toDate: zLocalDate,
  compareFromDate: zLocalDate.nullable(),
  compareToDate: zLocalDate.nullable(),
  lineTotal: z.object({
    current: zMoney,
    prior: zMoney.nullable(),
    deltaVnd: zDeltaMoney.nullable(),
    deltaPct: zDeltaPct.nullable(),
    direction: zVarianceDirection.nullable(),
  }),
  accounts: z.array(zStatementLineDrilldownAccount),
  vouchers: z.array(zStatementLineDrilldownVoucher),
  truncated: z.boolean(),
});
export type StatementLineDrilldown = z.infer<typeof zStatementLineDrilldown>;

export const STATEMENT_VARIANCE_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'quiet'] as const;
export type StatementVarianceAiState = (typeof STATEMENT_VARIANCE_AI_STATES)[number];

export const zStatementVarianceCommentaryInput = z.object({
  period: zLedgerPeriod,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type StatementVarianceCommentaryInput = z.infer<typeof zStatementVarianceCommentaryInput>;

export const zStatementVarianceCommentaryOut = z.object({
  ai: z.enum(STATEMENT_VARIANCE_AI_STATES),
  headline: z.string(),
  highlights: z.array(z.string()),
  fallback: z.boolean(),
});
export type StatementVarianceCommentaryOut = z.infer<typeof zStatementVarianceCommentaryOut>;
