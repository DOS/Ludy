// SPDX-License-Identifier: AGPL-3.0-only
// Unified Customer Self-Service Hub (/-/customer#<token>) and Dy Link Suggestion contract (#12389, Wave F3).
// - Opaque 43-char 256-bit base64url token lives strictly in URL fragment `/-/customer#<token>`.
// - Public view response exposes ONLY bounded customer-facing summaries of Quotes, Sales Orders
//   (with VietQR & zero-PII multi-carrier shipping tracking), Recurring Retainers, and verified Bookings.
import { z } from 'zod';
import { CRM_PROMO_DISCOUNT_KINDS } from './crm-promo-codes.ts';
import { REFERRAL_VOUCHER_STATUSES } from './crm-referrals.ts';
import { zPublicOrderVietQr, ORDER_FULFILLMENT_STATUSES } from './crm-sales-orders.ts';
import { zMilestoneSummary, zPublicSalesOrderMilestone } from './crm-payment-milestones.ts';
import { zCustomerPortalPublicFeedbackStatus } from './crm-feedback.ts';
import {
  ORDER_RETURN_TARGET_REF_PATTERN,
  zCustomerPortalPublicWarrantyLine,
  zPublicOrderReturnClaim,
} from './crm-order-returns.ts';
import { QUOTE_PAYMENT_STATUSES } from './crm-quotes.ts';
import { RETAINER_CADENCES } from './crm-retainers.ts';
import { SESSION_CREDIT_ENTRY_KINDS } from './crm-service-packs.ts';
import { GIFT_CARD_KINDS, GIFT_CARD_LEDGER_ENTRY_KINDS } from './crm-gift-cards.ts';
import { zCustomerPortalPublicAffiliate } from './crm-affiliates.ts';
import { zId, zLocalizationPack } from './schemas.ts';

export const CUSTOMER_PORTAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const CUSTOMER_PORTAL_PAGE_PATH = '/-/customer' as const;
export const CUSTOMER_PORTAL_LINK_DEFAULT_DAYS = 180;
export const CUSTOMER_PORTAL_LINK_MIN_DAYS = 1;
export const CUSTOMER_PORTAL_LINK_MAX_DAYS = 365;
export const CUSTOMER_PORTAL_LINKS_MAX = 20;
export const CUSTOMER_PORTAL_SECTION_LIMIT = 20;
export const CUSTOMER_PORTAL_SUGGEST_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type CustomerPortalSuggestAiState = (typeof CUSTOMER_PORTAL_SUGGEST_AI_STATES)[number];

export const CUSTOMER_PORTAL_INQUIRY_TOPICS = ['order', 'quote', 'retainer', 'booking', 'general'] as const;
export type CustomerPortalInquiryTopic = (typeof CUSTOMER_PORTAL_INQUIRY_TOPICS)[number];

export const zCustomerPortalLinkListInput = z.strictObject({
  partyId: zId,
});
export type CustomerPortalLinkListInput = z.infer<typeof zCustomerPortalLinkListInput>;

export const zCustomerPortalLinkSummary = z.strictObject({
  id: z.string(),
  partyId: z.string(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  firstViewedAt: z.string().nullable(),
  lastViewedAt: z.string().nullable(),
  views: z.number().int(),
  active: z.boolean(),
});
export type CustomerPortalLinkSummary = z.infer<typeof zCustomerPortalLinkSummary>;

export const zCustomerPortalLinkListResult = z.strictObject({
  partyId: z.string(),
  canonicalPartyId: z.string(),
  hasActiveLink: z.boolean(),
  activeLinkId: z.string().nullable(),
  activeCount: z.number().int(),
  links: z.array(zCustomerPortalLinkSummary),
});
export type CustomerPortalLinkListResult = z.infer<typeof zCustomerPortalLinkListResult>;

export const zCustomerPortalLinkCreate = z.strictObject({
  partyId: zId,
  expiresInDays: z.number().int().min(CUSTOMER_PORTAL_LINK_MIN_DAYS).max(CUSTOMER_PORTAL_LINK_MAX_DAYS).nullable().optional(),
  rotate: z.boolean().optional(),
});
export type CustomerPortalLinkCreate = z.infer<typeof zCustomerPortalLinkCreate>;

export const zCustomerPortalLinkCreated = z.strictObject({
  linkId: z.string(),
  partyId: z.string(),
  canonicalPartyId: z.string(),
  token: z.string().regex(CUSTOMER_PORTAL_TOKEN_PATTERN),
  path: z.string(),
  expiresAt: z.string().nullable(),
  rotatedCount: z.number().int(),
  evictedCount: z.number().int(),
});
export type CustomerPortalLinkCreated = z.infer<typeof zCustomerPortalLinkCreated>;

export const zCustomerPortalLinkRevoke = z.strictObject({
  linkId: zId,
  revokeAll: z.boolean().optional(),
});
export type CustomerPortalLinkRevoke = z.infer<typeof zCustomerPortalLinkRevoke>;

export const zCustomerPortalLinkRevoked = z.strictObject({
  linkId: z.string(),
  partyId: z.string(),
  revokedAt: z.string(),
  revokedCount: z.number().int(),
});
export type CustomerPortalLinkRevoked = z.infer<typeof zCustomerPortalLinkRevoked>;

// Public zero-leak Customer Self-Service Hub payload (/-/customer#<token>).
export const zCustomerPortalPublicSeller = z.strictObject({
  name: z.string(),
  taxCode: z.string().nullable(),
  address: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  bankNote: z.string().nullable(),
});
export type CustomerPortalPublicSeller = z.infer<typeof zCustomerPortalPublicSeller>;

export const zCustomerPortalPublicQuote = z.strictObject({
  number: z.string(),
  revision: z.number().int(),
  status: z.enum(['sent', 'accepted', 'declined']),
  validUntil: z.string(),
  currency: z.string(),
  subtotal: z.string(),
  vatAmount: z.string(),
  giftCardAppliedAmount: z.string().optional(),
  total: z.string(),
  sentAt: z.string().nullable(),
  decidedAt: z.string().nullable(),
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES),
  lineCount: z.number().int(),
});
export type CustomerPortalPublicQuote = z.infer<typeof zCustomerPortalPublicQuote>;

