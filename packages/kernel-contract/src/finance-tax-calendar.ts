// SPDX-License-Identifier: AGPL-3.0-only
// Unified Tax Compliance Calendar & Filing Readiness Hub contract (Wave 5A-1, #9886; Refs #9885):
// Combines recurring Vietnamese statutory tax dues (TAX_OBLIGATIONS) with Foreign Contractor Tax
// (Circular 103/2014/TT-BTC 10-day per-occurrence or monthly 20th deadlines), live readiness
// indicators, archived filing receipts, bounded payable estimates, and Ly's PII-free priority brief.
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';
import { TAX_OBLIGATIONS } from './tax-calendar.ts';

export const TAX_CALENDAR_OBLIGATIONS = [...TAX_OBLIGATIONS, 'fct_withholding'] as const;
export const zTaxCalendarObligation = z.enum(TAX_CALENDAR_OBLIGATIONS);
export type TaxCalendarObligation = z.infer<typeof zTaxCalendarObligation>;

export const TAX_CALENDAR_HORIZONS = ['90d', 'year'] as const;
export const zTaxCalendarHorizon = z.enum(TAX_CALENDAR_HORIZONS);
export type TaxCalendarHorizon = z.infer<typeof zTaxCalendarHorizon>;

export const FCT_CADENCES = ['per_occurrence', 'monthly'] as const;
export const zFctCadence = z.enum(FCT_CADENCES);
export type FctCadence = z.infer<typeof zFctCadence>;

export const FCT_EVENT_DATE_SOURCES = [
  'supplier_payment',
  'journal_entry',
  'purchase_document',
  'created_at',
] as const;
export const zFctEventDateSource = z.enum(FCT_EVENT_DATE_SOURCES);
export type FctEventDateSource = z.infer<typeof zFctEventDateSource>;

export const TAX_CALENDAR_READINESS_STATES = [
  'ready',
  'attention',
  'blocked',
  'filed',
  'receipt_stored',
] as const;
export const zTaxCalendarReadiness = z.enum(TAX_CALENDAR_READINESS_STATES);
export type TaxCalendarReadiness = z.infer<typeof zTaxCalendarReadiness>;

export const TAX_CALENDAR_RETURN_KINDS = [
  'vat_01_gtgt',
  'vat_01_cnkd',
  'pit_05_kk',
  'pit_05_qtt',
  'cit_03_tndn',
  'fs_annual',
  'fct_01_ntnn',
] as const;
export const zTaxCalendarReturnKind = z.enum(TAX_CALENDAR_RETURN_KINDS);
export type TaxCalendarReturnKind = z.infer<typeof zTaxCalendarReturnKind>;

export const zTaxCalendarHubInput = z.object({
  horizon: zTaxCalendarHorizon.optional(),
  year: z.number().int().min(2020).max(2100).optional(),
  fctCadence: zFctCadence.optional(),
  legalEntityId: zId.optional(),
});
export type TaxCalendarHubInput = z.infer<typeof zTaxCalendarHubInput>;

export const zTaxCalendarReceiptRef = z.object({
  id: zId,
  fileId: zId,
  receiptNumber: z.string().nullable(),
  submittedOn: zLocalDate,
});
export type TaxCalendarReceiptRef = z.infer<typeof zTaxCalendarReceiptRef>;

export const zTaxCalendarFctMeta = z.object({
  cadence: zFctCadence,
  eventDate: zLocalDate,
  eventDateSource: zFctEventDateSource,
  assessmentIds: z.array(zId).max(200),
  assessmentCount: z.number().int().min(1),
  draftCount: z.number().int().min(0),
  postedCount: z.number().int().min(0),
});
export type TaxCalendarFctMeta = z.infer<typeof zTaxCalendarFctMeta>;

export const zTaxCalendarHubItem = z.object({
  id: z.string().min(1).max(120),
  obligation: zTaxCalendarObligation,
  period: z.string().min(1).max(32),
  periodStart: zLocalDate,
  periodEnd: zLocalDate,
  dueDate: zLocalDate,
  daysLeft: z.number().int(),
  overdue: z.boolean(),
  legalBasis: z.string(),
  confirmed: z.boolean(),
  readiness: zTaxCalendarReadiness,
  filingStatus: z.enum(['not_filed', 'filed', 'receipt_stored']),
  returnKind: zTaxCalendarReturnKind.nullable(),
  doneMarked: z.boolean(),
  canMark: z.boolean(),
  receipt: zTaxCalendarReceiptRef.nullable(),
  estimatedAmountVnd: zMoney.nullable(),
  blockerCount: z.number().int().min(0),
  attentionCount: z.number().int().min(0),
  readinessNotes: z.array(z.string().max(200)).max(5),
  fctMeta: zTaxCalendarFctMeta.optional(),
});
export type TaxCalendarHubItem = z.infer<typeof zTaxCalendarHubItem>;

export const zTaxCalendarHubSummary = z.object({
  totalItems: z.number().int().min(0),
  overdueCount: z.number().int().min(0),
  dueSoon7dCount: z.number().int().min(0),
  dueSoon30dCount: z.number().int().min(0),
  blockedCount: z.number().int().min(0),
  attentionCount: z.number().int().min(0),
  readyCount: z.number().int().min(0),
  filedCount: z.number().int().min(0),
  receiptStoredCount: z.number().int().min(0),
  fctOpenCount: z.number().int().min(0),
  estimatedOpenOutflowVnd: zMoney,
  estimatedFctOutflowVnd: zMoney,
});
export type TaxCalendarHubSummary = z.infer<typeof zTaxCalendarHubSummary>;

export const zTaxCalendarHubOut = z.object({
  legalEntityId: zId,
  entityKind: z.string(),
  today: zLocalDate,
  horizon: zTaxCalendarHorizon,
  year: z.number().int(),
  from: zLocalDate,
  to: zLocalDate,
  fctCadence: zFctCadence,
  vatFilingPeriod: z.enum(['month', 'quarter']).nullable(),
  pitFilingPeriod: z.enum(['month', 'quarter']).nullable(),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  summary: zTaxCalendarHubSummary,
  items: z.array(zTaxCalendarHubItem),
  truncated: z.boolean(),
});
export type TaxCalendarHubOut = z.infer<typeof zTaxCalendarHubOut>;

export const zTaxCalendarBriefInput = zTaxCalendarHubInput.extend({
  lang: z.enum(['vi', 'en']).optional(),
});
export type TaxCalendarBriefInput = z.infer<typeof zTaxCalendarBriefInput>;

export const zTaxCalendarBriefAction = z.object({
  obligation: zTaxCalendarObligation,
  period: z.string().min(1).max(32),
  reason: z.string().min(1).max(200),
});
export type TaxCalendarBriefAction = z.infer<typeof zTaxCalendarBriefAction>;

export const zTaxCalendarBriefOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  summary: z.string().min(1).max(500),
  topActions: z.array(zTaxCalendarBriefAction).min(1).max(3),
  fallback: z.boolean(),
});
export type TaxCalendarBriefOut = z.infer<typeof zTaxCalendarBriefOut>;
