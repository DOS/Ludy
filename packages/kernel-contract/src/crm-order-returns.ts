// SPDX-License-Identifier: AGPL-3.0-only
// Sales Order Returns, Exchanges, and Warranty Claims on Order Page (/-/order#<token>)
// and Customer Hub (/-/customer#<token>) (Issue #12631, Wave H5).
// - Strictly order-line-bound (composite FK to delivered sales_order_line; never a generic ticket queue).
// - Optional warrantyMonths (1..120, default null) on quote/sales order lines.
// - Human approves every claim decision & 1-click replacement order draft; NEVER auto-posts to Finance ledger.
// - Public payloads expose zero raw UUIDs, zero internal notes, and zero buyer PII.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const WARRANTY_MONTHS_MIN = 1;
export const WARRANTY_MONTHS_MAX = 120;

export const ORDER_RETURN_CLAIM_TYPES = ['return', 'exchange', 'warranty'] as const;
export type OrderReturnClaimType = (typeof ORDER_RETURN_CLAIM_TYPES)[number];

export const ORDER_RETURN_CLAIM_STATUSES = [
  'submitted',
  'reviewing',
  'approved_exchange',
  'approved_credit',
  'approved_refund_pending',
  'warranty_repair',
  'rejected',
  'closed',
] as const;
export type OrderReturnClaimStatus = (typeof ORDER_RETURN_CLAIM_STATUSES)[number];

export const ORDER_RETURN_CLAIM_DECISION_STATUSES = [
  'reviewing',
  'approved_exchange',
  'approved_credit',
  'approved_refund_pending',
  'warranty_repair',
  'rejected',
] as const;
export type OrderReturnClaimDecisionStatus = (typeof ORDER_RETURN_CLAIM_DECISION_STATUSES)[number];

export const ORDER_RETURN_CLAIM_SOURCE_CHANNELS = ['order_link', 'customer_portal', 'internal'] as const;
export type OrderReturnClaimSourceChannel = (typeof ORDER_RETURN_CLAIM_SOURCE_CHANNELS)[number];

export const ORDER_WARRANTY_PUBLIC_STATUSES = ['none', 'active', 'expired'] as const;
export type OrderWarrantyPublicStatus = (typeof ORDER_WARRANTY_PUBLIC_STATUSES)[number];

export const ORDER_WARRANTY_WAKE_STATES = ['valid', 'expired', 'none'] as const;
export type OrderWarrantyWakeState = (typeof ORDER_WARRANTY_WAKE_STATES)[number];

export const ORDER_RETURN_CLAIM_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type OrderReturnClaimAiState = (typeof ORDER_RETURN_CLAIM_AI_STATES)[number];

export const ORDER_RETURN_CLAIM_REASON_MAX = 1000;
export const ORDER_RETURN_CLAIM_EVIDENCE_MAX = 500;
export const ORDER_RETURN_CLAIM_RESOLUTION_MAX = 1000;
export const ORDER_RETURN_CLAIM_LIST_LIMIT_MAX = 100;
export const ORDER_RETURN_SPIKE_WINDOW_DAYS = 30;
export const ORDER_RETURN_SPIKE_THRESHOLD = 3;
export const ORDER_RETURN_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const ORDER_RETURN_TARGET_REF_PATTERN = /^[0-9a-f]{32}$/;

const noNul = (value: string) => !value.includes('\u0000');
const EVIDENCE_UNSAFE_RE = /(?:https?:\/\/|www\.|<[^>]+>)/i;

export const zWarrantyMonthsOptional = z
  .number()
  .int()
  .min(WARRANTY_MONTHS_MIN)
  .max(WARRANTY_MONTHS_MAX)
  .nullable()
  .optional();

const zClaimQuantity = z
  .string()
  .trim()
  .regex(/^\d{1,12}(?:\.\d{1,4})?$/, 'positive decimal')
  .refine((v) => /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/.test(v), 'quantity must be greater than 0');

const zClaimReason = z
  .string()
  .trim()
  .min(1)
  .max(ORDER_RETURN_CLAIM_REASON_MAX)
  .refine(noNul, 'NUL character');