export const zCustomerPortalPublicShipment = z.strictObject({
  carrier: z.string(),
  status: z.string(),
  trackingCode: z.string().nullable(),
  expectedDeliveryAt: z.string().nullable(),
  statusAt: z.string().nullable(),
});

export const zCustomerPortalPublicOrder = z.strictObject({
  number: z.string(),
  orderDate: z.string(),
  status: z.enum(['confirmed', 'cancelled']),
  confirmedAt: z.string(),
  cancelledAt: z.string().nullable(),
  currency: z.string(),
  subtotal: z.string(),
  vatAmount: z.string(),
  giftCardAppliedAmount: z.string().optional(),
  total: z.string(),
  paymentCode: z.string().nullable(),
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES),
  paymentPaidAt: z.string().nullable(),
  hasPartialCollection: z.boolean(),
  vietQr: zPublicOrderVietQr.nullable(),
  milestones: z.array(zPublicSalesOrderMilestone).optional(),
  milestoneSummary: zMilestoneSummary.nullable().optional(),
  fulfillment: z.strictObject({
    status: z.enum(ORDER_FULFILLMENT_STATUSES),
    deliveredLines: z.number().int(),
    totalLines: z.number().int(),
    shipments: z.array(zCustomerPortalPublicShipment),
  }),
  feedback: zCustomerPortalPublicFeedbackStatus.optional(),
  returnClaimTargetRef: z.string().regex(ORDER_RETURN_TARGET_REF_PATTERN).nullable().optional(),
  warrantyLines: z.array(zCustomerPortalPublicWarrantyLine).optional(),
  returnClaims: z.array(zPublicOrderReturnClaim).optional(),
});
export type CustomerPortalPublicOrder = z.infer<typeof zCustomerPortalPublicOrder>;

export const zCustomerPortalPublicRetainer = z.strictObject({
  cadence: z.enum(RETAINER_CADENCES),
  status: z.enum(['active', 'paused']),
  amount: z.string(),
  currency: z.string(),
  nextRenewalDate: z.string(),
  cycleCount: z.number().int(),
});
export type CustomerPortalPublicRetainer = z.infer<typeof zCustomerPortalPublicRetainer>;

export const zCustomerPortalPublicBooking = z.strictObject({
  eventTitle: z.string(),
  durationMin: z.number().int(),
  startsAt: z.string(),
  endsAt: z.string(),
  timeZone: z.string(),
  status: z.enum(['confirmed', 'pending', 'cancelled']),
  locationKind: z.string(),
  feedback: zCustomerPortalPublicFeedbackStatus.optional(),
});
export type CustomerPortalPublicBooking = z.infer<typeof zCustomerPortalPublicBooking>;

export const zCustomerPortalPublicReferralVoucher = z.strictObject({
  code: z.string(),
  discountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  discountValue: z.string(),
  maxDiscountAmount: z.string().nullable(),
  currency: z.string().nullable(),
  expiresAt: z.string().nullable(),
  issuedAt: z.string(),
  status: z.enum(REFERRAL_VOUCHER_STATUSES),
});
export type CustomerPortalPublicReferralVoucher = z.infer<typeof zCustomerPortalPublicReferralVoucher>;

