// SPDX-License-Identifier: AGPL-3.0-only
// External Collaborator (CTV / KOC) Affiliate Tracking Links and Monthly Commission Statements (#12847, Wave I3).
// - Strictly single-level CTV/KOC model (zero MLM tiers, zero sub-affiliate trees).
// - All VND money amounts are decimal strings (NUMERIC(20,4) in SQL, decimal.js in TS; never JS floats).
// - CRM-side settlement tracking only (never auto-posts Finance journal vouchers).
// - Zero buyer PII / zero UUIDs in Customer Self-Service Hub CTV commission summary card.
// - Metered Uy (CTV promo-kit drafts, draft-only) and Dy (monthly settlement summary drafts & R2 human-approved outreach)
//   with 100% AI-off deterministic fallback parity.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const AFFILIATE_RATE_KINDS = ['percent', 'fixed_vnd'] as const;
export type AffiliateRateKind = (typeof AFFILIATE_RATE_KINDS)[number];
export const zAffiliateRateKind = z.enum(AFFILIATE_RATE_KINDS);

export const AFFILIATE_PARTNER_STATUSES = ['active', 'paused'] as const;
export type AffiliatePartnerStatus = (typeof AFFILIATE_PARTNER_STATUSES)[number];
export const zAffiliatePartnerStatus = z.enum(AFFILIATE_PARTNER_STATUSES);

export const AFFILIATE_LEDGER_ENTRY_KINDS = [
  'accrual',
  'clawback',
  'clawback_reversal',
  'carry_forward_out',
  'carry_forward_in',
  'settlement',
] as const;
export type AffiliateLedgerEntryKind = (typeof AFFILIATE_LEDGER_ENTRY_KINDS)[number];
export const zAffiliateLedgerEntryKind = z.enum(AFFILIATE_LEDGER_ENTRY_KINDS);

export const AFFILIATE_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type AffiliateAiState = (typeof AFFILIATE_AI_STATES)[number];

export const AFFILIATE_CODE_PATTERN = /^[A-Z0-9_-]{3,32}$/;
export const AFFILIATE_LANDING_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
export const AFFILIATE_QR_CODE_PATTERN = /^[A-Za-z0-9]{8,16}$/;
export const AFFILIATE_STATEMENT_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;
export const AFFILIATE_PARTNER_LIST_MAX = 100;
export const AFFILIATE_LEDGER_LIST_MAX = 200;
export const AFFILIATE_NOTE_MAX = 500;
export const AFFILIATE_PAYOUT_REF_MAX = 120;

const noNul = (value: string): boolean => !value.includes('\0');
const zSignedDecimal = z
  .string()
  .trim()
  .regex(/^-?\d{1,16}(?:\.\d{1,4})?$/, 'decimal string')
  .refine((v) => v.length <= 22, 'amount too long');
const zPositiveDecimal = z
  .string()
  .trim()
  .regex(/^(?:[1-9]\d{0,15}(?:\.\d{1,4})?|0\.(?=\d{1,4}$)\d*[1-9]\d*)$/, 'positive decimal string')
  .refine((v) => v.length <= 21, 'amount too long');

export const zAffiliateStatementMonth = z
  .string()
  .trim()
  .regex(AFFILIATE_STATEMENT_MONTH_PATTERN, 'statement month must be YYYY-MM');

export function normalizeAffiliateCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function sanitizeAffiliateCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const norm = normalizeAffiliateCode(raw);
  if (!AFFILIATE_CODE_PATTERN.test(norm)) return null;
  return norm;
}

export function currentVietnamMonth(nowMs = Date.now()): string {
  const shifted = new Date(nowMs + 7 * 3_600_000);
  return shifted.toISOString().slice(0, 7);
}

export function nextStatementMonth(month: string): string {
  if (!AFFILIATE_STATEMENT_MONTH_PATTERN.test(month)) {
    throw new Error(`Invalid statement month: ${month}`);
  }
  const year = Number.parseInt(month.slice(0, 4), 10);
  const m = Number.parseInt(month.slice(5, 7), 10);
  if (m === 12) return `${String(year + 1).padStart(4, '0')}-01`;
  return `${String(year).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}`;
}