const zClaimEvidenceNote = z
  .string()
  .trim()
  .max(ORDER_RETURN_CLAIM_EVIDENCE_MAX)
  .refine(noNul, 'NUL character')
  .refine((v) => v.length === 0 || !EVIDENCE_UNSAFE_RE.test(v), 'Evidence note must be plain text without URLs or HTML')
  .nullable()
  .optional();

const zClaimResolutionNote = z
  .string()
  .trim()
  .max(ORDER_RETURN_CLAIM_RESOLUTION_MAX)
  .refine(noNul, 'NUL character')
  .nullable()
  .optional();

// Zero-UUID public claim summary rendered on /-/order#<token> and /-/customer#<token>.
export const zPublicOrderReturnClaim = z.strictObject({
  lineNo: z.number().int().min(1).max(100),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  status: z.enum(ORDER_RETURN_CLAIM_STATUSES),
  quantity: z.string(),
  submittedAt: z.string(),
  decidedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  warrantyMonths: z.number().int().min(WARRANTY_MONTHS_MIN).max(WARRANTY_MONTHS_MAX).nullable(),
  warrantyExpiresOn: z.string().nullable(),
  warrantyValidAtClaim: z.boolean().nullable(),
});
export type PublicOrderReturnClaim = z.infer<typeof zPublicOrderReturnClaim>;

// Zero-UUID public warranty line summary rendered on /-/customer#<token>.
export const zCustomerPortalPublicWarrantyLine = z.strictObject({
  lineNo: z.number().int().min(1).max(100),
  description: z.string(),
  quantity: z.string().nullable(),
  deliveredQuantity: z.string(),
  deliveredOn: z.string().nullable(),
  warrantyMonths: z.number().int().min(WARRANTY_MONTHS_MIN).max(WARRANTY_MONTHS_MAX).nullable(),
  warrantyExpiresOn: z.string().nullable(),
  warrantyStatus: z.enum(ORDER_WARRANTY_PUBLIC_STATUSES),
  hasOpenClaim: z.boolean(),
});
export type CustomerPortalPublicWarrantyLine = z.infer<typeof zCustomerPortalPublicWarrantyLine>;

// Public order page submission (POST /api/order/return-claim).
export const zOrderReturnClaimPublicSubmitInput = z.strictObject({
  token: z.string().regex(ORDER_RETURN_TOKEN_PATTERN),
  lineNo: z.number().int().min(1).max(100),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  quantity: zClaimQuantity,
  reason: zClaimReason,
  evidenceNote: zClaimEvidenceNote,
});
export type OrderReturnClaimPublicSubmitInput = z.infer<typeof zOrderReturnClaimPublicSubmitInput>;

// Customer Hub inline submission (POST /api/customer-portal/return-claim).
// Uses XOR-masked 32-hex targetRef (never raw UUIDs).
export const zCustomerPortalReturnClaimSubmitInput = z.strictObject({
  token: z.string().regex(ORDER_RETURN_TOKEN_PATTERN),
  targetRef: z.string().regex(ORDER_RETURN_TARGET_REF_PATTERN),
  lineNo: z.number().int().min(1).max(100),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  quantity: zClaimQuantity,
  reason: zClaimReason,
  evidenceNote: zClaimEvidenceNote,
});
export type CustomerPortalReturnClaimSubmitInput = z.infer<typeof zCustomerPortalReturnClaimSubmitInput>;

export const zOrderReturnClaimPublicSubmitResult = z.strictObject({
  status: z.enum(['submitted', 'already_open']),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  claimStatus: z.enum(ORDER_RETURN_CLAIM_STATUSES),
  lineNo: z.number().int().min(1).max(100),
  quantity: z.string(),
  submittedAt: z.string(),
  warrantyMonths: z.number().int().nullable(),
  warrantyExpiresOn: z.string().nullable(),
  warrantyValidAtClaim: z.boolean().nullable(),
});
export type OrderReturnClaimPublicSubmitResult = z.infer<typeof zOrderReturnClaimPublicSubmitResult>;

