// SPDX-License-Identifier: AGPL-3.0-only
// Digital Gift Cards and Prepaid Store Credit Wallets VND contracts (#12629, Wave H3):
//   - Gift cards (`gift_card`) and prepaid store credit wallets (`store_credit`) with NUMERIC(20,4) decimal string amounts.
//   - Append-only ledger (`issue`, `redeem`, `refund_restore`, `expire`, `void`) with atomic row-locked balance checks.
//   - Public fragment-only balance view (`/-/gift#<token>`), zero PII, zero UUIDs.
//   - Deterministic expiry rules (<= 14 days remaining) shared across AI-off CRM screens, zero-PII Dy wake signals
//     (`engage.gift_card_expiring`), R2 expiry reminder outreach, and Uy seasonal Vietnamese gift-card promo copy drafts.
import { z } from 'zod';
import { zId, zLocalizationPack } from './schemas.ts';

export const GIFT_CARD_KINDS = ['gift_card', 'store_credit'] as const;
export type GiftCardKind = (typeof GIFT_CARD_KINDS)[number];
export const zGiftCardKind = z.enum(GIFT_CARD_KINDS);

export const GIFT_CARD_STATUSES = ['active', 'depleted', 'expired', 'voided'] as const;
export type GiftCardStatus = (typeof GIFT_CARD_STATUSES)[number];
export const zGiftCardStatus = z.enum(GIFT_CARD_STATUSES);

export const GIFT_CARD_LEDGER_ENTRY_KINDS = ['issue', 'redeem', 'refund_restore', 'expire', 'void'] as const;
export type GiftCardLedgerEntryKind = (typeof GIFT_CARD_LEDGER_ENTRY_KINDS)[number];
export const zGiftCardLedgerEntryKind = z.enum(GIFT_CARD_LEDGER_ENTRY_KINDS);

export const GIFT_CARD_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type GiftCardAiState = (typeof GIFT_CARD_AI_STATES)[number];

export const GIFT_CARD_PROMO_OCCASIONS = ['tet', 'womens_day_8_3', 'vn_womens_day_20_10', 'birthday', 'general'] as const;
export type GiftCardPromoOccasion = (typeof GIFT_CARD_PROMO_OCCASIONS)[number];
export const zGiftCardPromoOccasion = z.enum(GIFT_CARD_PROMO_OCCASIONS);

export const GIFT_CARD_PRESET_AMOUNTS_VND = ['500000', '1000000', '2000000'] as const;
export const GIFT_CARD_PAGE_PATH = '/-/gift' as const;
export const GIFT_CARD_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const GIFT_CARD_CODE_PATTERN = /^[A-Z0-9_-]{14,32}$/;
export const GIFT_CARD_CODE_PREFIX_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,15}$/;
export const GIFT_CARD_EXPIRING_SOON_DAYS = 14;
export const GIFT_CARD_REMINDER_COOLDOWN_DAYS = 7;
export const GIFT_CARD_MAX_VALIDITY_DAYS = 3650;
export const GIFT_CARD_LIST_MAX = 100;
export const GIFT_CARD_LEDGER_LIMIT = 100;
export const GIFT_CARD_RECIPIENT_LABEL_MAX = 120;
export const GIFT_CARD_NOTE_MAX = 500;
export const GIFT_CARD_VOID_REASON_MAX = 200;

const noNul = (value: string): boolean => !value.includes('\0');
const zPositiveMoney = z
  .string()
  .trim()
  .regex(/^(?:[1-9]\d{0,15}(?:\.\d{1,4})?|0\.(?=\d{1,4}$)\d*[1-9]\d*)$/, 'positive decimal string')
  .refine((v) => v.length <= 21, 'amount too long');
const zPositiveDecimalLike = /^(?:0*[1-9]\d*(?:\.\d+)?|0*\.\d*[1-9]\d*)$/;
const zCurrency = z.string().trim().regex(/^[A-Z]{3}$/, 'ISO 4217 currency code');

