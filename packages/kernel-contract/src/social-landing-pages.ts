// SPDX-License-Identifier: AGPL-3.0-only
// One-page campaign landing pages and lead capture forms (/p/<slug>) feeding CRM pipelines with Uy draft (#12123).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  FEEDBACK_PUBLIC_TESTIMONIALS_MAX,
  zLandingPageTestimonialSuggestInput,
  zLandingPageTestimonialSuggestOutput,
} from './crm-feedback.ts';
import { zId } from './schemas.ts';

export const LANDING_PAGE_SLUG = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;
export const LANDING_PAGE_MAX_PUBLISHED = 25;
export const LANDING_PAGE_BENEFITS_MAX = 8;
export const LANDING_PAGE_FAQS_MAX = 8;
export const LANDING_PAGE_TESTIMONIALS_MAX = FEEDBACK_PUBLIC_TESTIMONIALS_MAX;

export const LANDING_PAGE_STATUSES = ['draft', 'published', 'archived'] as const;
export type LandingPageStatus = (typeof LANDING_PAGE_STATUSES)[number];

export const LANDING_PAGE_ACCENTS = ['brand', 'emerald', 'amber', 'rose', 'slate'] as const;
export type LandingPageAccent = (typeof LANDING_PAGE_ACCENTS)[number];

export const LANDING_PAGE_SUBMISSION_STATUSES = ['queued', 'processed', 'failed'] as const;
export type LandingPageSubmissionStatus = (typeof LANDING_PAGE_SUBMISSION_STATUSES)[number];

export const LANDING_PAGE_FIELD_MODES = ['required', 'optional', 'hidden'] as const;
export type LandingPageFieldMode = (typeof LANDING_PAGE_FIELD_MODES)[number];

export const LANDING_PAGE_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'refused', 'failed'] as const;
export type LandingPageAiState = (typeof LANDING_PAGE_AI_STATES)[number];

export const LANDING_PAGE_EMAIL_CONSENT_DEFAULT_VI = 'Tôi đồng ý nhận email tin tức và ưu đãi tiếp theo (có thể hủy đăng ký bất kỳ lúc nào).';

export const LANDING_PAGE_DEFAULT_FORM_FIELDS = {
  name: 'required',
  email: 'optional',
  phone: 'required',
  company: 'hidden',
  note: 'optional',
} as const satisfies LandingPageFormFields;

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) => z.string().trim().min(min).max(max).refine(noNul, 'NUL character');

export const zLandingPageFormFields = z
  .strictObject({
    name: z.enum(LANDING_PAGE_FIELD_MODES),
    email: z.enum(LANDING_PAGE_FIELD_MODES),
    phone: z.enum(LANDING_PAGE_FIELD_MODES),
    company: z.enum(LANDING_PAGE_FIELD_MODES),
    note: z.enum(LANDING_PAGE_FIELD_MODES),
  })
  .refine((v) => v.phone !== 'hidden' || v.email !== 'hidden', {
    message: 'at least one of phone or email must be visible on the form',
    path: ['phone'],
  });
export type LandingPageFormFields = z.infer<typeof zLandingPageFormFields>;

export const zLandingPageFaq = z.strictObject({
  question: zSafeText(1, 180),
  answer: zSafeText(1, 500),
});
export type LandingPageFaq = z.infer<typeof zLandingPageFaq>;

export const zLandingPageSummary = z.strictObject({
  id: zId,
  slug: z.string(),
  title: z.string(),
  status: z.enum(LANDING_PAGE_STATUSES),
  headline: z.string(),
  accent: z.enum(LANDING_PAGE_ACCENTS),
  pipelineId: zId.nullable(),
  stageId: zId.nullable(),
  sourceTag: z.string().nullable(),
  emailSequenceId: zId.nullable(),
  webChatEnabled: z.boolean(),
  allowPromoCode: z.boolean(),
  showTestimonials: z.boolean(),
  tainted: z.boolean(),
  publishedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  updatedAt: z.string(),
  createdAt: z.string(),
  submissionCount: z.number().int().min(0),
  dealCount: z.number().int().min(0),
  emailEnrolledCount: z.number().int().min(0),
});
export type LandingPageSummary = z.infer<typeof zLandingPageSummary>;

