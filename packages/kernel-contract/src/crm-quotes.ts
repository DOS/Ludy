// SPDX-License-Identifier: AGPL-3.0-only
// CRM quotes (issue #2693, plan docs/plan/crm-quotes.md section 4 and step Q1): a quote of a deal with its lines, saved by a person as a draft. Every amount and
// quantity is a decimal string, never a number; the totals are computed by the command from the lines (the rule of @ludy/l10n-vn, the one an e-invoice draft
// uses), never taken from the caller.
import { z } from 'zod';
import { zWarrantyMonthsOptional } from './crm-order-returns.ts';
import { zResolvedPartyPriceListInfo, zSuggestedBundle } from './crm-price-lists.ts';
import {
  zMilestoneSummary,
  zQuotePaymentMilestone,
  type MilestoneSummary,
  type PublicQuoteMilestone,
} from './crm-payment-milestones.ts';
import type { PublicPaymentCollectionView } from './payment-collection.ts';
import { zBaseCurrency, zId, zLocalizationPack, type LocalizationPack } from './schemas.ts';

// The sets are the product's: the CHECK constraints of ludy_crm.quote say the same (packages/db/test/check-unions.db.test.ts compares them).
export const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'declined', 'superseded'] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];
export const QUOTE_SENT_VIA = ['link', 'email'] as const;
export const QUOTE_LINE_KINDS = ['item', 'text'] as const;
export type QuoteLineKind = (typeof QUOTE_LINE_KINDS)[number];

export const QUOTE_LINES_MAX = 100;
export const QUOTE_DESCRIPTION_MAX = 500;
export const QUOTE_UNIT_MAX = 30;
// The column holds 20 characters of a VAT rate as an invoice writes it; a rate typed without the percent sign gains one, so the input stops one short.
export const QUOTE_VAT_RATE_MAX = 20;
const QUOTE_VAT_RATE_INPUT_MAX = QUOTE_VAT_RATE_MAX - 1;
export const QUOTE_TEXT_MAX = 2000;
export const QUOTE_PAGE_SIZE = 50;
// How long a new quote stays valid: the org's setting, between the two, 14 until set.
export const QUOTE_VALID_DAYS_DEFAULT = 14;
export const QUOTE_VALID_DAYS_MIN = 7;
export const QUOTE_VALID_DAYS_MAX = 60;
// The VAT rate of a new line when the org has set none and no earlier quote to the customer names one.
export const QUOTE_DEFAULT_VAT = '10%';
// A link to a sent quote lives until the quote's validity plus these days (the table's CHECK allows 120 days from the link's making), and a quote keeps at most
// this many links at once.
export const QUOTE_LINK_DAYS_AFTER_VALID = 30;
export const QUOTE_LINKS_MAX = 20;
export const QUOTE_BANK_NOTE_MAX = 500;
export const QUOTE_PHONE_MAX = 40;
// The logo on the letterhead (#2814): a PNG or a JPEG of an image the org uploaded, at most this many bytes (the page and the PDF read it on every view).
export const QUOTE_LOGO_TYPES = ['image/png', 'image/jpeg'] as const;
export const QUOTE_LOGO_MAX_BYTES = 512 * 1024;
// The picture's own size: the PDF decodes a PNG on the API's thread, so the cost is bounded by the size (a logo needs about 625 by 225 pixels at 300 dpi in its box on the page).
export const QUOTE_LOGO_MAX_SIDE = 1024;
export const QUOTE_LOGO_MAX_PIXELS = 1024 * 1024;
// Earlier lines offered as price hints for a customer.
export const QUOTE_HINTS_MAX = 50;
// Customer self-accept bounds and zero-PII Dy wake constants (#9750).
export const QUOTE_ACCEPTED_BY_NAME_MAX = 200;
export const QUOTE_ACCEPTED_NOTE_MAX = 500;
export const CRM_QUOTE_SELF_ACCEPTED_EVENT = 'crm.quote.self_accepted' as const;
export const CRM_QUOTE_ACCEPTED_WAKE_TYPE = 'engage.quote_accepted' as const;
// Customer public decline / revision-request constants and zero-PII Dy wake types (#11935).
export const QUOTE_CUSTOMER_RESPONSE_ACTIONS = ['decline', 'request_revision'] as const;
export type QuoteCustomerResponseAction = (typeof QUOTE_CUSTOMER_RESPONSE_ACTIONS)[number];
export const QUOTE_DECLINE_REASON_CODES = ['price', 'scope', 'timeline', 'other'] as const;
export type QuoteDeclineReasonCode = (typeof QUOTE_DECLINE_REASON_CODES)[number];
export const QUOTE_CUSTOMER_RESPONSE_NOTE_MAX = 500;
export const CRM_QUOTE_PUBLIC_DECLINED_EVENT = 'crm.quote.public_declined' as const;
export const CRM_QUOTE_DECLINED_WAKE_TYPE = 'engage.quote_declined' as const;
export const CRM_QUOTE_REVISION_REQUESTED_WAKE_TYPE = 'engage.quote_revision_requested' as const;

