// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35A Slice 3 (#10913): Contract schemas for metered @Vy Client Portal Payment-Nudge,
// CSAT Recovery & Testimonial Drafter ('projects.portal_cash_csat_draft').
// Supports 3 modes:
//   - payment_nudge: polite reminder grounded in exact decimal.js remaining amount, invoice ref,
//     optional VietQR bank account and LDY... transfer memo (zero auto-send, zero URLs).
//   - csat_recovery: empathetic recovery reply for low CSAT (1-3 stars) + internal action checklist.
//   - testimonial_request: warm thank-you & optional testimonial/referral request for high CSAT (4-5 stars),
//     respecting allowTestimonialUse opt-in consent.
// Strictly read-only, draft-only, tainted: true, humanApprovalRequired: true.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PROJECT_PORTAL_CASH_CSAT_DRAFT_MODES = [
  'payment_nudge',
  'csat_recovery',
  'testimonial_request',
] as const;

export const PROJECT_PORTAL_CASH_CSAT_CHANNELS = [
  'email',
  'zalo_oa',
  'portal_reply',
] as const;

export const PROJECT_PORTAL_CASH_CSAT_LOCALES = ['vi', 'en'] as const;

export const PROJECT_PORTAL_CASH_CSAT_AI_STATES = [
  'ok',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
  'empty',
] as const;

export const PROJECT_PORTAL_CASH_CSAT_FALLBACK_REASONS = [
  'ai_off',
  'paused',
  'budget_exceeded',
  'busy',
  'leak_refused',
  'empty',
  'unavailable',
] as const;

export const PROJECT_PORTAL_CASH_CSAT_SUBJECT_MAX = 180;
export const PROJECT_PORTAL_CASH_CSAT_BODY_MAX = 2200;
export const PROJECT_PORTAL_CASH_CSAT_CHECKLIST_ITEM_MAX = 260;
export const PROJECT_PORTAL_CASH_CSAT_CHECKLIST_MAX = 6;

export const zProjectPortalCashCsatDraftMode = z.enum(PROJECT_PORTAL_CASH_CSAT_DRAFT_MODES);
export const zProjectPortalCashCsatChannel = z.enum(PROJECT_PORTAL_CASH_CSAT_CHANNELS);
export const zProjectPortalCashCsatLocale = z.enum(PROJECT_PORTAL_CASH_CSAT_LOCALES);
export const zProjectPortalCashCsatAiState = z.enum(PROJECT_PORTAL_CASH_CSAT_AI_STATES);
export const zProjectPortalCashCsatFallbackReason = z.enum(PROJECT_PORTAL_CASH_CSAT_FALLBACK_REASONS);

export const zProjectPortalCashCsatVyDraftInput = z
  .strictObject({
    projectId: zId,
    mode: zProjectPortalCashCsatDraftMode,
    channel: zProjectPortalCashCsatChannel.optional(),
    milestoneId: zId.optional(),
    ratingId: zId.optional(),
    portalLinkId: zId.optional(),
    locale: zProjectPortalCashCsatLocale.optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'payment_nudge' && !val.milestoneId) {
      ctx.addIssue({
        code: 'custom',
        path: ['milestoneId'],
        message: 'milestoneId is required for payment_nudge',
      });
    }
    if (
      (val.mode === 'csat_recovery' || val.mode === 'testimonial_request') &&
      !val.ratingId
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ratingId'],
        message: 'ratingId is required for csat_recovery and testimonial_request',
      });
    }
  });

export const zProjectPortalCashCsatPaymentFacts = z.object({
  milestoneId: zId,
  milestoneName: z.string().max(200),
  invoiceRef: z.string().max(120).nullable(),
  currency: z.enum(['VND', 'USD', 'EUR']),
  billedAmount: z.string().max(40),
  collectedAmount: z.string().max(40),
  remainingAmount: z.string().max(40),
  dueOn: z.string().max(20).nullable(),
  bankName: z.string().max(120).nullable(),
  bankCode: z.string().max(32).nullable(),
  bankAccountNumber: z.string().max(64).nullable(),
  transferMemo: z.string().max(40).nullable(),
});

export const zProjectPortalCashCsatRatingFacts = z.object({
  ratingId: zId,
  rating: z.number().int().min(1).max(5),
  targetKind: z.enum(['project', 'milestone', 'handover_pack']),
  targetLabel: z.string().max(200).nullable(),
  authorName: z.string().max(120),
  allowTestimonialUse: z.boolean(),
  openFeedbackCount: z.number().int().min(0),
  completedMilestoneCount: z.number().int().min(0),
  approvedDeliverableCount: z.number().int().min(0),
});

export const zProjectPortalCashCsatGroundedFacts = z.object({
  projectName: z.string().max(200),
  payment: zProjectPortalCashCsatPaymentFacts.nullable(),
  csat: zProjectPortalCashCsatRatingFacts.nullable(),
});

export const zProjectPortalCashCsatVyDraftResult = z.object({
  projectId: zId,
  mode: zProjectPortalCashCsatDraftMode,
  channel: zProjectPortalCashCsatChannel,
  locale: zProjectPortalCashCsatLocale,
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectPortalCashCsatAiState,
  fallbackReason: zProjectPortalCashCsatFallbackReason.optional(),
  subject: z.string().max(PROJECT_PORTAL_CASH_CSAT_SUBJECT_MAX).nullable(),
  messageBody: z.string().max(PROJECT_PORTAL_CASH_CSAT_BODY_MAX),
  internalChecklist: z
    .array(z.string().min(1).max(PROJECT_PORTAL_CASH_CSAT_CHECKLIST_ITEM_MAX))
    .max(PROJECT_PORTAL_CASH_CSAT_CHECKLIST_MAX),
  groundedFacts: zProjectPortalCashCsatGroundedFacts,
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});

export type ProjectPortalCashCsatDraftMode = z.infer<typeof zProjectPortalCashCsatDraftMode>;
export type ProjectPortalCashCsatChannel = z.infer<typeof zProjectPortalCashCsatChannel>;
export type ProjectPortalCashCsatLocale = z.infer<typeof zProjectPortalCashCsatLocale>;
export type ProjectPortalCashCsatAiState = z.infer<typeof zProjectPortalCashCsatAiState>;
export type ProjectPortalCashCsatFallbackReason = z.infer<typeof zProjectPortalCashCsatFallbackReason>;
export type ProjectPortalCashCsatGroundedFacts = z.infer<typeof zProjectPortalCashCsatGroundedFacts>;
export type ProjectPortalCashCsatVyDraftInput = z.infer<typeof zProjectPortalCashCsatVyDraftInput>;
export type ProjectPortalCashCsatVyDraftResult = z.infer<typeof zProjectPortalCashCsatVyDraftResult>;
