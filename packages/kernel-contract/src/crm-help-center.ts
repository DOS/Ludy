// SPDX-License-Identifier: AGPL-3.0-only
// Customer Support Help Center Slice 1 (#13306, docs/plan/help-center.md):
// - Admin settings, collections, Markdown articles, and 1-click 4 Vietnamese starter FAQs.
// - Public FAQ portal payloads (/-/help/:orgSlug, /-/help/:orgSlug/:articleSlug) and helpfulness votes.
// - Public schemas never carry org_id, drafts, archived collections/articles, or internal updated_by UUIDs.
import { z } from 'zod';
import { WEB_INQUIRY_CONSENT_VERSION } from './conversations.ts';
import { zId } from './schemas.ts';

export const HELP_CENTER_PUBLIC_PREFIX = '/-/help' as const;
export const HELP_CENTER_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const HELP_CENTER_EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export const HELP_CENTER_ORG_SLUG_MAX = 60;
export const HELP_CENTER_COLLECTION_SLUG_MAX = 80;
export const HELP_CENTER_ARTICLE_SLUG_MAX = 100;
export const HELP_CENTER_TITLE_MAX = 120;
export const HELP_CENTER_SUBTITLE_MAX = 300;
export const HELP_CENTER_SUPPORT_EMAIL_MAX = 254;
export const HELP_CENTER_COLLECTION_DESC_MAX = 400;
export const HELP_CENTER_ARTICLE_TITLE_MAX = 160;
export const HELP_CENTER_ARTICLE_SUMMARY_MAX = 400;
export const HELP_CENTER_ARTICLE_BODY_MAX = 20000;
export const HELP_CENTER_SEARCH_QUERY_MAX = 120;
export const HELP_CENTER_LIST_LIMIT_MAX = 100;
export const HELP_CENTER_EMBED_ORIGINS_MAX = 20;
export const HELP_CENTER_INQUIRY_NAME_MAX = 100;
export const HELP_CENTER_INQUIRY_EMAIL_MAX = 254;
export const HELP_CENTER_INQUIRY_PHONE_MAX = 30;
export const HELP_CENTER_INQUIRY_MESSAGE_MAX = 2000;

export const HELP_CENTER_EMBED_ORIGIN_RE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/;