// Quote VietQR unique transfer code & human-confirmed payment status (#6822).
export const QUOTE_PAYMENT_CODE_PREFIX = 'LDYQ' as const;
export const QUOTE_PAYMENT_CODE_PATTERN = /^LDYQ[A-Z0-9]{8}$/;
export const QUOTE_PAYMENT_STATUSES = ['unpaid', 'proposed', 'paid'] as const;
export type QuotePaymentStatus = (typeof QUOTE_PAYMENT_STATUSES)[number];
export const QUOTE_PAYMENT_PROPOSED_SOURCES = ['bank_feed', 'payment_collection'] as const;
export type QuotePaymentProposedSource = (typeof QUOTE_PAYMENT_PROPOSED_SOURCES)[number];
export const QUOTE_PAYMENT_PAID_SOURCES = ['bank_feed', 'payment_collection', 'manual'] as const;
export type QuotePaymentPaidSource = (typeof QUOTE_PAYMENT_PAID_SOURCES)[number];

const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
// The columns' domains: quantity numeric(20,6), unit price numeric(24,8), a discount of at most two decimals.
const zQuantity = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/, 'decimal string, at most six decimals');
const zUnitPrice = z.string().regex(/^\d{1,16}(\.\d{1,8})?$/, 'decimal string, at most eight decimals');
const zDiscount = z.string().regex(/^\d{1,3}(\.\d{1,2})?$/, 'decimal string, at most two decimals');
const zText = z.string().trim().max(QUOTE_TEXT_MAX);
// The discount threshold of the org's quotes (#11936): 0 to 100, at most two decimals.
export const zQuoteDiscountThreshold = z.string().trim().regex(/^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/, 'percent from 0 to 100, at most two decimals');

export const zQuoteLineInput = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('item'),
      description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX),
      unit: z.string().trim().min(1).max(QUOTE_UNIT_MAX).nullable().optional(),
      quantity: zQuantity,
      unitPrice: zUnitPrice,
      discountPercent: zDiscount.optional(),
      // As an invoice writes it ('10%', 'KCT'); the command checks it against the allowed set of @ludy/l10n-vn.
      vatRate: z.string().trim().min(1).max(QUOTE_VAT_RATE_INPUT_MAX),
      // A stock item of Kế toán, by id only (no cross-module key): optional, empty on a free-text line.
      stockItemId: zId.nullable().optional(),
      // Optional CRM quote preset link for consumable reorder cadence tracking (#12846, Wave I2).
      quotePresetId: zId.nullable().optional(),
      // Optional add-on line the customer may toggle on the public quote page (#9750). Mandatory lines are always selected.
      optional: z.boolean().optional(),
      selected: z.boolean().optional(),
      // Optional warranty period in months (1..120, default null; #12631).
      warrantyMonths: zWarrantyMonthsOptional,
    }),
    z.strictObject({ kind: z.literal('text'), description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX) }),
  ])
  .superRefine((line, ctx) => {
    if (line.kind === 'item' && !line.optional && line.selected === false) {
      ctx.addIssue({ code: 'custom', message: 'mandatory line must be selected', path: ['selected'] });
    }
  });
export type QuoteLineInput = z.infer<typeof zQuoteLineInput>;

// One call creates a draft from a deal (dealId, no quoteId: "Tạo báo giá" sends no lines) or saves the lines and fields of a draft (quoteId and the version the
// caller read, so a second person's save in between is refused instead of overwritten). `notes` is the free text printed on the quote.
export const zQuoteSave = z
  .strictObject({
    quoteId: zId.optional(),
    dealId: zId.optional(),
    version: z.number().int().min(1).optional(),
    validUntil: zDate.optional(),
    currency: zBaseCurrency.optional(),
    notes: zText.nullable().optional(),
    terms: zText.nullable().optional(),
    removePromo: z.boolean().optional(),
    lines: z.array(zQuoteLineInput).max(QUOTE_LINES_MAX),
  })
  .superRefine((v, ctx) => {
    if (v.quoteId === undefined && v.dealId === undefined) ctx.addIssue({ code: 'custom', message: 'dealId or quoteId required', path: ['dealId'] });
    if (v.quoteId !== undefined && v.version === undefined) ctx.addIssue({ code: 'custom', message: 'version required to save a quote', path: ['version'] });
  });
export type QuoteSave = z.infer<typeof zQuoteSave>;