export function normalizeGiftCardCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export function daysUntilGiftCardExpiry(expiresAt: Date | string | null, nowMs = Date.now()): number | null {
  if (!expiresAt) return null;
  const ms = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.ceil((ms - nowMs) / 86_400_000);
}

export function effectiveGiftCardStatus(
  status: GiftCardStatus,
  balanceAmount: string,
  expiresAt: Date | string | null,
  nowMs = Date.now(),
): GiftCardStatus {
  if (status === 'voided' || status === 'expired') return status;
  if (expiresAt) {
    const expMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) return 'expired';
  }
  if (!zPositiveDecimalLike.test(balanceAmount.trim())) return 'depleted';
  return 'active';
}

export function isGiftCardExpiringSoon(
  status: GiftCardStatus,
  balanceAmount: string,
  expiresAt: Date | string | null,
  nowMs = Date.now(),
): boolean {
  if (effectiveGiftCardStatus(status, balanceAmount, expiresAt, nowMs) !== 'active') return false;
  const daysLeft = daysUntilGiftCardExpiry(expiresAt, nowMs);
  return daysLeft !== null && daysLeft > 0 && daysLeft <= GIFT_CARD_EXPIRING_SOON_DAYS;
}

// ---------------------------------------------------------------------------
// Authenticated Gift Card & Store Credit Wallet Views
// ---------------------------------------------------------------------------
export const zGiftCardLedgerEntryView = z.strictObject({
  id: zId,
  giftCardId: zId,
  entryKind: zGiftCardLedgerEntryKind,
  deltaAmount: z.string(),
  balanceAfter: z.string(),
  currency: zCurrency,
  quoteId: zId.nullable(),
  salesOrderId: zId.nullable(),
  partyId: zId.nullable(),
  note: z.string().nullable(),
  actorUserId: zId.nullable(),
  occurredAt: z.string(),
});
export type GiftCardLedgerEntryView = z.infer<typeof zGiftCardLedgerEntryView>;

