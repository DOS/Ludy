// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12C (#6672, S12-3): 1-click candidate recruiting email delivery via Email E1-E4 & Ly drafts.
import { z } from 'zod';
import { zId } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });

export const HR_CANDIDATE_EMAIL_TEMPLATE_KINDS = [
  'interview_invite',
  'rejection_thankyou',
  'offer_letter',
] as const;
export type HrCandidateEmailTemplateKind = (typeof HR_CANDIDATE_EMAIL_TEMPLATE_KINDS)[number];

export const HR_CANDIDATE_EMAIL_STATUSES = [
  'queued',
  'sent',
  'delivered',
  'bounced',
  'suppressed',
  'failed',
] as const;
export type HrCandidateEmailStatus = (typeof HR_CANDIDATE_EMAIL_STATUSES)[number];

export const HR_CANDIDATE_EMAIL_SOURCE = 'hr.candidate_email' as const;
export const HR_CANDIDATE_EMAIL_TEMPLATE = 'hr.candidate_email' as const;

export const HR_CANDIDATE_EMAIL_DRAFT_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'unavailable',
  'refused',
] as const;
export type HrCandidateEmailDraftAiReason = (typeof HR_CANDIDATE_EMAIL_DRAFT_AI_REASONS)[number];

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const zHrCandidateEmailList = z.strictObject({
  candidateId: zId.optional(),
  openingId: zId.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type HrCandidateEmailList = z.input<typeof zHrCandidateEmailList>;

export const zHrCandidateEmailDeliveryView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  candidateId: zId,
  openingId: zId.nullable(),
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  recipientEmail: z.string().nullable(),
  subject: z.string().nullable(),
  bodyPreview: z.string().nullable(),
  includeBookingLink: z.boolean(),
  outboxId: zId.nullable(),
  providerMessageId: z.string().nullable(),
  status: z.enum(HR_CANDIDATE_EMAIL_STATUSES),
  failureReason: z.string().nullable(),
  sentBy: zId.nullable(),
  sentAt: zInstant.nullable(),
  erasedAt: zInstant.nullable(),
  createdAt: zInstant,
  updatedAt: zInstant,
});
export type HrCandidateEmailDeliveryView = z.infer<typeof zHrCandidateEmailDeliveryView>;

export const zHrCandidateEmailSend = z.strictObject({
  candidateId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8000),
  includeBookingLink: z.boolean().default(false),
  bookingUrl: z.string().trim().min(1).max(512).optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrCandidateEmailSend = z.input<typeof zHrCandidateEmailSend>;

export const zHrCandidateEmailSendResult = z.strictObject({
  deliveryId: zId,
  candidateId: zId,
  openingId: zId.nullable(),
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  status: z.enum(HR_CANDIDATE_EMAIL_STATUSES),
  outboxId: zId.nullable(),
  includeBookingLink: z.boolean(),
  failureReason: z.string().nullable(),
  sentAt: zInstant.nullable(),
});
export type HrCandidateEmailSendResult = z.infer<typeof zHrCandidateEmailSendResult>;

export const zHrCandidateEmailPayload = z.strictObject({
  orgSlug: z.string().regex(SLUG_RE),
  orgName: z.string().trim().min(1).max(200),
  candidateId: zId,
  deliveryId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  subject: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(8000),
  bookingPath: z.string().trim().min(1).max(512).nullable().default(null),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrCandidateEmailPayload = z.infer<typeof zHrCandidateEmailPayload>;

export const zHrCandidateEmailSettle = z.strictObject({
  mailId: zId,
  outcome: z.enum(['sent', 'delivered', 'bounced', 'suppressed', 'failed', 'ambiguous']),
  failureReason: z.string().max(500).optional(),
  providerMessageId: z.string().max(255).optional(),
});
export type HrCandidateEmailSettle = z.infer<typeof zHrCandidateEmailSettle>;

export const zHrCandidateEmailDraftAsk = z.strictObject({
  candidateId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  includeBookingLink: z.boolean().default(false),
  bookingUrl: z.string().trim().min(1).max(512).optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrCandidateEmailDraftAsk = z.input<typeof zHrCandidateEmailDraftAsk>;

export const zHrCandidateEmailDraftResult = z.strictObject({
  candidateId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  lang: z.enum(['vi', 'en']),
  subjectTemplate: z.string(),
  bodyTemplate: z.string(),
  subjectPreview: z.string(),
  bodyPreview: z.string(),
  includeBookingLink: z.boolean(),
  autoRejected: z.literal(false),
  autoSent: z.literal(false),
  humanApprovalRequired: z.literal(true),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_CANDIDATE_EMAIL_DRAFT_AI_REASONS),
  }),
});
export type HrCandidateEmailDraftResult = z.infer<typeof zHrCandidateEmailDraftResult>;

export const zHrCandidateEmailDraftReadAsk = z.strictObject({
  candidateId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  includeBookingLink: z.boolean().default(false),
  bookingUrl: z.string().trim().min(1).max(512).optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrCandidateEmailDraftReadAsk = z.input<typeof zHrCandidateEmailDraftReadAsk>;

export const zHrCandidateEmailDraftAudit = z.strictObject({
  candidateId: zId,
  templateKind: z.enum(HR_CANDIDATE_EMAIL_TEMPLATE_KINDS),
  lang: z.enum(['vi', 'en']),
  includeBookingLink: z.boolean(),
  aiReason: z.enum(HR_CANDIDATE_EMAIL_DRAFT_AI_REASONS),
});
export type HrCandidateEmailDraftAudit = z.infer<typeof zHrCandidateEmailDraftAudit>;