export const zQuoteRef = z.strictObject({ quoteId: zId });
export const zDealQuotesQuery = z.strictObject({ dealId: zId });
export const zQuoteDefaultsQuery = z.strictObject({ partyId: zId, currency: zBaseCurrency.optional() });
export const zQuoteListQuery = z.strictObject({
  dealId: zId.optional(),
  partyId: zId.optional(),
  status: z.enum(QUOTE_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.strictObject({ createdAt: z.iso.datetime(), id: zId }).optional(),
});
// The org's defaults and the letterhead its quotes print (phone, email, a free bank note); an empty letterhead field prints nothing.
export const zQuoteSettingSet = z.strictObject({
  validDays: z.number().int().min(QUOTE_VALID_DAYS_MIN).max(QUOTE_VALID_DAYS_MAX),
  defaultVat: z.string().trim().min(1).max(QUOTE_VAT_RATE_INPUT_MAX),
  defaultTerms: zText.nullable(),
  phone: z.string().trim().max(QUOTE_PHONE_MAX).nullable().optional(),
  email: z.string().trim().max(254).nullable().optional(),
  bankNote: z.string().trim().max(QUOTE_BANK_NOTE_MAX).nullable().optional(),
  // A member's quote discounted above this percent needs an owner's or an admin's approval before it is sent (#11936); null is off, left out keeps what is set.
  discountApprovalThresholdPct: zQuoteDiscountThreshold.nullable().optional(),
});
// A person sends a draft, by a link they copy or by an email the system queues (to the given address, else the customer's); the version is the one they read.
export const zQuoteSend = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  via: z.enum(QUOTE_SENT_VIA),
  to: z.string().trim().max(254).optional(),
});
export const zQuoteLinkRevoke = z.strictObject({ linkId: zId });
// A member asks an owner or an admin to approve the discount of a draft above the org's threshold, and one of them approves it or turns it down (#11936). The version is the one the person
// read: what is approved is the draft as it was saved then, and a later save asks again.
export const zQuoteDiscountRequest = z.strictObject({ quoteId: zId, version: z.number().int().min(1) });
export const zQuoteDiscountDecide = z.strictObject({ quoteId: zId, version: z.number().int().min(1), approve: z.boolean() });
// Where a draft above the threshold stands: its discount, the threshold, and whether it still needs, waits for or has its approval.
export const zQuoteDiscountApproval = z.strictObject({ percent: z.string(), thresholdPercent: z.string(), state: z.enum(['needed', 'requested', 'approved']) });
export type QuoteDiscountApproval = z.infer<typeof zQuoteDiscountApproval>;

export const zQuoteLine = z.strictObject({
  lineNo: z.number().int(),
  kind: z.enum(QUOTE_LINE_KINDS),
  description: z.string(),
  unit: z.string().nullable(),
  quantity: z.string().nullable(),
  unitPrice: z.string().nullable(),
  discountPercent: z.string(),
  vatRate: z.string().nullable(),
  amount: z.string(),
  vatAmount: z.string(),
  stockItemId: z.string().nullable(),
  quotePresetId: z.string().nullable().optional(),
  optional: z.boolean().optional(),
  selected: z.boolean().optional(),
  warrantyMonths: z.number().int().min(1).max(120).nullable().optional(),
});
export type QuoteLine = z.infer<typeof zQuoteLine>;