export function normalizeHelpCenterEmbedOrigin(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 253) return null;
  if (!HELP_CENTER_EMBED_ORIGIN_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export const zHelpCenterEmbedOrigin = z
  .string()
  .trim()
  .max(253)
  .transform((v) => normalizeHelpCenterEmbedOrigin(v) ?? '')
  .refine((v) => v.length > 0, 'Nguồn nhúng phải là HTTPS chính xác dạng https://tenmien.vn (không chứa wildcard hoặc đường dẫn)');

export const HELP_CENTER_DEFAULT_TITLE = 'Trung tâm trợ giúp';

export const HELP_ARTICLE_STATUSES = ['draft', 'published', 'archived'] as const;
export type HelpArticleStatus = (typeof HELP_ARTICLE_STATUSES)[number];

const noNul = (value: string) => !value.includes('\u0000');

const zHelpSlug = (max: number) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .min(1)
    .max(max)
    .regex(HELP_CENTER_SLUG_PATTERN, 'Slug chỉ gồm chữ thường không dấu, chữ số và dấu gạch ngang');

const zSafeText = (max: number) => z.string().trim().max(max).refine(noNul, 'Invalid control character');

// ---- Admin Settings ----

export const zHelpCenterBookingOption = z.strictObject({
  id: zId,
  slug: z.string(),
  title: z.string(),
});
export type HelpCenterBookingOption = z.infer<typeof zHelpCenterBookingOption>;

export const zHelpCenterSettings = z.strictObject({
  id: zId.nullable(),
  orgSlug: z.string(),
  orgName: z.string(),
  enabled: z.boolean(),
  title: z.string(),
  subtitle: z.string(),
  supportEmail: z.string().nullable(),
  bookingEventTypeId: zId.nullable(),
  embedEnabled: z.boolean(),
  embedAllowedOrigins: z.array(z.string()),
  bookingOptions: z.array(zHelpCenterBookingOption),
  updatedAt: z.string().nullable(),
});
export type HelpCenterSettings = z.infer<typeof zHelpCenterSettings>;

export const zHelpCenterSettingsUpdateInput = z.strictObject({
  enabled: z.boolean().optional(),
  title: zSafeText(HELP_CENTER_TITLE_MAX).min(1).optional(),
  subtitle: zSafeText(HELP_CENTER_SUBTITLE_MAX).optional(),
  supportEmail: z
    .string()
    .trim()
    .max(HELP_CENTER_SUPPORT_EMAIL_MAX)
    .refine((v) => v === '' || (noNul(v) && HELP_CENTER_EMAIL_PATTERN.test(v)), 'Email hỗ trợ không hợp lệ')
    .nullable()
    .optional(),
  bookingEventTypeId: zId.nullable().optional(),
  embedEnabled: z.boolean().optional(),
  embedAllowedOrigins: z.array(zHelpCenterEmbedOrigin).max(HELP_CENTER_EMBED_ORIGINS_MAX).optional(),
});
export type HelpCenterSettingsUpdateInput = z.infer<typeof zHelpCenterSettingsUpdateInput>;

// ---- Admin Collections ----

export const zHelpCollectionItem = z.strictObject({
  id: zId,
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  position: z.number().int().min(0),
  archivedAt: z.string().nullable(),
  articleCount: z.number().int().min(0),
  publishedCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HelpCollectionItem = z.infer<typeof zHelpCollectionItem>;

export const zHelpCollectionListInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export type HelpCollectionListInput = z.infer<typeof zHelpCollectionListInput>;

export const zHelpCollectionListResult = z.strictObject({
  items: z.array(zHelpCollectionItem),
});
export type HelpCollectionListResult = z.infer<typeof zHelpCollectionListResult>;

export const zHelpCollectionCreateInput = z.strictObject({
  title: zSafeText(HELP_CENTER_TITLE_MAX).min(1),
  slug: zHelpSlug(HELP_CENTER_COLLECTION_SLUG_MAX).optional(),
  description: zSafeText(HELP_CENTER_COLLECTION_DESC_MAX).optional(),
  position: z.number().int().min(0).max(10000).optional(),
});
export type HelpCollectionCreateInput = z.infer<typeof zHelpCollectionCreateInput>;

export const zHelpCollectionUpdateInput = z.strictObject({
  id: zId,
  title: zSafeText(HELP_CENTER_TITLE_MAX).min(1).optional(),
  slug: zHelpSlug(HELP_CENTER_COLLECTION_SLUG_MAX).optional(),
  description: zSafeText(HELP_CENTER_COLLECTION_DESC_MAX).optional(),
  position: z.number().int().min(0).max(10000).optional(),
});
export type HelpCollectionUpdateInput = z.infer<typeof zHelpCollectionUpdateInput>;

export const zHelpCollectionArchiveInput = z.strictObject({
  id: zId,
  archived: z.boolean(),
});
export type HelpCollectionArchiveInput = z.infer<typeof zHelpCollectionArchiveInput>;

// ---- Admin Articles ----

export const zHelpArticleItem = z.strictObject({
  id: zId,
  collectionId: zId.nullable(),
  collectionSlug: z.string().nullable(),
  collectionTitle: z.string().nullable(),
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  bodyMd: z.string(),
  status: z.enum(HELP_ARTICLE_STATUSES),
  position: z.number().int().min(0),
  helpfulYes: z.number().int().min(0),
  helpfulNo: z.number().int().min(0),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
  createdAt: z.string(),
});
export type HelpArticleItem = z.infer<typeof zHelpArticleItem>;

export const zHelpArticleListInput = z.strictObject({
  status: z.enum(HELP_ARTICLE_STATUSES).optional(),
  collectionId: zId.nullable().optional(),
  publicOnly: z.boolean().optional(),
  q: zSafeText(HELP_CENTER_SEARCH_QUERY_MAX).optional(),
  limit: z.number().int().min(1).max(HELP_CENTER_LIST_LIMIT_MAX).optional(),
});
export type HelpArticleListInput = z.infer<typeof zHelpArticleListInput>;

export const zHelpArticleListResult = z.strictObject({
  items: z.array(zHelpArticleItem),
});
export type HelpArticleListResult = z.infer<typeof zHelpArticleListResult>;

export const zHelpArticleGetInput = z.strictObject({
  id: zId,
});
export type HelpArticleGetInput = z.infer<typeof zHelpArticleGetInput>;

export const zHelpArticleCreateInput = z.strictObject({
  collectionId: zId.nullable().optional(),
  title: zSafeText(HELP_CENTER_ARTICLE_TITLE_MAX).min(1),
  slug: zHelpSlug(HELP_CENTER_ARTICLE_SLUG_MAX).optional(),
  summary: zSafeText(HELP_CENTER_ARTICLE_SUMMARY_MAX).optional(),
  bodyMd: z.string().max(HELP_CENTER_ARTICLE_BODY_MAX).refine(noNul, 'Invalid control character').optional(),
  status: z.enum(HELP_ARTICLE_STATUSES).optional(),
  position: z.number().int().min(0).max(10000).optional(),
});
export type HelpArticleCreateInput = z.infer<typeof zHelpArticleCreateInput>;

export const zHelpArticleUpdateInput = z.strictObject({
  id: zId,
  collectionId: zId.nullable().optional(),
  title: zSafeText(HELP_CENTER_ARTICLE_TITLE_MAX).min(1).optional(),
  slug: zHelpSlug(HELP_CENTER_ARTICLE_SLUG_MAX).optional(),
  summary: zSafeText(HELP_CENTER_ARTICLE_SUMMARY_MAX).optional(),
  bodyMd: z.string().max(HELP_CENTER_ARTICLE_BODY_MAX).refine(noNul, 'Invalid control character').optional(),
  status: z.enum(HELP_ARTICLE_STATUSES).optional(),
  position: z.number().int().min(0).max(10000).optional(),
});
export type HelpArticleUpdateInput = z.infer<typeof zHelpArticleUpdateInput>;

export const zHelpArticleDeleteInput = z.strictObject({
  id: zId,
});
export type HelpArticleDeleteInput = z.infer<typeof zHelpArticleDeleteInput>;

export const zHelpArticleDeleted = z.strictObject({
  id: zId,
  deleted: z.literal(true),
});
export type HelpArticleDeleted = z.infer<typeof zHelpArticleDeleted>;

export const zHelpCenterStarterSeedInput = z.strictObject({
  publish: z.boolean().optional(),
});
export type HelpCenterStarterSeedInput = z.infer<typeof zHelpCenterStarterSeedInput>;

export const zHelpCenterStarterSeedResult = z.strictObject({
  collectionId: zId,
  createdCollections: z.number().int().min(0),
  createdArticles: z.number().int().min(0),
  skippedArticles: z.number().int().min(0),
});
export type HelpCenterStarterSeedResult = z.infer<typeof zHelpCenterStarterSeedResult>;

// ---- Metered AI FAQ Draft Extraction from Inbox (#13307, Slice 2) ----

export const HELP_ARTICLE_DRAFT_AI_STATES = [
  'used',
  'off',
  'words_off',
  'no_text',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type HelpArticleDraftAiState = (typeof HELP_ARTICLE_DRAFT_AI_STATES)[number];

export const zHelpArticleDraftFromConversationInput = z.strictObject({
  conversationId: zId,
  collectionId: zId.nullable().optional(),
});
export type HelpArticleDraftFromConversationInput = z.infer<typeof zHelpArticleDraftFromConversationInput>;

export const zHelpArticleDraftFromConversationResult = z.strictObject({
  ai: z.enum(HELP_ARTICLE_DRAFT_AI_STATES),
  tainted: z.literal(true),
  article: zHelpArticleItem.nullable(),
});
export type HelpArticleDraftFromConversationResult = z.infer<typeof zHelpArticleDraftFromConversationResult>;

// ---- Public Portal Contracts ----

export const zHelpCenterPublicPortal = z.strictObject({
  orgSlug: z.string(),
  orgName: z.string(),
  title: z.string(),
  subtitle: z.string(),
  supportEmail: z.string().nullable(),
  bookingEventTypeSlug: z.string().nullable(),
});
export type HelpCenterPublicPortal = z.infer<typeof zHelpCenterPublicPortal>;

export const zHelpCenterPublicCollection = z.strictObject({
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  position: z.number().int().min(0),
});
export type HelpCenterPublicCollection = z.infer<typeof zHelpCenterPublicCollection>;

export const zHelpCenterPublicArticleSummary = z.strictObject({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  collectionSlug: z.string().nullable(),
  collectionTitle: z.string().nullable(),
  position: z.number().int().min(0),
  helpfulYes: z.number().int().min(0),
  helpfulNo: z.number().int().min(0),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type HelpCenterPublicArticleSummary = z.infer<typeof zHelpCenterPublicArticleSummary>;

export const zHelpCenterPublicList = z.strictObject({
  portal: zHelpCenterPublicPortal,
  collections: z.array(zHelpCenterPublicCollection),
  articles: z.array(zHelpCenterPublicArticleSummary),
});
export type HelpCenterPublicList = z.infer<typeof zHelpCenterPublicList>;

export const zHelpCenterPublicRelatedArticle = z.strictObject({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
});
export type HelpCenterPublicRelatedArticle = z.infer<typeof zHelpCenterPublicRelatedArticle>;

export const zHelpCenterPublicArticleDetail = z.strictObject({
  slug: z.string(),
  title: z.string(),
  summary: z.string(),
  bodyMd: z.string(),
  collectionSlug: z.string().nullable(),
  collectionTitle: z.string().nullable(),
  helpfulYes: z.number().int().min(0),
  helpfulNo: z.number().int().min(0),
  publishedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type HelpCenterPublicArticleDetail = z.infer<typeof zHelpCenterPublicArticleDetail>;

export const zHelpCenterPublicArticleResponse = z.strictObject({
  portal: zHelpCenterPublicPortal,
  article: zHelpCenterPublicArticleDetail,
  related: z.array(zHelpCenterPublicRelatedArticle),
});
export type HelpCenterPublicArticleResponse = z.infer<typeof zHelpCenterPublicArticleResponse>;

export const zHelpCenterPublicVoteInput = z.strictObject({
  helpful: z.boolean(),
});
export type HelpCenterPublicVoteInput = z.infer<typeof zHelpCenterPublicVoteInput>;

export const zHelpCenterPublicVoteResult = z.strictObject({
  recorded: z.boolean(),
  helpfulYes: z.number().int().min(0).nullable(),
  helpfulNo: z.number().int().min(0).nullable(),
});
export type HelpCenterPublicVoteResult = z.infer<typeof zHelpCenterPublicVoteResult>;

export const zHelpCenterPublicInquiryInput = z
  .strictObject({
    name: zSafeText(HELP_CENTER_INQUIRY_NAME_MAX).min(1),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .max(HELP_CENTER_INQUIRY_EMAIL_MAX)
      .refine((v) => v === '' || (noNul(v) && HELP_CENTER_EMAIL_PATTERN.test(v)), 'Email không hợp lệ')
      .optional(),
    phone: z
      .string()
      .trim()
      .max(HELP_CENTER_INQUIRY_PHONE_MAX)
      .refine(
        (v) => v === '' || (noNul(v) && v.length >= 6 && v.replace(/[^0-9]/g, '').length >= 6),
        'Số điện thoại không hợp lệ',
      )
      .optional(),
    message: zSafeText(HELP_CENTER_INQUIRY_MESSAGE_MAX).min(1),
    consent: z.literal(true),
    consentVersion: z.literal(WEB_INQUIRY_CONSENT_VERSION),
    website: z.string().max(200).optional(),
  })
  .refine(
    (v) => Boolean((v.email && v.email.length > 0) || (v.phone && v.phone.length > 0)),
    { message: 'Vui lòng nhập email hoặc số điện thoại để chúng tôi liên hệ lại', path: ['email'] },
  );
export type HelpCenterPublicInquiryInput = z.infer<typeof zHelpCenterPublicInquiryInput>;

export const zHelpCenterPublicInquiryResult = z.strictObject({
  accepted: z.literal(true),
});
export type HelpCenterPublicInquiryResult = z.infer<typeof zHelpCenterPublicInquiryResult>;

export const zHelpCenterInquiryLinkInput = z.strictObject({
  inquiryId: zId,
  conversationId: zId,
});
export type HelpCenterInquiryLinkInput = z.infer<typeof zHelpCenterInquiryLinkInput>;
