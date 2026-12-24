// SPDX-License-Identifier: AGPL-3.0-only
// Post-Order and Post-Booking CSAT Collector (/-/feedback#<token>) and Verified Testimonials Social Proof (#12508, Wave G4).
// - Opaque 43-char 256-bit base64url token lives strictly in URL fragment `/-/feedback#<token>`.
// - Public feedback views and Verified Testimonials social proof blocks expose ONLY safe display name/initials
//   (never phone, email, address, or internal UUIDs).
// - Strict consent + owner/admin moderation gate: ONLY 4-5 star rows with publicConsent = true AND
//   moderationStatus = 'approved' AND erasedAt IS NULL may render publicly.
import { z } from 'zod';
import { zId, zLocalizationPack } from './schemas.ts';

export const FEEDBACK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const FEEDBACK_TARGET_REF_PATTERN = /^[0-9a-f]{32}$/;
export const FEEDBACK_PAGE_PATH = '/-/feedback' as const;
export const FEEDBACK_LINK_DEFAULT_DAYS = 30;
export const FEEDBACK_LINK_MIN_DAYS = 1;
export const FEEDBACK_LINK_MAX_DAYS = 365;
export const FEEDBACK_COMMENT_MAX = 1000;
export const FEEDBACK_DISPLAY_NAME_MAX = 80;
export const FEEDBACK_RECOVERY_NOTE_MAX = 1000;
export const FEEDBACK_PUBLIC_TESTIMONIALS_MAX = 6;
export const FEEDBACK_LIST_LIMIT_MAX = 100;
export const FEEDBACK_DEFAULT_DISPLAY_NAME = 'Khách hàng đã xác thực';

export const FEEDBACK_SOURCE_KINDS = ['order', 'booking'] as const;
export type FeedbackSourceKind = (typeof FEEDBACK_SOURCE_KINDS)[number];

export const FEEDBACK_MODERATION_STATUSES = ['pending', 'approved', 'hidden'] as const;
export type FeedbackModerationStatus = (typeof FEEDBACK_MODERATION_STATUSES)[number];

export const FEEDBACK_RECOVERY_STATUSES = ['none', 'open', 'resolved'] as const;
export type FeedbackRecoveryStatus = (typeof FEEDBACK_RECOVERY_STATUSES)[number];

export const FEEDBACK_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type FeedbackAiState = (typeof FEEDBACK_AI_STATES)[number];

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const URL_PATTERN = /(https?:\/\/|www\.)/i;
const noNul = (value: string) => !value.includes('\u0000');

// Rejects emails, URLs, NUL bytes, and phone-like sequences (>= 8 digits) so public testimonials
// never accidentally display customer contact information.
export function isSafeFeedbackDisplayName(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.length > FEEDBACK_DISPLAY_NAME_MAX) return false;
  if (!noNul(trimmed)) return false;
  if (EMAIL_PATTERN.test(trimmed)) return false;
  if (URL_PATTERN.test(trimmed)) return false;
  const digitCount = trimmed.replace(/[^0-9]/g, '').length;
  if (digitCount >= 8) return false;
  return true;
}

const zSafeDisplayName = z
  .string()
  .trim()
  .max(FEEDBACK_DISPLAY_NAME_MAX)
  .refine(isSafeFeedbackDisplayName, 'Tên hiển thị không được chứa email, số điện thoại hoặc đường dẫn')
  .nullable()
  .optional();

const zSafeComment = z
  .string()
  .trim()
  .max(FEEDBACK_COMMENT_MAX)
  .refine(noNul, 'NUL character')
  .nullable()
  .optional();

export const zFeedbackLinkCreateInput = z.strictObject({
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  sourceId: zId,
  expiresInDays: z.number().int().min(FEEDBACK_LINK_MIN_DAYS).max(FEEDBACK_LINK_MAX_DAYS).nullable().optional(),
  rotate: z.boolean().optional(),
});
export type FeedbackLinkCreateInput = z.infer<typeof zFeedbackLinkCreateInput>;

export const zFeedbackLinkCreated = z.strictObject({
  feedbackId: zId,
  partyId: zId,
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  sourceId: zId,
  token: z.string().regex(FEEDBACK_TOKEN_PATTERN),
  path: z.string(),
  expiresAt: z.string().nullable(),
  rotatedCount: z.number().int(),
});
export type FeedbackLinkCreated = z.infer<typeof zFeedbackLinkCreated>;

export const zFeedbackLinkRevokeInput = z.strictObject({
  feedbackId: zId,
});
export type FeedbackLinkRevokeInput = z.infer<typeof zFeedbackLinkRevokeInput>;

export const zFeedbackLinkRevoked = z.strictObject({
  feedbackId: zId,
  revokedAt: z.string(),
  revoked: z.boolean(),
});
export type FeedbackLinkRevoked = z.infer<typeof zFeedbackLinkRevoked>;

// Public zero-leak CSAT collector payload (POST /api/feedback/view).
export const zFeedbackPublicView = z.strictObject({
  localizationPack: zLocalizationPack,
  sellerName: z.string(),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  sourceLabel: z.string(),
  sourceDate: z.string(),
  alreadySubmitted: z.boolean(),
  submittedRating: z.number().int().min(1).max(5).nullable(),
  submittedAt: z.string().nullable(),
});
export type FeedbackPublicView = z.infer<typeof zFeedbackPublicView>;