// A quote without its lines, for lists and the deal's tab. `number` is the number of the quote this one revises until it has its own (taken when sent, Q2);
// `expired` is derived from the validity date, never stored.
export const zQuoteSummary = z.strictObject({
  id: z.string(),
  dealId: z.string(),
  dealTitle: z.string(),
  partyId: z.string(),
  partyName: z.string(),
  number: z.string().nullable(),
  revision: z.number().int(),
  revisesId: z.string().nullable(),
  status: z.enum(QUOTE_STATUSES),
  expired: z.boolean(),
  validUntil: z.string(),
  currency: z.string().optional(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  promoCodeId: zId.nullable().optional(),
  promoCode: z.string().nullable().optional(),
  promoDiscountAmount: z.string().optional(),
  giftCardId: zId.nullable().optional(),
  giftCardCode: z.string().nullable().optional(),
  giftCardAppliedAmount: z.string().optional(),
  lineCount: z.number().int(),
  // When and how the quote was sent, and the first time the customer opened a link (null until then).
  sentAt: z.string().nullable(),
  sentVia: z.enum(QUOTE_SENT_VIA).nullable(),
  firstViewedAt: z.string().nullable(),
  version: z.number().int(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // 'mcp' when a connected AI app made the quote or changed its text, lines or totals (under the name of the person who connected it); `tainted` says the text may be the app's: the screen says so (#4149).
  actorOrigin: z.enum(['ui', 'mcp']),
  tainted: z.boolean(),
  // Deterministic SHA-256 hex digest of the canonical sent quote PDF without letterhead logo frozen at send time (null on drafts or legacy pre-migration quotes, #9292).
  sentPdfSha256: z.string().nullable().optional(),
  // Whether this quote currently resolves with a seller letterhead logo (#9292).
  hasSellerLogo: z.boolean().optional(),
  // Customer direct self-accept metadata (#9750; null unless accepted via public link).
  acceptedByName: z.string().nullable().optional(),
  acceptedNote: z.string().nullable().optional(),
  acceptedAt: z.string().nullable().optional(),
  acceptedLineNos: z.array(z.number().int()).nullable().optional(),
  // Customer public decline or revision-request metadata (#11935; tainted customer note).
  customerResponseAction: z.enum(QUOTE_CUSTOMER_RESPONSE_ACTIONS).nullable().optional(),
  customerResponseReasonCode: z.enum(QUOTE_DECLINE_REASON_CODES).nullable().optional(),
  customerResponseNote: z.string().nullable().optional(),
  customerResponseAt: z.string().nullable().optional(),
  // Quote VietQR unique transfer code, bank-feed match proposal, and human-confirmed paid status (#6822).
  paymentCode: z.string().regex(QUOTE_PAYMENT_CODE_PATTERN).nullable().optional(),
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES).optional(),
  paymentProposedAt: z.string().nullable().optional(),
  paymentProposedSource: z.enum(QUOTE_PAYMENT_PROPOSED_SOURCES).nullable().optional(),
  paymentProposedAmount: z.string().nullable().optional(),
  paymentPaidAt: z.string().nullable().optional(),
  paymentPaidSource: z.enum(QUOTE_PAYMENT_PAID_SOURCES).nullable().optional(),
  paymentPaidAmount: z.string().nullable().optional(),
});
export type QuoteSummary = z.infer<typeof zQuoteSummary>;

// A link to a sent quote: no token (the database keeps only its hash), how often it was opened, and whether it still opens.
export const zQuoteLinkSummary = z.strictObject({
  id: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  firstViewedAt: z.string().nullable(),
  views: z.number().int(),
  live: z.boolean(),
});
export type QuoteLinkSummary = z.infer<typeof zQuoteLinkSummary>;
// The buyer as it was when the quote was sent (null on a draft): editing the contact later does not rewrite it.
export const zQuoteBuyer = z.strictObject({ name: z.string(), taxCode: z.string().nullable(), address: z.string().nullable(), email: z.string().nullable() });
export const zQuote = zQuoteSummary.extend({
  notes: z.string().nullable(),
  terms: z.string().nullable(),
  buyer: zQuoteBuyer.nullable(),
  lines: z.array(zQuoteLine),
  links: z.array(zQuoteLinkSummary),
  milestones: z.array(zQuotePaymentMilestone).optional(),
  milestoneSummary: zMilestoneSummary.nullable().optional(),
  // Set only on a draft whose discount is above the org's threshold (#11936).
  discountApproval: zQuoteDiscountApproval.nullable().optional(),
});
export type Quote = z.infer<typeof zQuote>;

export const zQuotePage = z.strictObject({ items: z.array(zQuoteSummary), next: z.strictObject({ createdAt: z.string(), id: z.string() }).nullable() });
export type QuotePage = z.infer<typeof zQuotePage>;
export const zQuoteDeleted = z.strictObject({ quoteId: z.string(), deleted: z.literal(true) });
export type QuoteDeleted = z.infer<typeof zQuoteDeleted>;

// What the editor starts from: the org's settings (or their defaults), the VAT rate last used on a quote to the customer, and the customer's earlier item lines
// (the latest of each description) for the "last sold price" default. Deterministic: no model.
export const zQuoteHint = z.strictObject({ description: z.string(), unit: z.string().nullable(), unitPrice: z.string(), vatRate: z.string(), quoteId: z.string() });
export type QuoteHint = z.infer<typeof zQuoteHint>;
export const zQuoteDefaults = z.strictObject({
  validDays: z.number().int(),
  defaultVat: z.string(),
  defaultTerms: z.string().nullable(),
  baseCurrency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  hints: z.array(zQuoteHint),
});
export type QuoteDefaults = z.infer<typeof zQuoteDefaults>;
export const zQuoteSetting = z.strictObject({
  validDays: z.number().int(),
  defaultVat: z.string(),
  defaultTerms: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  bankNote: z.string().nullable(),
  // The kernel file of the letterhead's logo, or null; the image itself is read by the public page and the PDF, never from this id.
  logoFileId: z.string().nullable(),
  // The discount percent above which a member's quote needs an approval (#11936), or null when off.
  discountApprovalThresholdPct: z.string().nullable().optional(),
});
export type QuoteSetting = z.infer<typeof zQuoteSetting>;
// An owner or admin puts an uploaded PNG or JPEG on the letterhead, or takes it off (#2814); each answers the setting as it now stands.
export const zQuoteLogoSet = z.strictObject({ fileId: zId });
export type QuoteLogoSet = z.infer<typeof zQuoteLogoSet>;

// What a send answers: the quote as it now stands, and whether a mail was queued (by email only; a suppressed address refuses the whole send).
export const zQuoteSent = z.strictObject({ quote: zQuote, mail: z.literal('queued').nullable() });
export type QuoteSent = z.infer<typeof zQuoteSent>;
// A link just made: the token is in this answer and nowhere else (the person copies it); `path` is the page it opens on this deployment.
export const zQuoteLinkCreated = z.strictObject({ linkId: z.string(), token: z.string(), expiresAt: z.string(), path: z.string() });
export type QuoteLinkCreated = z.infer<typeof zQuoteLinkCreated>;
export const zQuoteLinkRevoked = z.strictObject({ linkId: z.string(), revoked: z.literal(true) });
export type QuoteLinkRevoked = z.infer<typeof zQuoteLinkRevoked>;
// Keeping read (ADR-0053, #3361): live quote links (ids and state only, owner/admin) for revocation while CRM is off.
export const zQuoteLinkLive = z.strictObject({
  id: zId,
  quoteId: zId,
  state: z.literal('live'),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type QuoteLinkLive = z.infer<typeof zQuoteLinkLive>;

// The public document of a quote (crm.quote_link_view): one quote and the seller's letterhead, nothing else of the org. Amounts are decimal strings.
export interface QuoteDocument {
  number: string;
  revision: number;
  status: QuoteStatus;
  expired: boolean;
  validUntil: string;
  sentAt: string;
  notes: string | null;
  terms: string | null;
  currency?: string | undefined;
  localizationPack?: LocalizationPack | undefined;
  subtotal: string;
  vatAmount: string;
  promoCode?: string | null | undefined;
  promoDiscountAmount?: string | undefined;
  promoTerms?: {
    discountKind: 'percent' | 'fixed';
    discountValue: string;
    minOrderAmount: string | null;
    maxDiscountAmount: string | null;
  } | null | undefined;
  giftCardCode?: string | null | undefined;
  giftCardAppliedAmount?: string | undefined;
  total: string;
  seller: { name: string; taxCode: string | null; address: string | null; phone: string | null; email: string | null; bankNote: string | null };
  // Whether the letterhead has a logo; the image is asked for apart, by the same token (#2814).
  hasLogo: boolean;
  buyer: { name: string; taxCode: string | null; address: string | null };
  lines: {
    lineNo: number;
    kind: QuoteLineKind;
    description: string;
    unit: string | null;
    quantity: string | null;
    unitPrice: string | null;
    discountPercent: string;
    vatRate: string | null;
    amount: string;
    vatAmount: string;
    optional?: boolean;
    selected?: boolean;
  }[];
  // Customer direct self-accept availability and acceptance record (#9750).
  canSelfAccept?: boolean | undefined;
  acceptedByName?: string | null | undefined;
  acceptedNote?: string | null | undefined;
  acceptedAt?: string | null | undefined;
  // Customer public decline / revision-request availability and response record (#11935).
  canRespond?: boolean | undefined;
  customerResponseAction?: QuoteCustomerResponseAction | null | undefined;
  customerResponseReasonCode?: QuoteDeclineReasonCode | null | undefined;
  customerResponseNote?: string | null | undefined;
  customerResponseAt?: string | null | undefined;
  // Active or paid Tingee/sandbox payment collection checkout details, if configured (#6822, #9534).
  paymentCollection?: PublicPaymentCollectionView | null | undefined;
  // Local VND VietQR transfer code and payment status when Finance is enabled & configured (#6822).
  paymentStatus?: QuotePaymentStatus | undefined;
  paymentPaidAt?: string | null | undefined;
  vietQr?: PublicQuoteVietQr | null | undefined;
  // Optional 2..4 payment milestone schedule (#12627).
  milestones?: PublicQuoteMilestone[] | undefined;
  milestoneSummary?: MilestoneSummary | null | undefined;
  // Optional read-only eSign status bridge for accepted quotes (Wave 55C #13136; ZERO bearer signer tokens).
  signBridge?: QuoteSignBridge | null | undefined;
}

export const zQuoteSignBridge = z.strictObject({
  envelopeTitle: z.string().min(1).max(300),
  status: z.enum(['sent', 'in_progress', 'completed']),
  directSignPath: z.string().regex(/^\/-\/sign\/p\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/).nullable(),
});
export type QuoteSignBridge = z.infer<typeof zQuoteSignBridge>;

export const zPublicQuoteVietQr = z.strictObject({
  status: z.enum(['pending', 'paid']),
  transferCode: z.string().regex(QUOTE_PAYMENT_CODE_PATTERN),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  bankCode: z.string().min(1).max(32).nullable(),
  accountNumber: z.string().min(1).max(40).nullable(),
  qrData: z.string().min(1).max(1024).nullable(),
  paidAt: z.string().nullable(),
});
export type PublicQuoteVietQr = z.infer<typeof zPublicQuoteVietQr>;

// Human-only quote payment confirmation, proposal dismissal, and bank-feed match sync (#6822).
export const zQuoteConfirmPayment = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  mode: z.enum(['confirm_proposal', 'manual']).default('confirm_proposal'),
});
export type QuoteConfirmPayment = z.infer<typeof zQuoteConfirmPayment>;

export const zQuoteDismissPaymentProposal = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
});
export type QuoteDismissPaymentProposal = z.infer<typeof zQuoteDismissPaymentProposal>;