// Authenticated CRM returns/exchanges/warranty item.
export const zOrderReturnClaimItem = z.strictObject({
  id: zId,
  salesOrderId: zId,
  orderNumber: z.string(),
  orderDate: z.string(),
  orderCurrency: z.string(),
  lineNo: z.number().int().min(1).max(100),
  lineDescription: z.string(),
  lineUnit: z.string().nullable(),
  lineUnitPrice: z.string().nullable(),
  partyId: zId,
  partyName: z.string().nullable(),
  stockItemId: zId.nullable(),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  status: z.enum(ORDER_RETURN_CLAIM_STATUSES),
  quantity: z.string(),
  reason: z.string(),
  evidenceNote: z.string().nullable(),
  sourceChannel: z.enum(ORDER_RETURN_CLAIM_SOURCE_CHANNELS),
  warrantyMonths: z.number().int().nullable(),
  deliveredOn: z.string().nullable(),
  warrantyExpiresOn: z.string().nullable(),
  warrantyValidAtClaim: z.boolean().nullable(),
  resolutionNote: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedAt: z.string().nullable(),
  closedBy: zId.nullable(),
  closedAt: z.string().nullable(),
  replacementOrderId: zId.nullable(),
  replacementOrderNumber: z.string().nullable(),
  replacementOrderStatus: z.enum(['pending_confirmation', 'confirmed', 'cancelled']).nullable(),
  tainted: z.boolean(),
  erasedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  skuClaimCount30d: z.number().int().min(0),
  skuDefectSpike: z.boolean(),
});
export type OrderReturnClaimItem = z.infer<typeof zOrderReturnClaimItem>;

export const zOrderReturnSkuSpike = z.strictObject({
  stockItemId: zId.nullable(),
  label: z.string(),
  claimCount30d: z.number().int().min(1),
  openCount: z.number().int().min(0),
  isSpike: z.boolean(),
});
export type OrderReturnSkuSpike = z.infer<typeof zOrderReturnSkuSpike>;

export const zOrderReturnClaimSummary = z.strictObject({
  openCount: z.number().int().min(0),
  reviewingCount: z.number().int().min(0),
  approvedExchangeCount: z.number().int().min(0),
  approvedRefundPendingCount: z.number().int().min(0),
  warrantyRepairCount: z.number().int().min(0),
  closedCount: z.number().int().min(0),
  totalCount: z.number().int().min(0),
  spikeCount: z.number().int().min(0),
});
export type OrderReturnClaimSummary = z.infer<typeof zOrderReturnClaimSummary>;

export const zOrderReturnClaimListInput = z.strictObject({
  status: z.enum(['open', 'decided', 'closed', 'all', ...ORDER_RETURN_CLAIM_STATUSES]).default('all'),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES).optional(),
  salesOrderId: zId.optional(),
  partyId: zId.optional(),
  limit: z.number().int().min(1).max(ORDER_RETURN_CLAIM_LIST_LIMIT_MAX).default(50),
  offset: z.number().int().min(0).max(10_000).default(0),
});
export type OrderReturnClaimListInput = z.infer<typeof zOrderReturnClaimListInput>;

export const zOrderReturnClaimListResult = z.strictObject({
  items: z.array(zOrderReturnClaimItem),
  hasMore: z.boolean(),
  summary: zOrderReturnClaimSummary,
  skuSpikes: z.array(zOrderReturnSkuSpike).max(10),
});
export type OrderReturnClaimListResult = z.infer<typeof zOrderReturnClaimListResult>;

export const zOrderReturnClaimGetInput = z.strictObject({
  claimId: zId,
});
export type OrderReturnClaimGetInput = z.infer<typeof zOrderReturnClaimGetInput>;

// Internal human creation of a claim on a delivered sales order line (R1).
export const zOrderReturnClaimCreateInput = z.strictObject({
  salesOrderId: zId,
  lineNo: z.number().int().min(1).max(100),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  quantity: zClaimQuantity,
  reason: zClaimReason,
  evidenceNote: zClaimEvidenceNote,
});
export type OrderReturnClaimCreateInput = z.infer<typeof zOrderReturnClaimCreateInput>;

