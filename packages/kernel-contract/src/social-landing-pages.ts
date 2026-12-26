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
export const LANDING_PAGE_CATALOG_ITEMS_MAX = 12;
export const LANDING_PAGE_CATALOG_MAX_QTY_MIN = 1;
export const LANDING_PAGE_CATALOG_MAX_QTY_MAX = 999;
export const LANDING_PAGE_TESTIMONIALS_MAX = FEEDBACK_PUBLIC_TESTIMONIALS_MAX;

export const LANDING_PAGE_STATUSES = ['draft', 'published', 'archived'] as const;
export type LandingPageStatus = (typeof LANDING_PAGE_STATUSES)[number];

export const LANDING_PAGE_ACCENTS = ['brand', 'emerald', 'amber', 'rose', 'slate'] as const;
export type LandingPageAccent = (typeof LANDING_PAGE_ACCENTS)[number];

export const LANDING_PAGE_SUBMISSION_STATUSES = ['queued', 'processed', 'failed'] as const;
export type LandingPageSubmissionStatus = (typeof LANDING_PAGE_SUBMISSION_STATUSES)[number];

export const LANDING_PAGE_SUBMISSION_KINDS = ['lead', 'order'] as const;
export type LandingPageSubmissionKind = (typeof LANDING_PAGE_SUBMISSION_KINDS)[number];

export const LANDING_PAGE_CATALOG_SOURCE_KINDS = ['quote_preset', 'stock_item', 'custom'] as const;
export type LandingPageCatalogSourceKind = (typeof LANDING_PAGE_CATALOG_SOURCE_KINDS)[number];

export const LANDING_PAGE_CATALOG_VAT_RATES = ['0%', '5%', '8%', '10%', 'exempt'] as const;
export type LandingPageCatalogVatRate = (typeof LANDING_PAGE_CATALOG_VAT_RATES)[number];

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

const zPositiveUnitPrice = z
  .string()
  .trim()
  .regex(/^\d{1,16}(?:\.\d{1,4})?$/, 'positive decimal price with up to 4 decimals')
  .refine((v) => /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/.test(v), 'unitPrice must be greater than 0');