export function statementMonthStartDate(month: string): string {
  if (!AFFILIATE_STATEMENT_MONTH_PATTERN.test(month)) {
    throw new Error(`Invalid statement month: ${month}`);
  }
  return `${month}-01`;
}

export function escapeAffiliateCsvCell(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  let text = String(raw).replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
  // Keep legitimate signed decimal numbers numeric for spreadsheets while guarding formula prefixes (including leading whitespace).
  if (!/^-?\d+(?:\.\d+)?$/.test(text) && /^[\t\r ]*[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

// ---------------------------------------------------------------------------
// Authenticated Partner, Ledger & Monthly Statement Views
// ---------------------------------------------------------------------------
export const zAffiliatePartnerView = z.strictObject({
  id: zId,
  partyId: zId,
  partyName: z.string(),
  partyEmail: z.string().nullable(),
  partyPhone: z.string().nullable(),
  code: z.string(),
  rateKind: zAffiliateRateKind,
  rateValue: z.string(),
  currency: z.literal('VND'),
  status: zAffiliatePartnerStatus,
  defaultLandingSlug: z.string().nullable(),
  campaignQrCode: z.string().nullable(),
  sharePath: z.string().nullable(),
  qrPath: z.string().nullable(),
  note: z.string().nullable(),
  financeHandoffNote: z.string().nullable(),
  lifetimeOrders: z.number().int().min(0),
  lifetimeAccruedVnd: z.string(),
  lifetimeClawbackVnd: z.string(),
  lifetimeNetEarnedVnd: z.string(),
  lifetimeSettledVnd: z.string(),
  outstandingVnd: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AffiliatePartnerView = z.infer<typeof zAffiliatePartnerView>;

export const zAffiliateLedgerEntryView = z.strictObject({
  id: zId,
  affiliatePartnerId: zId,
  partnerCode: z.string(),
  partnerName: z.string(),
  statementMonth: zAffiliateStatementMonth,
  entryKind: zAffiliateLedgerEntryKind,
  amount: z.string(),
  currency: z.literal('VND'),
  orderNetBase: z.string().nullable(),
  rateKind: zAffiliateRateKind.nullable(),
  rateValue: z.string().nullable(),
  salesOrderId: zId.nullable(),
  salesOrderNumber: z.string().nullable(),
  orderReturnClaimId: zId.nullable(),
  sourceLedgerId: zId.nullable(),
  payoutRef: z.string().nullable(),
  financeHandoffNote: z.string().nullable(),
  note: z.string().nullable(),
  actorUserId: zId.nullable(),
  createdAt: z.string(),
});
export type AffiliateLedgerEntryView = z.infer<typeof zAffiliateLedgerEntryView>;

export const zAffiliatePartnerListInput = z.strictObject({
  status: zAffiliatePartnerStatus.optional(),
  search: z.string().trim().max(64).refine(noNul, 'no NUL character').optional(),
  limit: z.number().int().min(1).max(AFFILIATE_PARTNER_LIST_MAX).optional(),
});
export type AffiliatePartnerListInput = z.infer<typeof zAffiliatePartnerListInput>;

export const zAffiliatePartnerListResult = z.strictObject({
  partners: z.array(zAffiliatePartnerView),
  activeCount: z.number().int().min(0),
  pausedCount: z.number().int().min(0),
  totalOutstandingVnd: z.string(),
});
export type AffiliatePartnerListResult = z.infer<typeof zAffiliatePartnerListResult>;

export const zAffiliatePartnerGetInput = z.strictObject({
  affiliatePartnerId: zId,
  limit: z.number().int().min(1).max(AFFILIATE_LEDGER_LIST_MAX).optional(),
});
export type AffiliatePartnerGetInput = z.infer<typeof zAffiliatePartnerGetInput>;

export const zAffiliatePartnerDetail = z.strictObject({
  partner: zAffiliatePartnerView,
  entries: z.array(zAffiliateLedgerEntryView),
});
export type AffiliatePartnerDetail = z.infer<typeof zAffiliatePartnerDetail>;

// ---------------------------------------------------------------------------
// Partner Registration, Rate/Status Updates, Manual Attribution
// ---------------------------------------------------------------------------
export const zAffiliatePartnerRegisterInput = z
  .strictObject({
    partyId: zId,
    code: z
      .string()
      .trim()
      .transform(normalizeAffiliateCode)
      .refine((v) => AFFILIATE_CODE_PATTERN.test(v), 'code must be 3-32 uppercase letters, digits, hyphens, or underscores'),
    rateKind: zAffiliateRateKind,
    rateValue: zPositiveDecimal,
    defaultLandingSlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(AFFILIATE_LANDING_SLUG_PATTERN, 'invalid landing page slug')
      .nullable()
      .optional(),
    campaignQrCode: z
      .string()
      .trim()
      .regex(AFFILIATE_QR_CODE_PATTERN, 'invalid campaign QR code')
      .nullable()
      .optional(),
    note: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
    financeHandoffNote: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  })
  .superRefine((input, ctx) => {
    const val = Number(input.rateValue);
    if (input.rateKind === 'percent' && (!(val > 0) || val > 100)) {
      ctx.addIssue({ code: 'custom', path: ['rateValue'], message: 'percent rate must be between 0 and 100' });
    }
    if (input.rateKind === 'fixed_vnd' && (!(val >= 1) || val > 1_000_000_000)) {
      ctx.addIssue({ code: 'custom', path: ['rateValue'], message: 'fixed_vnd rate must be between 1 and 1,000,000,000' });
    }
  });
export type AffiliatePartnerRegisterInput = z.infer<typeof zAffiliatePartnerRegisterInput>;

export const zAffiliatePartnerUpdateInput = z
  .strictObject({
    affiliatePartnerId: zId,
    rateKind: zAffiliateRateKind.optional(),
    rateValue: zPositiveDecimal.optional(),
    defaultLandingSlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(AFFILIATE_LANDING_SLUG_PATTERN, 'invalid landing page slug')
      .nullable()
      .optional(),
    campaignQrCode: z
      .string()
      .trim()
      .regex(AFFILIATE_QR_CODE_PATTERN, 'invalid campaign QR code')
      .nullable()
      .optional(),
    note: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
    financeHandoffNote: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if ((input.rateKind !== undefined) !== (input.rateValue !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['rateValue'], message: 'rateKind and rateValue must be updated together' });
    }
    if (input.rateKind && input.rateValue) {
      const val = Number(input.rateValue);
      if (input.rateKind === 'percent' && (!(val > 0) || val > 100)) {
        ctx.addIssue({ code: 'custom', path: ['rateValue'], message: 'percent rate must be between 0 and 100' });
      }
      if (input.rateKind === 'fixed_vnd' && (!(val >= 1) || val > 1_000_000_000)) {
        ctx.addIssue({ code: 'custom', path: ['rateValue'], message: 'fixed_vnd rate must be between 1 and 1,000,000,000' });
      }
    }
  });
export type AffiliatePartnerUpdateInput = z.infer<typeof zAffiliatePartnerUpdateInput>;

export const zAffiliatePartnerSetStatusInput = z.strictObject({
  affiliatePartnerId: zId,
  status: zAffiliatePartnerStatus,
});
export type AffiliatePartnerSetStatusInput = z.infer<typeof zAffiliatePartnerSetStatusInput>;

export const zAffiliateAttributeOrderInput = z.strictObject({
  salesOrderId: zId,
  affiliatePartnerId: zId,
});
export type AffiliateAttributeOrderInput = z.infer<typeof zAffiliateAttributeOrderInput>;

export const zAffiliateAttributeOrderResult = z.strictObject({
  salesOrderId: zId,
  affiliatePartnerId: zId,
  affiliateCode: z.string(),
  accruedEntry: zAffiliateLedgerEntryView.nullable(),
});
export type AffiliateAttributeOrderResult = z.infer<typeof zAffiliateAttributeOrderResult>;

// ---------------------------------------------------------------------------
// Monthly Commission Statements, Settlement Lock & CSV Export
// ---------------------------------------------------------------------------
export const zAffiliateMonthlyPartnerRow = z.strictObject({
  affiliatePartnerId: zId,
  partyId: zId,
  partnerName: z.string(),
  partnerEmail: z.string().nullable(),
  code: z.string(),
  status: zAffiliatePartnerStatus,
  rateKind: zAffiliateRateKind,
  rateValue: z.string(),
  statementMonth: zAffiliateStatementMonth,
  orderCount: z.number().int().min(0),
  clawbackCount: z.number().int().min(0),
  orderNetBaseVnd: z.string(),
  accruedVnd: z.string(),
  clawbackVnd: z.string(),
  netPayableVnd: z.string(),
  settledVnd: z.string(),
  settled: z.boolean(),
  settledAt: z.string().nullable(),
  payoutRef: z.string().nullable(),
  financeHandoffNote: z.string().nullable(),
  hasAnomalyFlag: z.boolean(),
});
export type AffiliateMonthlyPartnerRow = z.infer<typeof zAffiliateMonthlyPartnerRow>;

export const zAffiliateMonthlyStatementInput = z.strictObject({
  statementMonth: zAffiliateStatementMonth.optional(),
  affiliatePartnerId: zId.optional(),
});
export type AffiliateMonthlyStatementInput = z.infer<typeof zAffiliateMonthlyStatementInput>;

export const zAffiliateMonthlyStatementResult = z.strictObject({
  statementMonth: zAffiliateStatementMonth,
  currency: z.literal('VND'),
  rows: z.array(zAffiliateMonthlyPartnerRow),
  entries: z.array(zAffiliateLedgerEntryView),
  totals: z.strictObject({
    partnerCount: z.number().int().min(0),
    settledPartnerCount: z.number().int().min(0),
    unsettledPartnerCount: z.number().int().min(0),
    orderCount: z.number().int().min(0),
    accruedVnd: z.string(),
    clawbackVnd: z.string(),
    netPayableVnd: z.string(),
    settledVnd: z.string(),
    unsettledPayableVnd: z.string(),
  }),
});
export type AffiliateMonthlyStatementResult = z.infer<typeof zAffiliateMonthlyStatementResult>;

export const zAffiliateSettleMonthInput = z.strictObject({
  affiliatePartnerId: zId,
  statementMonth: zAffiliateStatementMonth,
  expectedNetPayableVnd: zPositiveDecimal,
  payoutRef: z.string().trim().min(1).max(AFFILIATE_PAYOUT_REF_MAX).refine(noNul, 'no NUL character'),
  financeHandoffNote: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  note: z.string().trim().max(AFFILIATE_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
});
export type AffiliateSettleMonthInput = z.infer<typeof zAffiliateSettleMonthInput>;

export const zAffiliateSettleMonthResult = z.strictObject({
  entry: zAffiliateLedgerEntryView,
  settledAmountVnd: z.string(),
  statementMonth: zAffiliateStatementMonth,
  financeNotice: z.string(),
});
export type AffiliateSettleMonthResult = z.infer<typeof zAffiliateSettleMonthResult>;

export const zAffiliateStatementCsvInput = z.strictObject({
  statementMonth: zAffiliateStatementMonth,
  affiliatePartnerId: zId.optional(),
});
export type AffiliateStatementCsvInput = z.infer<typeof zAffiliateStatementCsvInput>;

export const zAffiliateStatementCsvResult = z.strictObject({
  filename: z.string(),
  statementMonth: zAffiliateStatementMonth,
  rowCount: z.number().int().min(0),
  csv: z.string(),
});
export type AffiliateStatementCsvResult = z.infer<typeof zAffiliateStatementCsvResult>;

// ---------------------------------------------------------------------------
// Metered AI Helpers: Uy (CTV Promo-Kit Draft) & Dy (Settlement Notice Draft + R2 Send)
// ---------------------------------------------------------------------------
export const zAffiliatePromoKitDraftInput = z.strictObject({
  statementMonth: zAffiliateStatementMonth.optional(),
  affiliatePartnerId: zId.optional(),
  offerFocus: z.string().trim().max(120).refine(noNul, 'no NUL character').optional(),
  locale: z.enum(['vi', 'en']).default('vi'),
});
export type AffiliatePromoKitDraftInput = z.infer<typeof zAffiliatePromoKitDraftInput>;

export const zAffiliateTopPartnerRank = z.strictObject({
  affiliatePartnerId: zId,
  code: z.string(),
  partnerName: z.string(),
  orderCount: z.number().int().min(0),
  netPayableVnd: z.string(),
});

export const zAffiliatePromoKitDraftResult = z.strictObject({
  statementMonth: zAffiliateStatementMonth,
  ai: z.enum(AFFILIATE_AI_STATES),
  tainted: z.boolean(),
  topPartners: z.array(zAffiliateTopPartnerRank),
  headline: z.string(),
  caption: z.string(),
  ctaText: z.string(),
  sharePath: z.string().nullable(),
});
export type AffiliatePromoKitDraftResult = z.infer<typeof zAffiliatePromoKitDraftResult>;

export const zAffiliateSettlementDraftInput = z.strictObject({
  affiliatePartnerId: zId,
  statementMonth: zAffiliateStatementMonth,
  locale: z.enum(['vi', 'en']).default('vi'),
});
export type AffiliateSettlementDraftInput = z.infer<typeof zAffiliateSettlementDraftInput>;

export const zAffiliateSettlementDraftResult = z.strictObject({
  affiliatePartnerId: zId,
  statementMonth: zAffiliateStatementMonth,
  ai: z.enum(AFFILIATE_AI_STATES),
  tainted: z.boolean(),
  recipientEmail: z.string().nullable(),
  hasClawbacks: z.boolean(),
  hasAnomalyFlag: z.boolean(),
  netPayableVnd: z.string(),
  settled: z.boolean(),
  subject: z.string(),
  body: z.string(),
});
export type AffiliateSettlementDraftResult = z.infer<typeof zAffiliateSettlementDraftResult>;

export const zAffiliateSendSettlementNoticeInput = z.strictObject({
  affiliatePartnerId: zId,
  statementMonth: zAffiliateStatementMonth,
  locale: z.enum(['vi', 'en']).default('vi'),
  subject: z.string().trim().min(1).max(160).refine(noNul, 'no NUL character').optional(),
  body: z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character').optional(),
  expectedNetPayableVnd: zSignedDecimal.optional(),
  expectedSettled: z.boolean().optional(),
});
export type AffiliateSendSettlementNoticeInput = z.infer<typeof zAffiliateSendSettlementNoticeInput>;

export const zAffiliateSendSettlementNoticeResult = z.strictObject({
  affiliatePartnerId: zId,
  statementMonth: zAffiliateStatementMonth,
  mailId: zId,
  queuedTo: z.string(),
  netPayableVnd: z.string(),
  settled: z.boolean(),
});
export type AffiliateSendSettlementNoticeResult = z.infer<typeof zAffiliateSendSettlementNoticeResult>;

// ---------------------------------------------------------------------------
// Public Zero-PII / Zero-UUID Customer Self-Service Hub Affiliate Card
// ---------------------------------------------------------------------------
export const zCustomerPortalPublicAffiliateMonth = z.strictObject({
  month: zAffiliateStatementMonth,
  orderCount: z.number().int().min(0),
  accrued: z.string(),
  clawback: z.string(),
  netPayable: z.string(),
  settled: z.boolean(),
  settledAt: z.string().nullable(),
});
export type CustomerPortalPublicAffiliateMonth = z.infer<typeof zCustomerPortalPublicAffiliateMonth>;

export const zCustomerPortalPublicAffiliate = z.strictObject({
  code: z.string(),
  status: zAffiliatePartnerStatus,
  rateKind: zAffiliateRateKind,
  rateValue: z.string(),
  currency: z.literal('VND'),
  sharePath: z.string().nullable(),
  qrPath: z.string().nullable(),
  currentMonth: zAffiliateStatementMonth,
  currentMonthOrders: z.number().int().min(0),
  currentMonthAccrued: z.string(),
  currentMonthClawback: z.string(),
  currentMonthNet: z.string(),
  currentMonthSettled: z.boolean(),
  lifetimeNetEarned: z.string(),
  lifetimeSettled: z.string(),
  recentMonths: z.array(zCustomerPortalPublicAffiliateMonth),
});
export type CustomerPortalPublicAffiliate = z.infer<typeof zCustomerPortalPublicAffiliate>;