export const zFeedbackPublicSubmitInput = z.strictObject({
  token: z.string().regex(FEEDBACK_TOKEN_PATTERN),
  rating: z.number().int().min(1).max(5),
  comment: zSafeComment,
  publicConsent: z.boolean().default(false),
  displayName: zSafeDisplayName,
});
export type FeedbackPublicSubmitInput = z.infer<typeof zFeedbackPublicSubmitInput>;

export const zFeedbackPublicSubmitResult = z.strictObject({
  status: z.enum(['submitted', 'already_submitted']),
  rating: z.number().int().min(1).max(5),
  submittedAt: z.string(),
  publicConsent: z.boolean(),
});
export type FeedbackPublicSubmitResult = z.infer<typeof zFeedbackPublicSubmitResult>;

// Inline CSAT submission from Unified Customer Hub (/-/customer#<token> -> POST /api/customer-portal/feedback).
// Uses opaque 32-char hex targetRef (XOR-masked order/booking id) so the portal response never leaks raw UUIDs.
export const zCustomerPortalFeedbackSubmitInput = z.strictObject({
  token: z.string().regex(FEEDBACK_TOKEN_PATTERN),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  targetRef: z.string().regex(FEEDBACK_TARGET_REF_PATTERN),
  rating: z.number().int().min(1).max(5),
  comment: zSafeComment,
  publicConsent: z.boolean().default(false),
  displayName: zSafeDisplayName,
});
export type CustomerPortalFeedbackSubmitInput = z.infer<typeof zCustomerPortalFeedbackSubmitInput>;

// Per-order / per-booking inline CSAT badge shown inside Customer Self-Service Hub (/-/customer#<token>).
export const zCustomerPortalPublicFeedbackStatus = z.strictObject({
  eligible: z.boolean(),
  submitted: z.boolean(),
  rating: z.number().int().min(1).max(5).nullable(),
  submittedAt: z.string().nullable(),
  targetRef: z.string().regex(FEEDBACK_TARGET_REF_PATTERN).nullable(),
});
export type CustomerPortalPublicFeedbackStatus = z.infer<typeof zCustomerPortalPublicFeedbackStatus>;

// Public Verified Testimonial rendered on /p/<slug>, /b/<slug>, and /book/<slug> (zero PII, zero UUIDs).
export const zPublicVerifiedTestimonial = z.strictObject({
  rating: z.number().int().min(4).max(5),
  comment: z.string().nullable(),
  displayName: z.string(),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  submittedAt: z.string(),
});
export type PublicVerifiedTestimonial = z.infer<typeof zPublicVerifiedTestimonial>;