export const zQuoteSyncPaymentMatches = z.strictObject({
  quoteId: zId.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
});
export type QuoteSyncPaymentMatches = z.infer<typeof zQuoteSyncPaymentMatches>;

export const zQuoteSyncPaymentMatchesResult = z.strictObject({
  checked: z.number().int().min(0),
  proposed: z.number().int().min(0),
  proposedQuoteIds: z.array(zId),
});
export type QuoteSyncPaymentMatchesResult = z.infer<typeof zQuoteSyncPaymentMatchesResult>;

// Cross-module deterministic Finance query contract for matching unpaid VND quotes
// against incoming VND bank_line credits and paid payment_collection_intent records (#6822).
export const zFinanceQuotePaymentMatchCandidate = z.strictObject({
  quoteId: zId,
  issuerEntityId: zId,
  paymentCode: z.string().regex(QUOTE_PAYMENT_CODE_PATTERN),
  total: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  sentOn: zDate,
});
export type FinanceQuotePaymentMatchCandidate = z.infer<typeof zFinanceQuotePaymentMatchCandidate>;

export const zFinanceQuotePaymentMatchQuery = z.strictObject({
  quotes: z.array(zFinanceQuotePaymentMatchCandidate).max(200),
});
export type FinanceQuotePaymentMatchQuery = z.infer<typeof zFinanceQuotePaymentMatchQuery>;