// Human decision on a claim (R1; NEVER auto-posts refunds to Finance ledger).
export const zOrderReturnClaimDecideInput = z.strictObject({
  claimId: zId,
  status: z.enum(ORDER_RETURN_CLAIM_DECISION_STATUSES),
  resolutionNote: zClaimResolutionNote,
});
export type OrderReturnClaimDecideInput = z.infer<typeof zOrderReturnClaimDecideInput>;

// Human close of a claim (R1).
export const zOrderReturnClaimCloseInput = z.strictObject({
  claimId: zId,
  resolutionNote: zClaimResolutionNote,
});
export type OrderReturnClaimCloseInput = z.infer<typeof zOrderReturnClaimCloseInput>;

// Human 1-click replacement Sales Order draft creation (R1, pending_confirmation only, zero Finance ledger posting).
export const zOrderReturnClaimCreateReplacementInput = z.strictObject({
  claimId: zId,
  idempotencyKey: z.uuid().optional(),
});
export type OrderReturnClaimCreateReplacementInput = z.infer<typeof zOrderReturnClaimCreateReplacementInput>;

export const zOrderReturnClaimReplacementCreated = z.strictObject({
  claim: zOrderReturnClaimItem,
  replacementOrderId: zId,
  replacementOrderNumber: z.string(),
  replacementOrderStatus: z.literal('pending_confirmation'),
});
export type OrderReturnClaimReplacementCreated = z.infer<typeof zOrderReturnClaimReplacementCreated>;

// Dy grounded R2 triage & empathetic reply proposal (100% deterministic fallback with AI off; never auto-sends or auto-refunds).
export const zOrderReturnClaimTriageDraftInput = z.strictObject({
  claimId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type OrderReturnClaimTriageDraftInput = z.infer<typeof zOrderReturnClaimTriageDraftInput>;

export const zOrderReturnClaimTriageDraftOutput = z.strictObject({
  ai: z.enum(ORDER_RETURN_CLAIM_AI_STATES),
  tainted: z.boolean(),
  warrantyState: z.enum(ORDER_WARRANTY_WAKE_STATES),
  warrantyExpiresOn: z.string().nullable(),
  skuClaimCount30d: z.number().int().min(0),
  skuDefectSpike: z.boolean(),
  recommendedAction: z.enum(ORDER_RETURN_CLAIM_DECISION_STATUSES),
  replyDraft: z.string(),
  checklist: z.array(z.string()).max(5),
  conversationId: zId.nullable(),
});
export type OrderReturnClaimTriageDraftOutput = z.infer<typeof zOrderReturnClaimTriageDraftOutput>;

// Zero-PII MCP read (`crm.mcp.order_return_claims`, tool `ludy_crm_order_return_claims`): ids, enums, counts, dates only.
export const zMcpOrderReturnClaimsInput = z.strictObject({
  bucket: z.enum(['open', 'decided', 'closed', 'all']).default('open'),
  limit: z.number().int().min(1).max(50).default(20),
});
export type McpOrderReturnClaimsInput = z.infer<typeof zMcpOrderReturnClaimsInput>;

export const zMcpOrderReturnClaimItem = z.strictObject({
  id: zId,
  salesOrderId: zId,
  lineNo: z.number().int().min(1).max(100),
  partyId: zId,
  stockItemId: zId.nullable(),
  claimType: z.enum(ORDER_RETURN_CLAIM_TYPES),
  status: z.enum(ORDER_RETURN_CLAIM_STATUSES),
  warrantyState: z.enum(ORDER_WARRANTY_WAKE_STATES),
  skuClaimCount30d: z.number().int().min(0),
  skuDefectSpike: z.boolean(),
  submittedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type McpOrderReturnClaimItem = z.infer<typeof zMcpOrderReturnClaimItem>;

export const zMcpOrderReturnClaimsResult = z.strictObject({
  items: z.array(zMcpOrderReturnClaimItem).max(50),
  tainted: z.literal(true),
});
export type McpOrderReturnClaimsResult = z.infer<typeof zMcpOrderReturnClaimsResult>;