export const zGiftCardView = z.strictObject({
  id: zId,
  kind: zGiftCardKind,
  code: z.string(),
  currency: zCurrency,
  initialAmount: z.string(),
  balanceAmount: z.string(),
  partyId: zId.nullable(),
  partyKind: z.enum(['person', 'organization']).nullable(),
  partyName: z.string().nullable(),
  partyEmail: z.string().nullable(),
  sourceOrderId: zId.nullable(),
  recipientLabel: z.string().nullable(),
  note: z.string().nullable(),
  hasActiveLink: z.boolean(),
  issuedAt: z.string(),
  expiresAt: z.string().nullable(),
  status: zGiftCardStatus,
  effectiveStatus: zGiftCardStatus,
  expiringSoon: z.boolean(),
  daysUntilExpiry: z.number().int().nullable(),
  voidedAt: z.string().nullable(),
  voidReason: z.string().nullable(),
  expiryRemindedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type GiftCardView = z.infer<typeof zGiftCardView>;

export const zGiftCardDetail = z.strictObject({
  card: zGiftCardView,
  ledger: z.array(zGiftCardLedgerEntryView),
});
export type GiftCardDetail = z.infer<typeof zGiftCardDetail>;

export const GIFT_CARD_LIST_FILTERS = ['all', 'active', 'expiring_soon', 'depleted', 'expired', 'voided'] as const;
export type GiftCardListFilter = (typeof GIFT_CARD_LIST_FILTERS)[number];

export const zGiftCardListInput = z.strictObject({
  kind: zGiftCardKind.optional(),
  partyId: zId.optional(),
  filter: z.enum(GIFT_CARD_LIST_FILTERS).optional(),
  search: z.string().trim().max(64).refine(noNul, 'no NUL character').optional(),
  limit: z.number().int().min(1).max(GIFT_CARD_LIST_MAX).optional(),
});
export type GiftCardListInput = z.infer<typeof zGiftCardListInput>;

export const zGiftCardListResult = z.strictObject({
  cards: z.array(zGiftCardView),
  activeCount: z.number().int().min(0),
  expiringSoonCount: z.number().int().min(0),
  totalActiveBalanceVnd: z.string(),
});
export type GiftCardListResult = z.infer<typeof zGiftCardListResult>;

export const zGiftCardGetInput = z.strictObject({
  giftCardId: zId,
});
export type GiftCardGetInput = z.infer<typeof zGiftCardGetInput>;

export const zGiftCardLedgerListInput = z.strictObject({
  giftCardId: zId,
  limit: z.number().int().min(1).max(GIFT_CARD_LEDGER_LIMIT).optional(),
});
export type GiftCardLedgerListInput = z.infer<typeof zGiftCardLedgerListInput>;

export const zGiftCardLedgerListResult = z.strictObject({
  giftCardId: zId,
  entries: z.array(zGiftCardLedgerEntryView),
});
export type GiftCardLedgerListResult = z.infer<typeof zGiftCardLedgerListResult>;

export const zGiftCardPartySummaryInput = z.strictObject({
  partyId: zId,
});
export type GiftCardPartySummaryInput = z.infer<typeof zGiftCardPartySummaryInput>;

export const zGiftCardPartySummaryResult = z.strictObject({
  partyId: zId,
  cards: z.array(zGiftCardView),
  activeCount: z.number().int().min(0),
  totalActiveBalanceVnd: z.string(),
});
export type GiftCardPartySummaryResult = z.infer<typeof zGiftCardPartySummaryResult>;

// ---------------------------------------------------------------------------
// Issue / Redeem / Restore / Void / Link Commands
// ---------------------------------------------------------------------------
export const zGiftCardIssueInput = z.strictObject({
  kind: zGiftCardKind.default('gift_card'),
  code: z
    .string()
    .trim()
    .transform((s) => s.toUpperCase())
    .refine((s) => GIFT_CARD_CODE_PREFIX_PATTERN.test(s), 'optional code prefix must be 2-16 uppercase letters, digits, hyphens, or underscores')
    .optional(),
  amount: zPositiveMoney,
  currency: zCurrency.default('VND'),
  partyId: zId.nullable().optional(),
  sourceOrderId: zId.nullable().optional(),
  recipientLabel: z.string().trim().min(1).max(GIFT_CARD_RECIPIENT_LABEL_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  note: z.string().trim().max(GIFT_CARD_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
  expiresInDays: z.number().int().min(1).max(GIFT_CARD_MAX_VALIDITY_DAYS).nullable().optional(),
});
export type GiftCardIssueInput = z.infer<typeof zGiftCardIssueInput>;

export const zGiftCardIssueResult = z.strictObject({
  card: zGiftCardView,
  entry: zGiftCardLedgerEntryView,
});
export type GiftCardIssueResult = z.infer<typeof zGiftCardIssueResult>;

export const zGiftCardRedeemInput = z
  .strictObject({
    giftCardId: zId.optional(),
    code: z
      .string()
      .trim()
      .transform((s) => s.toUpperCase())
      .refine((s) => GIFT_CARD_CODE_PATTERN.test(s), 'invalid gift card code')
      .optional(),
    amount: zPositiveMoney.optional(),
    quoteId: zId.optional(),
    salesOrderId: zId.optional(),
    note: z.string().trim().max(300).refine(noNul, 'no NUL character').nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if (!input.giftCardId && !input.code) {
      ctx.addIssue({ code: 'custom', path: ['code'], message: 'giftCardId or code is required' });
    }
    if (input.quoteId && input.salesOrderId) {
      ctx.addIssue({ code: 'custom', path: ['salesOrderId'], message: 'specify at most one of quoteId or salesOrderId' });
    }
    if (!input.quoteId && !input.salesOrderId && !input.amount) {
      ctx.addIssue({ code: 'custom', path: ['amount'], message: 'amount is required for standalone redemption' });
    }
  });
export type GiftCardRedeemInput = z.infer<typeof zGiftCardRedeemInput>;

export const zGiftCardRedeemResult = z.strictObject({
  card: zGiftCardView,
  entry: zGiftCardLedgerEntryView,
  appliedAmount: z.string(),
  targetAmountDue: z.string().nullable(),
});
export type GiftCardRedeemResult = z.infer<typeof zGiftCardRedeemResult>;

export const zGiftCardRestoreInput = z
  .strictObject({
    giftCardId: zId,
    amount: zPositiveMoney,
    quoteId: zId.optional(),
    salesOrderId: zId.optional(),
    note: z.string().trim().max(300).refine(noNul, 'no NUL character').nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if (input.quoteId && input.salesOrderId) {
      ctx.addIssue({ code: 'custom', path: ['salesOrderId'], message: 'specify at most one of quoteId or salesOrderId' });
    }
  });
export type GiftCardRestoreInput = z.infer<typeof zGiftCardRestoreInput>;

export const zGiftCardRestoreResult = z.strictObject({
  card: zGiftCardView,
  entry: zGiftCardLedgerEntryView,
});
export type GiftCardRestoreResult = z.infer<typeof zGiftCardRestoreResult>;

export const zGiftCardVoidInput = z.strictObject({
  giftCardId: zId,
  reason: z.string().trim().min(1).max(GIFT_CARD_VOID_REASON_MAX).refine(noNul, 'no NUL character').nullable().optional(),
});
export type GiftCardVoidInput = z.infer<typeof zGiftCardVoidInput>;

export const zGiftCardVoidResult = z.strictObject({
  card: zGiftCardView,
  entry: zGiftCardLedgerEntryView.nullable(),
});
export type GiftCardVoidResult = z.infer<typeof zGiftCardVoidResult>;

export const zGiftCardLinkCreateInput = z.strictObject({
  giftCardId: zId,
});
export type GiftCardLinkCreateInput = z.infer<typeof zGiftCardLinkCreateInput>;

export const zGiftCardLinkCreated = z.strictObject({
  giftCardId: zId,
  code: z.string(),
  token: z.string().regex(GIFT_CARD_TOKEN_PATTERN),
  path: z.string(),
});
export type GiftCardLinkCreated = z.infer<typeof zGiftCardLinkCreated>;

export const zGiftCardLinkRevokeInput = z.strictObject({
  giftCardId: zId,
});
export type GiftCardLinkRevokeInput = z.infer<typeof zGiftCardLinkRevokeInput>;

export const zGiftCardLinkRevoked = z.strictObject({
  giftCardId: zId,
  revokedAt: z.string(),
});
export type GiftCardLinkRevoked = z.infer<typeof zGiftCardLinkRevoked>;

// ---------------------------------------------------------------------------
// Public Fragment-Only Balance Page Payload (/-/gift#<token>)
// ---------------------------------------------------------------------------
export const zGiftCardPublicHistoryEntry = z.strictObject({
  entryKind: zGiftCardLedgerEntryKind,
  deltaAmount: z.string(),
  balanceAfter: z.string(),
  currency: zCurrency,
  occurredAt: z.string(),
});
export type GiftCardPublicHistoryEntry = z.infer<typeof zGiftCardPublicHistoryEntry>;

export const zGiftCardPublicView = z.strictObject({
  localizationPack: zLocalizationPack,
  seller: z.strictObject({
    name: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
  }),
  kind: zGiftCardKind,
  code: z.string(),
  currency: zCurrency,
  initialAmount: z.string(),
  balanceAmount: z.string(),
  status: zGiftCardStatus,
  recipientLabel: z.string().nullable(),
  issuedAt: z.string(),
  expiresAt: z.string().nullable(),
  recentHistory: z.array(zGiftCardPublicHistoryEntry),
});
export type GiftCardPublicView = z.infer<typeof zGiftCardPublicView>;

// ---------------------------------------------------------------------------
// Dy Expiry Reminder Draft & R2 Send + Uy Seasonal Promo Copy Draft
// ---------------------------------------------------------------------------
export const zGiftCardExpiryDraftInput = z.strictObject({
  giftCardId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type GiftCardExpiryDraftInput = z.infer<typeof zGiftCardExpiryDraftInput>;

export const zGiftCardExpiryDraftResult = z.strictObject({
  giftCardId: zId,
  ai: z.enum(GIFT_CARD_AI_STATES),
  tainted: z.boolean(),
  subject: z.string(),
  body: z.string(),
  balanceAmount: z.string(),
  currency: zCurrency,
  expiresAt: z.string().nullable(),
});
export type GiftCardExpiryDraftResult = z.infer<typeof zGiftCardExpiryDraftResult>;

export const zGiftCardSendExpiryReminderInput = z.strictObject({
  giftCardId: zId,
  subject: z.string().trim().min(1).max(200).refine(noNul, 'no NUL character').optional(),
  body: z.string().trim().min(1).max(2000).refine(noNul, 'no NUL character').optional(),
  expectedBalanceAmount: zPositiveMoney.optional(),
  expectedExpiresAt: z.string().nullable().optional(),
  expectedRecipientEmail: z.string().trim().toLowerCase().pipe(z.email().max(320)).optional(),
});
export type GiftCardSendExpiryReminderInput = z.infer<typeof zGiftCardSendExpiryReminderInput>;

export const zGiftCardSendExpiryReminderResult = z.strictObject({
  giftCardId: zId,
  mailId: zId,
  expiryRemindedAt: z.string(),
});
export type GiftCardSendExpiryReminderResult = z.infer<typeof zGiftCardSendExpiryReminderResult>;

export const zGiftCardPromoDraftInput = z.strictObject({
  occasion: zGiftCardPromoOccasion.default('general'),
  amountsVnd: z.array(zPositiveMoney).min(1).max(5).optional(),
  locale: z.enum(['vi', 'en']).optional(),
  note: z.string().trim().max(300).refine(noNul, 'no NUL character').optional(),
});
export type GiftCardPromoDraftInput = z.infer<typeof zGiftCardPromoDraftInput>;

export const zGiftCardPromoDraftResult = z.strictObject({
  ai: z.enum(GIFT_CARD_AI_STATES),
  tainted: z.boolean(),
  occasion: zGiftCardPromoOccasion,
  headline: z.string(),
  socialPost: z.string(),
  cta: z.string(),
});
export type GiftCardPromoDraftResult = z.infer<typeof zGiftCardPromoDraftResult>;

// ---------------------------------------------------------------------------
// Zero-PII MCP Read & Wake Read Contracts
// ---------------------------------------------------------------------------
export const zMcpGiftCardsInput = z.strictObject({
  kind: zGiftCardKind.optional(),
  partyId: zId.optional(),
  filter: z.enum(GIFT_CARD_LIST_FILTERS).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type McpGiftCardsInput = z.infer<typeof zMcpGiftCardsInput>;

export const zMcpGiftCardItem = z.strictObject({
  giftCardId: zId,
  kind: zGiftCardKind,
  partyId: zId.nullable(),
  currency: zCurrency,
  initialAmount: z.string(),
  balanceAmount: z.string(),
  status: zGiftCardStatus,
  expiringSoon: z.boolean(),
  issuedAt: z.string(),
  expiresAt: z.string().nullable(),
  expiryRemindedAt: z.string().nullable(),
});
export type McpGiftCardItem = z.infer<typeof zMcpGiftCardItem>;

export const zMcpGiftCardsResult = z.strictObject({
  cards: z.array(zMcpGiftCardItem),
  expiringSoonCount: z.number().int().min(0),
  tainted: z.literal(true),
});
export type McpGiftCardsResult = z.infer<typeof zMcpGiftCardsResult>;

export const zEngageWakeGiftCards = z.strictObject({
  cards: z
    .array(
      z.strictObject({
        giftCardId: zId,
        partyId: zId,
        kind: zGiftCardKind,
        balanceAmount: zPositiveMoney,
        currency: zCurrency,
        expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(100),
});
export type EngageWakeGiftCards = z.infer<typeof zEngageWakeGiftCards>;