export const zFinanceQuotePaymentMatchItem = z.strictObject({
  quoteId: zId,
  source: z.enum(QUOTE_PAYMENT_PROPOSED_SOURCES),
  refId: zId,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  matchedOn: zDate,
});
export type FinanceQuotePaymentMatchItem = z.infer<typeof zFinanceQuotePaymentMatchItem>;

export const zFinanceQuotePaymentMatchResult = z.strictObject({
  matches: z.array(zFinanceQuotePaymentMatchItem),
});
export type FinanceQuotePaymentMatchResult = z.infer<typeof zFinanceQuotePaymentMatchResult>;
// The token of a public link: 32 random bytes in base64url, 43 characters.
export const QUOTE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Where the page of a link is: the token stays after the # and goes to the API in a POST body only.
export const QUOTE_PAGE_PATH = '/-/quote';

// Public quote direct customer self-accept request & result (#9750): client sends token, selected item line numbers,
// signer name and optional note; totals are never accepted from the client and are recalculated server-side.
export const zQuotePublicAcceptInput = z.strictObject({
  token: z.string().regex(QUOTE_TOKEN_PATTERN),
  selectedLineNos: z.array(z.number().int().min(1).max(QUOTE_LINES_MAX)).max(QUOTE_LINES_MAX),
  acceptedByName: z.string().trim().min(1).max(QUOTE_ACCEPTED_BY_NAME_MAX),
  acceptedNote: z.string().trim().max(QUOTE_ACCEPTED_NOTE_MAX).nullable().optional(),
});
export type QuotePublicAcceptInput = z.infer<typeof zQuotePublicAcceptInput>;