// Authenticated CRM CSAT inbox item (recovery queue + testimonials moderation queue).
export const zFeedbackItem = z.strictObject({
  id: zId,
  partyId: zId,
  partyName: z.string().nullable(),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  salesOrderId: zId.nullable(),
  bookingId: zId.nullable(),
  sourceLabel: z.string().nullable(),
  submittedAt: z.string().nullable(),
  rating: z.number().int().min(1).max(5).nullable(),
  comment: z.string().nullable(),
  displayName: z.string().nullable(),
  publicConsent: z.boolean(),
  moderationStatus: z.enum(FEEDBACK_MODERATION_STATUSES),
  moderatedAt: z.string().nullable(),
  recoveryStatus: z.enum(FEEDBACK_RECOVERY_STATUSES),
  recoveryNote: z.string().nullable(),
  recoveryResolvedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  erasedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FeedbackItem = z.infer<typeof zFeedbackItem>;

export const zFeedbackListInput = z.strictObject({
  view: z.enum(['all', 'recovery', 'moderation', 'approved', 'pending_links']).default('all'),
  partyId: zId.optional(),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS).optional(),
  sourceId: zId.optional(),
  limit: z.number().int().min(1).max(FEEDBACK_LIST_LIMIT_MAX).default(50),
  offset: z.number().int().min(0).max(10_000).default(0),
});
export type FeedbackListInput = z.infer<typeof zFeedbackListInput>;

export const zFeedbackSummary = z.strictObject({
  submittedCount: z.number().int().min(0),
  averageRating: z.number().min(0).max(5).nullable(),
  lowCount: z.number().int().min(0),
  openRecoveryCount: z.number().int().min(0),
  pendingModerationCount: z.number().int().min(0),
  approvedTestimonialCount: z.number().int().min(0),
});
export type FeedbackSummary = z.infer<typeof zFeedbackSummary>;

export const zFeedbackListResult = z.strictObject({
  items: z.array(zFeedbackItem),
  hasMore: z.boolean(),
  summary: zFeedbackSummary,
});
export type FeedbackListResult = z.infer<typeof zFeedbackListResult>;

export const zFeedbackModerateInput = z.strictObject({
  feedbackId: zId,
  status: z.enum(['approved', 'hidden']),
});
export type FeedbackModerateInput = z.infer<typeof zFeedbackModerateInput>;

export const zFeedbackRecoveryResolveInput = z.strictObject({
  feedbackId: zId,
  recoveryNote: z.string().trim().max(FEEDBACK_RECOVERY_NOTE_MAX).refine(noNul, 'NUL character').nullable().optional(),
  reopen: z.boolean().optional(),
});
export type FeedbackRecoveryResolveInput = z.infer<typeof zFeedbackRecoveryResolveInput>;

// Approved testimonials selectable in Landing Page editor or Uy quote post drafter (safe display name only).
export const zApprovedTestimonialOption = z.strictObject({
  id: zId,
  rating: z.number().int().min(4).max(5),
  comment: z.string().nullable(),
  displayName: z.string(),
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  submittedAt: z.string(),
});
export type ApprovedTestimonialOption = z.infer<typeof zApprovedTestimonialOption>;

export const zApprovedTestimonialsListInput = z.strictObject({
  limit: z.number().int().min(1).max(50).default(30),
  includeIds: z.array(zId).max(20).optional(),
});
export type ApprovedTestimonialsListInput = z.infer<typeof zApprovedTestimonialsListInput>;

export const zApprovedTestimonialsListResult = z.strictObject({
  items: z.array(zApprovedTestimonialOption),
});
export type ApprovedTestimonialsListResult = z.infer<typeof zApprovedTestimonialsListResult>;

// Dy grounded R2 recovery reply draft for a 1-3 star CSAT alert (human approves and sends; never auto-sends).
export const zFeedbackRecoveryDraftInput = z.strictObject({
  feedbackId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type FeedbackRecoveryDraftInput = z.infer<typeof zFeedbackRecoveryDraftInput>;

export const zFeedbackRecoveryDraftOutput = z.strictObject({
  ai: z.enum(FEEDBACK_AI_STATES),
  tainted: z.boolean(),
  replyDraft: z.string().nullable(),
  checklist: z.array(z.string()).max(5),
  conversationId: zId.nullable(),
});
export type FeedbackRecoveryDraftOutput = z.infer<typeof zFeedbackRecoveryDraftOutput>;

// Uy Social quote post draft from an owner-approved 4-5 star verified testimonial (human publishes).
export const zTestimonialSocialDraftInput = z.strictObject({
  feedbackId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type TestimonialSocialDraftInput = z.infer<typeof zTestimonialSocialDraftInput>;

export const zTestimonialSocialDraftOutput = z.strictObject({
  ai: z.enum(FEEDBACK_AI_STATES),
  tainted: z.boolean(),
  headline: z.string().nullable(),
  caption: z.string().nullable(),
  hashtags: z.array(z.string()).max(8),
});
export type TestimonialSocialDraftOutput = z.infer<typeof zTestimonialSocialDraftOutput>;

// Uy top verified testimonials suggestion for the Landing Page editor (works with AI off via deterministic ranking).
export const zLandingPageTestimonialSuggestInput = z.strictObject({
  pageId: zId.optional(),
  headline: z.string().trim().max(200).optional(),
  offerTitle: z.string().trim().max(160).optional(),
  maxCount: z.number().int().min(1).max(FEEDBACK_PUBLIC_TESTIMONIALS_MAX).default(3),
  locale: z.enum(['vi', 'en']).optional(),
});
export type LandingPageTestimonialSuggestInput = z.infer<typeof zLandingPageTestimonialSuggestInput>;

export const zLandingPageTestimonialSuggestOutput = z.strictObject({
  ai: z.enum(FEEDBACK_AI_STATES),
  tainted: z.boolean(),
  recommendedIds: z.array(zId).max(FEEDBACK_PUBLIC_TESTIMONIALS_MAX),
  reason: z.string().nullable(),
});
export type LandingPageTestimonialSuggestOutput = z.infer<typeof zLandingPageTestimonialSuggestOutput>;

// Zero-PII MCP read (`crm.mcp.feedback_list`, tool `ludy_crm_feedback_list`): ids, rating, statuses, dates only.
export const zMcpFeedbackListInput = z.strictObject({
  bucket: z.enum(['recovery_open', 'moderation_pending', 'approved', 'all']).default('recovery_open'),
  limit: z.number().int().min(1).max(50).default(20),
});
export type McpFeedbackListInput = z.infer<typeof zMcpFeedbackListInput>;

export const zMcpFeedbackItem = z.strictObject({
  id: zId,
  partyId: zId,
  sourceKind: z.enum(FEEDBACK_SOURCE_KINDS),
  sourceId: zId,
  rating: z.number().int().min(1).max(5),
  publicConsent: z.boolean(),
  moderationStatus: z.enum(FEEDBACK_MODERATION_STATUSES),
  recoveryStatus: z.enum(FEEDBACK_RECOVERY_STATUSES),
  submittedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type McpFeedbackItem = z.infer<typeof zMcpFeedbackItem>;

export const zMcpFeedbackListResult = z.strictObject({
  items: z.array(zMcpFeedbackItem).max(50),
  tainted: z.literal(true),
});
export type McpFeedbackListResult = z.infer<typeof zMcpFeedbackListResult>;