export const zLandingPageDetail = zLandingPageSummary.extend({
  subheadline: z.string().nullable(),
  heroFileId: zId.nullable(),
  benefits: z.array(z.string()),
  offerTitle: z.string().nullable(),
  offerHighlight: z.string().nullable(),
  offerNote: z.string().nullable(),
  faqs: z.array(zLandingPageFaq),
  ctaLabel: z.string(),
  thankYouMessage: z.string().nullable(),
  formFields: zLandingPageFormFields,
  emailConsentLabel: z.string().nullable(),
  testimonialIds: z.array(zId),
});
export type LandingPageDetail = z.infer<typeof zLandingPageDetail>;

export const zLandingPageCreateInput = z.strictObject({
  slug: z.string().trim().toLowerCase().regex(LANDING_PAGE_SLUG, 'slug must be 3 to 60 lowercase letters, digits or hyphens'),
  title: zSafeText(1, 120),
  headline: zSafeText(1, 160),
  subheadline: zSafeText(0, 400).nullable().optional(),
  heroFileId: zId.nullable().optional(),
  accent: z.enum(LANDING_PAGE_ACCENTS).optional(),
  benefits: z.array(zSafeText(1, 200)).max(LANDING_PAGE_BENEFITS_MAX).optional(),
  offerTitle: zSafeText(0, 120).nullable().optional(),
  offerHighlight: zSafeText(0, 120).nullable().optional(),
  offerNote: zSafeText(0, 300).nullable().optional(),
  faqs: z.array(zLandingPageFaq).max(LANDING_PAGE_FAQS_MAX).optional(),
  ctaLabel: zSafeText(1, 60).optional(),
  thankYouMessage: zSafeText(0, 400).nullable().optional(),
  formFields: zLandingPageFormFields.optional(),
  pipelineId: zId.nullable().optional(),
  stageId: zId.nullable().optional(),
  sourceTag: zSafeText(0, 80).nullable().optional(),
  emailSequenceId: zId.nullable().optional(),
  emailConsentLabel: zSafeText(0, 240).nullable().optional(),
  webChatEnabled: z.boolean().optional(),
  allowPromoCode: z.boolean().optional(),
  showTestimonials: z.boolean().optional(),
  testimonialIds: z.array(zId).max(LANDING_PAGE_TESTIMONIALS_MAX).optional(),
  tainted: z.boolean().optional(),
});
export type LandingPageCreateInput = z.infer<typeof zLandingPageCreateInput>;

export const zLandingPageUpdateInput = z.strictObject({
  id: zId,
  slug: z.string().trim().toLowerCase().regex(LANDING_PAGE_SLUG, 'slug must be 3 to 60 lowercase letters, digits or hyphens').optional(),
  title: zSafeText(1, 120).optional(),
  headline: zSafeText(1, 160).optional(),
  subheadline: zSafeText(0, 400).nullable().optional(),
  heroFileId: zId.nullable().optional(),
  accent: z.enum(LANDING_PAGE_ACCENTS).optional(),
  benefits: z.array(zSafeText(1, 200)).max(LANDING_PAGE_BENEFITS_MAX).optional(),
  offerTitle: zSafeText(0, 120).nullable().optional(),
  offerHighlight: zSafeText(0, 120).nullable().optional(),
  offerNote: zSafeText(0, 300).nullable().optional(),
  faqs: z.array(zLandingPageFaq).max(LANDING_PAGE_FAQS_MAX).optional(),
  ctaLabel: zSafeText(1, 60).optional(),
  thankYouMessage: zSafeText(0, 400).nullable().optional(),
  formFields: zLandingPageFormFields.optional(),
  pipelineId: zId.nullable().optional(),
  stageId: zId.nullable().optional(),
  sourceTag: zSafeText(0, 80).nullable().optional(),
  emailSequenceId: zId.nullable().optional(),
  emailConsentLabel: zSafeText(0, 240).nullable().optional(),
  webChatEnabled: z.boolean().optional(),
  allowPromoCode: z.boolean().optional(),
  showTestimonials: z.boolean().optional(),
  testimonialIds: z.array(zId).max(LANDING_PAGE_TESTIMONIALS_MAX).optional(),
  tainted: z.boolean().optional(),
});
export type LandingPageUpdateInput = z.infer<typeof zLandingPageUpdateInput>;

export const zLandingPagePublishInput = z.strictObject({
  id: zId,
  publish: z.boolean(),
});
export type LandingPagePublishInput = z.infer<typeof zLandingPagePublishInput>;