export const zQuotePublicAcceptResult = z.strictObject({
  quoteId: zId,
  status: z.literal('accepted'),
  orderNumber: z.string().nullable().optional(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  selectedLineNos: z.array(z.number().int()),
  acceptedByName: z.string(),
  acceptedNote: z.string().nullable(),
  acceptedAt: z.string(),
});
export type QuotePublicAcceptResult = z.infer<typeof zQuotePublicAcceptResult>;

// Zero-PII outbox payload for customer self-accept finalization and Dy wake (#9750): IDs and Vietnam calendar day only.
export const zQuoteSelfAcceptedEventPayload = z.strictObject({
  quoteId: zId,
  dealId: zId,
  linkId: zId,
  acceptedOn: zDate,
});
export type QuoteSelfAcceptedEventPayload = z.infer<typeof zQuoteSelfAcceptedEventPayload>;

// Public quote customer decline / revision-request request & result (#11935): token-only auth, closed enums, optional bounded note.
export const zQuotePublicDeclineInput = z.strictObject({
  token: z.string().regex(QUOTE_TOKEN_PATTERN),
  action: z.enum(QUOTE_CUSTOMER_RESPONSE_ACTIONS),
  reasonCode: z.enum(QUOTE_DECLINE_REASON_CODES),
  note: z.string().max(1000).nullable().optional(),
});
export type QuotePublicDeclineInput = z.infer<typeof zQuotePublicDeclineInput>;

export const zQuotePublicDeclineResult = z.strictObject({
  quoteId: zId,
  status: z.enum(['sent', 'declined']),
  action: z.enum(QUOTE_CUSTOMER_RESPONSE_ACTIONS),
  reasonCode: z.enum(QUOTE_DECLINE_REASON_CODES),
  note: z.string().nullable(),
  respondedAt: z.string(),
});
export type QuotePublicDeclineResult = z.infer<typeof zQuotePublicDeclineResult>;

// Zero-PII outbox payload for customer decline / revision-request finalization and Dy wake (#11935): IDs, closed enums, and Vietnam calendar day only.
export const zQuotePublicDeclinedEventPayload = z.strictObject({
  quoteId: zId,
  dealId: zId,
  linkId: zId,
  action: z.enum(QUOTE_CUSTOMER_RESPONSE_ACTIONS),
  reasonCode: z.enum(QUOTE_DECLINE_REASON_CODES),
  respondedOn: zDate,
});
export type QuotePublicDeclinedEventPayload = z.infer<typeof zQuotePublicDeclinedEventPayload>;

// Dy's proposal for the lines of a quote (#2698, plan docs/plan/crm-quotes.md section 7): a read, never stored. ai: used (a proposal came), off (the deployment has no model), busy (too many
// asks at once), budget (the org's AI budget of the month is spent), failed (the call failed), refused (the answer held a figure, link or VAT rate no source holds, or nothing usable),
// words_off (the org's switch for AI on customers' words is off, so nothing was sent to the model), no_text (the customer has written nothing that may be read). Without a proposal the editor works as
// it does with AI off. A line's price is empty when no source holds one; priceFrom says where a price came from.
export const QUOTE_SUGGEST_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused', 'words_off', 'no_text'] as const;
export type QuoteSuggestState = (typeof QUOTE_SUGGEST_STATES)[number];
export const QUOTE_PRICE_FROM = ['earlier', 'preset', 'message', 'deal', 'price_list'] as const;
export const QUOTE_STOCK_WARNING_KINDS = ['out_of_stock', 'low_stock'] as const;
export type QuoteStockWarningKind = (typeof QUOTE_STOCK_WARNING_KINDS)[number];
export const QUOTE_STOCK_CATALOG_PAGE_SIZE = 25;
export const QUOTE_STOCK_CATALOG_SEARCH_MAX = 100;
export const zQuoteSuggestInput = z.strictObject({ dealId: zId, quoteId: zId.optional(), currency: zBaseCurrency.optional() });
export type QuoteSuggestInput = z.infer<typeof zQuoteSuggestInput>;
export const zQuoteSuggestedLine = z.strictObject({
  description: z.string().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().max(QUOTE_UNIT_MAX).nullable(),
  quantity: z.string(),
  unitPrice: z.string().nullable(),
  priceFrom: z.enum(QUOTE_PRICE_FROM).nullable(),
  vatRate: z.string().max(QUOTE_VAT_RATE_MAX).nullable(),
  // Deterministic Finance stock linkage (#11934): present when a proposed line matches an active Finance stock item.
  stockItemId: zId.nullable().optional(),
  stockSku: z.string().max(100).nullable().optional(),
  stockOnHand: z.string().nullable().optional(),
  stockWarning: z.enum(QUOTE_STOCK_WARNING_KINDS).nullable().optional(),
  stockProvisional: z.boolean().optional(),
  // Deterministic Customer Price List / Loyalty Tier & floor-price check (#12509, Wave G5).
  floorUnitPrice: z.string().nullable().optional(),
  belowFloor: z.boolean().optional(),
  matchedMinQuantity: z.string().nullable().optional(),
});
export const zQuoteSuggested = z.strictObject({
  ai: z.enum(QUOTE_SUGGEST_STATES),
  lines: z.array(zQuoteSuggestedLine),
  appliedPriceList: zResolvedPartyPriceListInfo.nullable().optional(),
  suggestedBundles: z.array(zSuggestedBundle).optional(),
});
export type QuoteSuggested = z.infer<typeof zQuoteSuggested>;

// Bounded read-only Finance stock catalog lookup for CRM Quote Editor (#11934, docs/plan/crm-quotes.md sections 2, 4.2, 5, 10).
// Strictly selling-side fields only: never exposes unit cost, purchase price, COGS, margin, stock account, or supplier data.
export const QUOTE_STOCK_CATALOG_MAX_OFFSET = 5000;
export const zQuoteStockCatalogQuery = z.strictObject({
  search: z.string().trim().max(QUOTE_STOCK_CATALOG_SEARCH_MAX).optional(),
  quoteId: zId.optional(),
  partyId: zId.optional(),
  currency: zBaseCurrency.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(QUOTE_STOCK_CATALOG_MAX_OFFSET).optional(),
});
export type QuoteStockCatalogQuery = z.infer<typeof zQuoteStockCatalogQuery>;

export const zQuoteStockCatalogItem = z.strictObject({
  id: zId,
  sku: z.string(),
  name: z.string(),
  unit: z.string().nullable(),
  onHand: z.string(),
  lastSoldPrice: z.string().nullable(),
  currency: z.string().nullable(),
  provisional: z.literal(true),
});
export type QuoteStockCatalogItem = z.infer<typeof zQuoteStockCatalogItem>;

export const zQuoteStockCatalogResult = z.strictObject({
  financeEnabled: z.boolean(),
  orgBaseCurrency: z.string(),
  items: z.array(zQuoteStockCatalogItem),
  hasMore: z.boolean(),
});
export type QuoteStockCatalogResult = z.infer<typeof zQuoteStockCatalogResult>;

// The "Báo giá" tab of the Reports screen (#2699): how many quotes are in each status and what they are worth, over the last 30, 90 or 365 days (by the day each was
// made) or ever (null). Every amount is a decimal string the server summed; the app never adds numbers. `sent` is the quotes that left `draft` and were not replaced by a
// revision (sent, accepted and declined): a revised quote counts once.
export const QUOTE_REPORT_DAYS = [30, 90, 365] as const;
export const zQuoteReportQuery = z.strictObject({ days: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]).optional() });
export type QuoteReportQuery = z.infer<typeof zQuoteReportQuery>;
export const zQuoteReportFigure = z.strictObject({ count: z.number().int(), total: z.string() });
export const zQuoteReportCurrencyGroup = z.strictObject({
  currency: z.string(),
  sent: zQuoteReportFigure,
  byStatus: z.array(zQuoteReportFigure.extend({ status: z.enum(QUOTE_STATUSES) })),
});
export type QuoteReportCurrencyGroup = z.infer<typeof zQuoteReportCurrencyGroup>;
export const zQuoteReport = z.strictObject({
  days: z.number().int().nullable(),
  currency: z.string().nullable().optional(),
  mixedCurrencies: z.boolean().optional(),
  sent: zQuoteReportFigure,
  byStatus: z.array(zQuoteReportFigure.extend({ status: z.enum(QUOTE_STATUSES) })),
  byCurrency: z.array(zQuoteReportCurrencyGroup).optional(),
});
export type QuoteReport = z.infer<typeof zQuoteReport>;

