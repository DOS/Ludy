// SPDX-License-Identifier: AGPL-3.0-only
// Restock waitlist for sold-out mini-catalog items (#12849, Wave I5):
// - Opted-in waiting contacts linked strictly to canonical `ludy_kernel.party` (zero PII columns on waitlist table).
// - Zero-PII wake event `engage.catalog_restocked` emitted directly on restock (ids and date only; no plain count).
// - Zero-PII MCP & wake reads (`crm.mcp.restock_waitlist`, `crm.wake.restock_waitlist`) pinned to owner/admin.
// - Grounded "Hàng đã về" notice drafting (Dy AI metered + deterministic AI-off fallback) and R2 human-approved email send.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const RESTOCK_WAITLIST_STATUSES = ['waiting', 'notified', 'cancelled', 'erased'] as const;
export type RestockWaitlistStatus = (typeof RESTOCK_WAITLIST_STATUSES)[number];

export const SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT = 'social.catalog_item.restocked' as const;
export const CATALOG_RESTOCKED_WAKE_TYPE = 'engage.catalog_restocked' as const;
export const RESTOCK_WAITLIST_MAIL_SOURCE = 'crm.restock_waitlist.send_notice' as const;

export const RESTOCK_WAITLIST_AI_STATES = ['ok', 'off', 'paused', 'budget', 'busy', 'refused', 'failed'] as const;
export type RestockWaitlistAiState = (typeof RESTOCK_WAITLIST_AI_STATES)[number];

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) => z.string().trim().min(min).max(max).refine(noNul, 'NUL character');

export const zRestockWaitlistStatus = z.enum(RESTOCK_WAITLIST_STATUSES);

export const zRestockWaitlistItem = z.strictObject({
  id: zId,
  pageId: zId,
  catalogItemId: zId,
  partyId: zId,
  partyName: z.string(),
  partyEmail: z.string().nullable(),
  partyPhone: z.string().nullable(),
  partyErased: z.boolean(),
  status: zRestockWaitlistStatus,
  consentVersion: z.string(),
  consentedAt: z.string(),
  notifiedAt: z.string().nullable(),
  notifiedBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  itemTitle: z.string().nullable(),
  pageSlug: z.string().nullable(),
  pageTitle: z.string().nullable(),
  effectivePrice: z.string().nullable(),
  unitPrice: z.string().nullable(),
  currency: z.string().nullable(),
  soldOut: z.boolean().nullable(),
});
export type RestockWaitlistItem = z.infer<typeof zRestockWaitlistItem>;

export const RESTOCK_WAITLIST_LIST_OFFSET_MAX = 10_000;

export const zRestockWaitlistListInput = z.strictObject({
  pageId: zId.optional(),
  catalogItemId: zId.optional(),
  status: zRestockWaitlistStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(RESTOCK_WAITLIST_LIST_OFFSET_MAX).default(0),
});
export type RestockWaitlistListInput = z.infer<typeof zRestockWaitlistListInput>;

export const zRestockWaitlistListResult = z.strictObject({
  items: z.array(zRestockWaitlistItem),
  waitingCount: z.number().int().min(0),
  hasMore: z.boolean(),
});
export type RestockWaitlistListResult = z.infer<typeof zRestockWaitlistListResult>;

export const zRestockWaitlistSendNoticeInput = z.strictObject({
  waitlistId: zId,
  subject: zSafeText(1, 160).optional(),
  bodyText: zSafeText(1, 1200).optional(),
});
export type RestockWaitlistSendNoticeInput = z.infer<typeof zRestockWaitlistSendNoticeInput>;

export const zRestockWaitlistSendNoticeResult = z.strictObject({
  waitlistId: zId,
  status: zRestockWaitlistStatus,
  mailId: zId,
  notifiedAt: z.string(),
});
export type RestockWaitlistSendNoticeResult = z.infer<typeof zRestockWaitlistSendNoticeResult>;

export const zRestockWaitlistCancelInput = z.strictObject({
  waitlistId: zId,
});
export type RestockWaitlistCancelInput = z.infer<typeof zRestockWaitlistCancelInput>;

export const zRestockWaitlistCancelResult = z.strictObject({
  waitlistId: zId,
  status: zRestockWaitlistStatus,
});
export type RestockWaitlistCancelResult = z.infer<typeof zRestockWaitlistCancelResult>;

export const zRestockWaitlistDraftNoticeInput = z.strictObject({
  waitlistId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type RestockWaitlistDraftNoticeInput = z.infer<typeof zRestockWaitlistDraftNoticeInput>;

export const zRestockWaitlistDraftNoticeContent = z.strictObject({
  subject: zSafeText(1, 160),
  bodyText: zSafeText(1, 1200),
  tainted: z.literal(true),
});
export type RestockWaitlistDraftNoticeContent = z.infer<typeof zRestockWaitlistDraftNoticeContent>;

export const zRestockWaitlistDraftNoticeResult = z.strictObject({
  state: z.enum(RESTOCK_WAITLIST_AI_STATES),
  draft: zRestockWaitlistDraftNoticeContent.nullable(),
  fallbackSubject: z.string(),
  fallbackBodyText: z.string(),
});
export type RestockWaitlistDraftNoticeResult = z.infer<typeof zRestockWaitlistDraftNoticeResult>;

// Zero-PII MCP read input & output (`crm.mcp.restock_waitlist`): ids, status, counts, and dates only (never name/email/phone).
export const zMcpRestockWaitlistInput = z.strictObject({
  pageId: zId.optional(),
  catalogItemId: zId.optional(),
  status: z.enum(['waiting', 'notified', 'cancelled']).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type McpRestockWaitlistInput = z.infer<typeof zMcpRestockWaitlistInput>;

export const zRestockWaitlistMcpItem = z.strictObject({
  waitlistId: zId,
  pageId: zId,
  catalogItemId: zId,
  partyId: zId,
  status: zRestockWaitlistStatus,
  hasEmail: z.boolean(),
  consentedOn: z.string(),
  notifiedOn: z.string().nullable(),
});
export type RestockWaitlistMcpItem = z.infer<typeof zRestockWaitlistMcpItem>;

export const zRestockWaitlistMcpSummary = z.strictObject({
  pageId: zId,
  catalogItemId: zId,
  waitingCount: z.number().int().min(0),
  notifiedCount: z.number().int().min(0),
  emailableWaitingCount: z.number().int().min(0),
});
export type RestockWaitlistMcpSummary = z.infer<typeof zRestockWaitlistMcpSummary>;

export const zRestockWaitlistMcpResult = z.strictObject({
  items: z.array(zRestockWaitlistMcpItem),
  byCatalogItem: z.array(zRestockWaitlistMcpSummary),
});
export type RestockWaitlistMcpResult = z.infer<typeof zRestockWaitlistMcpResult>;

// Zero-PII wake read output (`crm.wake.restock_waitlist`): ids, counts, and dates only.
export const zRestockWaitlistWakeResult = z.strictObject({
  items: z.array(
    z.strictObject({
      pageId: zId,
      catalogItemId: zId,
      waitingCount: z.number().int().min(0),
      emailableWaitingCount: z.number().int().min(0),
      waitingIds: z.array(zId),
      oldestWaitingOn: z.string().nullable(),
    }),
  ),
});
export type RestockWaitlistWakeResult = z.infer<typeof zRestockWaitlistWakeResult>;