export const zLandingPageArchiveInput = z.strictObject({
  id: zId,
});
export type LandingPageArchiveInput = z.infer<typeof zLandingPageArchiveInput>;

export const zLandingPageDeleteInput = z.strictObject({
  id: zId,
});
export type LandingPageDeleteInput = z.infer<typeof zLandingPageDeleteInput>;

export const zLandingPageSubmissionLinkInput = z.strictObject({
  submissionId: zId,
  conversationId: zId.nullable().optional(),
  partyId: zId.nullable().optional(),
  dealId: zId.nullable().optional(),
  emailContactPointId: zId.nullable().optional(),
  emailEnrollmentId: zId.nullable().optional(),
  status: z.enum(LANDING_PAGE_SUBMISSION_STATUSES).optional(),
});
export type LandingPageSubmissionLinkInput = z.infer<typeof zLandingPageSubmissionLinkInput>;

export const zLandingPageSubmissionItem = z.strictObject({
  id: zId,
  pageId: zId,
  status: z.enum(LANDING_PAGE_SUBMISSION_STATUSES),
  conversationId: zId.nullable(),
  partyId: zId.nullable(),
  dealId: zId.nullable(),
  emailEnrollmentId: zId.nullable(),
  promoCodeId: zId.nullable(),
  consentVersion: z.string(),
  consentedAt: z.string(),
  emailMarketingConsent: z.boolean(),
  utmSource: z.string().nullable(),
  utmMedium: z.string().nullable(),
  utmCampaign: z.string().nullable(),
  utmContent: z.string().nullable(),
  utmTerm: z.string().nullable(),
  referrerHost: z.string().nullable(),
  createdAt: z.string(),
});
export type LandingPageSubmissionItem = z.infer<typeof zLandingPageSubmissionItem>;

export const zLandingPageDraftInput = z.strictObject({
  brief: zSafeText(5, 1000),
  offer: zSafeText(0, 400).optional(),
  audience: zSafeText(0, 300).optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type LandingPageDraftInput = z.infer<typeof zLandingPageDraftInput>;

export const zLandingPageDraftContent = z.strictObject({
  headline: zSafeText(1, 160),
  subheadline: zSafeText(1, 400),
  benefits: z.array(zSafeText(1, 200)).min(2).max(5),
  offerTitle: zSafeText(1, 120),
  offerHighlight: zSafeText(1, 120),
  offerNote: zSafeText(1, 300),
  faqs: z.array(zLandingPageFaq).min(2).max(4),
  ctaLabel: zSafeText(1, 60),
  tainted: z.literal(true),
});
export type LandingPageDraftContent = z.infer<typeof zLandingPageDraftContent>;

export const zLandingPageDraftOutput = z.strictObject({
  state: z.enum(LANDING_PAGE_AI_STATES),
  draft: zLandingPageDraftContent.nullable(),
});
export type LandingPageDraftOutput = z.infer<typeof zLandingPageDraftOutput>;

export const socialLandingPagesContract = {
  list: oc.input(z.strictObject({})).output(
    z.strictObject({
      pages: z.array(zLandingPageSummary),
      publishedCount: z.number().int().min(0),
      publishedLimit: z.number().int().positive(),
    }),
  ),
  get: oc.input(z.strictObject({ id: zId })).output(
    z.strictObject({
      page: zLandingPageDetail,
      aiStopped: z.boolean(),
      aiBudgetSpent: z.boolean(),
    }),
  ),
  create: oc.input(zLandingPageCreateInput).output(z.strictObject({ page: zLandingPageDetail })),
  update: oc.input(zLandingPageUpdateInput).output(z.strictObject({ page: zLandingPageDetail })),
  publish: oc.input(zLandingPagePublishInput).output(z.strictObject({ page: zLandingPageDetail })),
  archive: oc.input(zLandingPageArchiveInput).output(z.strictObject({ page: zLandingPageDetail })),
  remove: oc.input(zLandingPageDeleteInput).output(z.strictObject({ id: zId, deleted: z.literal(true) })),
  submissions: oc
    .input(z.strictObject({ pageId: zId, limit: z.number().int().min(1).max(100).optional() }))
    .output(z.strictObject({ items: z.array(zLandingPageSubmissionItem) })),
  draft: oc.input(zLandingPageDraftInput).output(zLandingPageDraftOutput),
  suggestTestimonials: oc.input(zLandingPageTestimonialSuggestInput).output(zLandingPageTestimonialSuggestOutput),
};