// Reusable CRM-local quote item presets (#9084, plan docs/plan/crm-quotes.md sections 2 and 10):
// Org-level standard packages and service items stored in ludy_crm.quote_preset without waiting on Finance stock setup.
export const QUOTE_PRESET_NAME_MAX = 120;
export const QUOTE_PRESET_PAGE_SIZE = 50;

export const zQuotePresetCreate = z.strictObject({
  name: z.string().trim().min(1).max(QUOTE_PRESET_NAME_MAX),
  description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().trim().min(1).max(QUOTE_UNIT_MAX).nullable().optional(),
  unitPrice: zUnitPrice,
  vatRate: z.string().trim().min(1).max(QUOTE_VAT_RATE_INPUT_MAX).optional(),
  reorderCycleDays: z.number().int().min(1).max(730).nullable().optional(),
});
export type QuotePresetCreate = z.infer<typeof zQuotePresetCreate>;

export const zQuotePresetUpdate = z.strictObject({
  presetId: zId,
  name: z.string().trim().min(1).max(QUOTE_PRESET_NAME_MAX),
  description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().trim().min(1).max(QUOTE_UNIT_MAX).nullable(),
  unitPrice: zUnitPrice,
  vatRate: z.string().trim().min(1).max(QUOTE_VAT_RATE_INPUT_MAX),
  reorderCycleDays: z.number().int().min(1).max(730).nullable().optional(),
});
export type QuotePresetUpdate = z.infer<typeof zQuotePresetUpdate>;

export const zQuotePresetArchive = z.strictObject({
  presetId: zId,
  active: z.boolean().optional(),
});
export type QuotePresetArchive = z.infer<typeof zQuotePresetArchive>;

export const zQuotePresetListQuery = z.strictObject({
  includeArchived: z.boolean().optional(),
  ids: z.array(zId).max(200).optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(10000).optional(),
});
export type QuotePresetListQuery = z.infer<typeof zQuotePresetListQuery>;

export const zQuotePreset = z.strictObject({
  id: zId,
  name: z.string(),
  description: z.string(),
  unit: z.string().nullable(),
  unitPrice: z.string(),
  vatRate: z.string(),
  reorderCycleDays: z.number().int().min(1).max(730).nullable(),
  active: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type QuotePreset = z.infer<typeof zQuotePreset>;