export const zLandingPageCatalogItem = z.strictObject({
  id: zId,
  sortOrder: z.number().int().min(0).max(LANDING_PAGE_CATALOG_ITEMS_MAX - 1),
  sourceKind: z.enum(LANDING_PAGE_CATALOG_SOURCE_KINDS),
  sourceId: zId.nullable(),
  displayTitle: zSafeText(1, 160),
  description: zSafeText(0, 400).nullable(),
  unit: zSafeText(1, 30).nullable(),
  mediaFileId: zId.nullable(),
  unitPrice: zPositiveUnitPrice,
  flashPriceAmount: zPositiveUnitPrice.nullable(),
  flashStartsAt: z.string().nullable(),
  flashEndsAt: z.string().nullable(),
  flashActive: z.boolean(),
  effectivePrice: zPositiveUnitPrice,
  quantityCap: z.number().int().min(0).max(1_000_000).nullable(),
  quantitySold: z.number().int().min(0),
  remainingQuantity: z.number().int().min(0).nullable(),
  outOfStock: z.boolean(),
  soldOut: z.boolean(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  vatRate: z.enum(LANDING_PAGE_CATALOG_VAT_RATES),
  maxQty: z.number().int().min(LANDING_PAGE_CATALOG_MAX_QTY_MIN).max(LANDING_PAGE_CATALOG_MAX_QTY_MAX),
  active: z.boolean(),
});
export type LandingPageCatalogItem = z.infer<typeof zLandingPageCatalogItem>;

export const zLandingPageCatalogItemInput = z
  .strictObject({
    id: zId.optional(),
    sourceKind: z.enum(LANDING_PAGE_CATALOG_SOURCE_KINDS),
    sourceId: zId.nullable().optional(),
    displayTitle: zSafeText(1, 160),
    description: zSafeText(0, 400).nullable().optional(),
    unit: zSafeText(1, 30).nullable().optional(),
    mediaFileId: zId.nullable().optional(),
    unitPrice: zPositiveUnitPrice,
    flashPriceAmount: zPositiveUnitPrice.nullable().optional(),
    flashStartsAt: z.iso.datetime({ offset: true }).nullable().optional(),
    flashEndsAt: z.iso.datetime({ offset: true }).nullable().optional(),
    quantityCap: z.number().int().min(0).max(1_000_000).nullable().optional(),
    outOfStock: z.boolean().optional(),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('VND'),
    vatRate: z.enum(LANDING_PAGE_CATALOG_VAT_RATES).default('0%'),
    maxQty: z.number().int().min(LANDING_PAGE_CATALOG_MAX_QTY_MIN).max(LANDING_PAGE_CATALOG_MAX_QTY_MAX).default(10),
    active: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (v.sourceKind === 'custom' && v.sourceId != null) {
      ctx.addIssue({ code: 'custom', message: 'custom catalog items must not set sourceId', path: ['sourceId'] });
    }
    if (v.sourceKind !== 'custom' && v.sourceId == null) {
      ctx.addIssue({ code: 'custom', message: 'sourceId is required for quote_preset or stock_item', path: ['sourceId'] });
    }
    const hasPrice = v.flashPriceAmount != null;
    const hasStart = v.flashStartsAt != null;
    const hasEnd = v.flashEndsAt != null;
    if (hasPrice || hasStart || hasEnd) {
      if (!hasPrice || !hasStart || !hasEnd) {
        ctx.addIssue({ code: 'custom', message: 'flashPriceAmount, flashStartsAt, and flashEndsAt must all be set together', path: ['flashPriceAmount'] });
      } else if (Date.parse(v.flashStartsAt!) >= Date.parse(v.flashEndsAt!)) {
        ctx.addIssue({ code: 'custom', message: 'flashEndsAt must be after flashStartsAt', path: ['flashEndsAt'] });
      }
    }
  });
export type LandingPageCatalogItemInput = z.infer<typeof zLandingPageCatalogItemInput>;

const zLandingPageCatalogItemsInput = z
  .array(zLandingPageCatalogItemInput)
  .max(LANDING_PAGE_CATALOG_ITEMS_MAX)
  .superRefine((items, ctx) => {
    const currencies = new Set(items.filter((i) => i.active).map((i) => i.currency));
    if (currencies.size > 1) {
      ctx.addIssue({ code: 'custom', message: 'all active catalog items on a page must share one currency' });
    }
  });

export const zLandingPageCatalogSaveInput = z.strictObject({
  pageId: zId,
  catalogEnabled: z.boolean().optional(),
  checkoutCtaLabel: zSafeText(0, 60).nullable().optional(),
  items: zLandingPageCatalogItemsInput,
});
export type LandingPageCatalogSaveInput = z.infer<typeof zLandingPageCatalogSaveInput>;

export const zLandingPageCatalogSourceItem = z.strictObject({
  sourceKind: z.enum(['quote_preset', 'stock_item']),
  sourceId: zId,
  displayTitle: z.string(),
  description: z.string().nullable(),
  unit: z.string().nullable(),
  unitPrice: z.string().nullable(),
  currency: z.string(),
  vatRate: z.enum(LANDING_PAGE_CATALOG_VAT_RATES),
  sku: z.string().nullable(),
});
export type LandingPageCatalogSourceItem = z.infer<typeof zLandingPageCatalogSourceItem>;

export const zLandingPageCatalogSourcesOutput = z.strictObject({
  crmEnabled: z.boolean(),
  financeEnabled: z.boolean(),
  presets: z.array(zLandingPageCatalogSourceItem),
  stockItems: z.array(zLandingPageCatalogSourceItem),
});
export type LandingPageCatalogSourcesOutput = z.infer<typeof zLandingPageCatalogSourcesOutput>;

export const zLandingPageCatalogCopyDraftInput = z.strictObject({
  pageId: zId,
  language: z.enum(['vi', 'en']).default('vi'),
});
export type LandingPageCatalogCopyDraftInput = z.infer<typeof zLandingPageCatalogCopyDraftInput>;

export const zLandingPageCatalogCopyDraftContent = z.strictObject({
  offerTitle: zSafeText(1, 120),
  offerHighlight: zSafeText(1, 120),
  offerNote: zSafeText(1, 300),
  checkoutCtaLabel: zSafeText(1, 60),
  faqs: z.array(zLandingPageFaq).min(2).max(4),
  tainted: z.literal(true),
});
export type LandingPageCatalogCopyDraftContent = z.infer<typeof zLandingPageCatalogCopyDraftContent>;

export const zLandingPageCatalogCopyDraftOutput = z.strictObject({
  state: z.enum(LANDING_PAGE_AI_STATES),
  draft: zLandingPageCatalogCopyDraftContent.nullable(),
});
export type LandingPageCatalogCopyDraftOutput = z.infer<typeof zLandingPageCatalogCopyDraftOutput>;

// Restock a sold-out or limited-quantity mini-catalog item (#12849, Wave I5).
export const zLandingPageCatalogRestockInput = z.strictObject({
  pageId: zId,
  catalogItemId: zId,
  addQuantity: z.number().int().min(1).max(1_000_000).optional(),
  clearQuantityCap: z.boolean().optional(),
  clearOutOfStock: z.boolean().default(true),
});
export type LandingPageCatalogRestockInput = z.infer<typeof zLandingPageCatalogRestockInput>;

export const zLandingPageCatalogRestockOutput = z.strictObject({
  item: zLandingPageCatalogItem,
  wasSoldOut: z.boolean(),
  nowSoldOut: z.boolean(),
  restockedEventEmitted: z.boolean(),
});
export type LandingPageCatalogRestockOutput = z.infer<typeof zLandingPageCatalogRestockOutput>;

// Uy metered pre-drop teaser & last-call copy draft for flash sales and limited drops (#12849, Wave I5).
export const zLandingPageFlashCopyDraftInput = z.strictObject({
  pageId: zId,
  catalogItemId: zId.optional(),
  angle: z.enum(['pre_drop', 'last_call']).default('pre_drop'),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type LandingPageFlashCopyDraftInput = z.infer<typeof zLandingPageFlashCopyDraftInput>;

export const zLandingPageFlashCopyDraftContent = z.strictObject({
  socialCaption: zSafeText(1, 800),
  emailSubject: zSafeText(1, 160),
  emailBody: zSafeText(1, 1000),
  tainted: z.literal(true),
});
export type LandingPageFlashCopyDraftContent = z.infer<typeof zLandingPageFlashCopyDraftContent>;

export const zLandingPageFlashCopyDraftOutput = z.strictObject({
  state: z.enum(LANDING_PAGE_AI_STATES),
  draft: zLandingPageFlashCopyDraftContent.nullable(),
});
export type LandingPageFlashCopyDraftOutput = z.infer<typeof zLandingPageFlashCopyDraftOutput>;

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
  catalogEnabled: z.boolean(),
  checkoutCtaLabel: z.string().nullable(),
  catalogItemCount: z.number().int().min(0),
  showTestimonials: z.boolean(),
  tainted: z.boolean(),
  publishedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  updatedAt: z.string(),
  createdAt: z.string(),
  submissionCount: z.number().int().min(0),
  orderCount: z.number().int().min(0),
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
  catalogItems: z.array(zLandingPageCatalogItem),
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
  catalogEnabled: z.boolean().optional(),
  checkoutCtaLabel: zSafeText(0, 60).nullable().optional(),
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
  catalogEnabled: z.boolean().optional(),
  checkoutCtaLabel: zSafeText(0, 60).nullable().optional(),
  showTestimonials: z.boolean().optional(),
  testimonialIds: z.array(zId).max(LANDING_PAGE_TESTIMONIALS_MAX).optional(),
  // Replaces the page's catalog in the same transaction, so a refused catalog never leaves the page half saved (#12659).
  catalogItems: zLandingPageCatalogItemsInput.optional(),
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
  salesOrderId: zId.nullable().optional(),
  emailContactPointId: zId.nullable().optional(),
  emailEnrollmentId: zId.nullable().optional(),
  status: z.enum(LANDING_PAGE_SUBMISSION_STATUSES).optional(),
});
export type LandingPageSubmissionLinkInput = z.infer<typeof zLandingPageSubmissionLinkInput>;

export const zLandingPageSubmissionItem = z.strictObject({
  id: zId,
  pageId: zId,
  submissionKind: z.enum(LANDING_PAGE_SUBMISSION_KINDS),
  status: z.enum(LANDING_PAGE_SUBMISSION_STATUSES),
  conversationId: zId.nullable(),
  partyId: zId.nullable(),
  dealId: zId.nullable(),
  salesOrderId: zId.nullable(),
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
  catalogSave: oc.input(zLandingPageCatalogSaveInput).output(z.strictObject({ page: zLandingPageDetail })),
  catalogRestock: oc.input(zLandingPageCatalogRestockInput).output(zLandingPageCatalogRestockOutput),
  catalogSources: oc.input(z.strictObject({})).output(zLandingPageCatalogSourcesOutput),
  catalogCopyDraft: oc.input(zLandingPageCatalogCopyDraftInput).output(zLandingPageCatalogCopyDraftOutput),
  flashCopyDraft: oc.input(zLandingPageFlashCopyDraftInput).output(zLandingPageFlashCopyDraftOutput),
  draft: oc.input(zLandingPageDraftInput).output(zLandingPageDraftOutput),
  suggestTestimonials: oc.input(zLandingPageTestimonialSuggestInput).output(zLandingPageTestimonialSuggestOutput),
};