export const zCustomerPortalPublicReferral = z.strictObject({
  code: z.string(),
  sharePath: z.string().nullable(),
  currency: z.string(),
  refereeDiscountKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  refereeDiscountValue: z.string(),
  refereeMaxDiscountAmount: z.string().nullable(),
  referrerRewardKind: z.enum(CRM_PROMO_DISCOUNT_KINDS),
  referrerRewardValue: z.string(),
  referrerMaxDiscountAmount: z.string().nullable(),
  minOrderAmount: z.string(),
  monthlyRewardCap: z.number().int(),
  rewardsEarnedThisMonth: z.number().int(),
  totalSuccessfulReferrals: z.number().int(),
  pendingReferrals: z.number().int(),
  earnedVouchers: z.array(zCustomerPortalPublicReferralVoucher),
});
export type CustomerPortalPublicReferral = z.infer<typeof zCustomerPortalPublicReferral>;

export const zCustomerPortalPublicServicePackHistoryEntry = z.strictObject({
  entryKind: z.enum(SESSION_CREDIT_ENTRY_KINDS),
  delta: z.number().int(),
  balanceAfter: z.number().int().min(0),
  occurredAt: z.string(),
});
export type CustomerPortalPublicServicePackHistoryEntry = z.infer<typeof zCustomerPortalPublicServicePackHistoryEntry>;

export const zCustomerPortalPublicServicePack = z.strictObject({
  name: z.string(),
  totalSessions: z.number().int().min(1),
  remainingSessions: z.number().int().min(0),
  status: z.enum(['active', 'exhausted', 'expired']),
  grantedAt: z.string(),
  expiresAt: z.string().nullable(),
  recentHistory: z.array(zCustomerPortalPublicServicePackHistoryEntry),
});
export type CustomerPortalPublicServicePack = z.infer<typeof zCustomerPortalPublicServicePack>;

export const zCustomerPortalPublicGiftCardHistoryEntry = z.strictObject({
  entryKind: z.enum(GIFT_CARD_LEDGER_ENTRY_KINDS),
  deltaAmount: z.string(),
  balanceAfter: z.string(),
  occurredAt: z.string(),
});
export type CustomerPortalPublicGiftCardHistoryEntry = z.infer<typeof zCustomerPortalPublicGiftCardHistoryEntry>;

export const zCustomerPortalPublicGiftCard = z.strictObject({
  kind: z.enum(GIFT_CARD_KINDS),
  code: z.string(),
  currency: z.string(),
  initialAmount: z.string(),
  balanceAmount: z.string(),
  status: z.enum(['active', 'depleted', 'expired']),
  issuedAt: z.string(),
  expiresAt: z.string().nullable(),
  recentHistory: z.array(zCustomerPortalPublicGiftCardHistoryEntry),
});
export type CustomerPortalPublicGiftCard = z.infer<typeof zCustomerPortalPublicGiftCard>;

export const zCustomerPortalPublicHub = z.strictObject({
  localizationPack: zLocalizationPack,
  seller: zCustomerPortalPublicSeller,
  hasLogo: z.boolean(),
  quotes: z.array(zCustomerPortalPublicQuote),
  orders: z.array(zCustomerPortalPublicOrder),
  retainers: z.array(zCustomerPortalPublicRetainer),
  bookings: z.array(zCustomerPortalPublicBooking),
  referral: zCustomerPortalPublicReferral.nullable().optional(),
  affiliate: zCustomerPortalPublicAffiliate.nullable().optional(),
  servicePacks: z.array(zCustomerPortalPublicServicePack).default([]),
  giftCards: z.array(zCustomerPortalPublicGiftCard).default([]),
});
export type CustomerPortalPublicHub = z.infer<typeof zCustomerPortalPublicHub>;

// Dy Inbox suggestion for attaching a customer portal link when a customer asks about order/quote/retainer/booking status.
export const zCustomerPortalInboxSuggestInput = z.strictObject({
  conversationId: zId,
  locale: z.enum(['vi', 'en']).optional(),
  portalUrl: z.string().max(400).optional(),
});
export type CustomerPortalInboxSuggestInput = z.infer<typeof zCustomerPortalInboxSuggestInput>;

export const zCustomerPortalInboxSuggestion = z.strictObject({
  eligible: z.boolean(),
  ai: z.enum(CUSTOMER_PORTAL_SUGGEST_AI_STATES),
  tainted: z.boolean(),
  topics: z.array(z.enum(CUSTOMER_PORTAL_INQUIRY_TOPICS)),
  partyId: z.string().nullable(),
  hasActivePortalLink: z.boolean(),
  activeLinkId: z.string().nullable(),
  message: z.string().nullable(),
});
export type CustomerPortalInboxSuggestion = z.infer<typeof zCustomerPortalInboxSuggestion>;
