// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA follower broadcast contracts (#8182, owner decision 2026-12-12):
// - One message shape: plain text up to 2000 chars (no personalization placeholders), optional one image from the
//   Social media library, optional one button with a safe public https:// link.
// - Monthly VND cap defaults to 0.00 (nothing can be sent until owner explicitly raises the cap with fresh MFA).
// - Default 7-day cooldown per Zalo OA and 90-day active follower interaction window (excluding unfollows and opt-outs).
import { z } from 'zod';
import { hasNamePlaceholder } from './conversations.ts';
import { zId } from './schemas.ts';

export const ZALO_BROADCAST_BODY_MAX = 2000;
export const ZALO_BROADCAST_BUTTON_LABEL_MAX = 100;
const ZALO_BROADCAST_BUTTON_URL_MAX = 2000;
export const ZALO_BROADCAST_DEFAULT_RECENCY_DAYS = 90;
const ZALO_BROADCAST_MIN_RECENCY_DAYS = 1;
const ZALO_BROADCAST_MAX_RECENCY_DAYS = 365;
export const ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS = 7;
const ZALO_BROADCAST_MIN_COOLDOWN_DAYS = 1;
const ZALO_BROADCAST_MAX_COOLDOWN_DAYS = 90;
export const ZALO_BROADCAST_MAX_RECIPIENTS = 5000;

const zVndNonNegDecimal = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,2})?$/, 'non-negative VND decimal string');

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isSafeZaloBroadcastUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > ZALO_BROADCAST_BUTTON_URL_MAX) return false;
  if (/\s/.test(raw)) return false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || !host.includes('.')) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  if (host.startsWith('[') || IPV4_LITERAL.test(host)) return false;
  return true;
}

const zSafeHttpsUrl = z
  .string()
  .trim()
  .max(ZALO_BROADCAST_BUTTON_URL_MAX)
  .refine(isSafeZaloBroadcastUrl, 'buttonUrl must be a safe public https:// URL');

export const zZaloAudienceInput = z.strictObject({
  channelConnectionId: zId.optional().describe('Optional Zalo OA channel connection ID. Omit to list counts for every connected Zalo OA.'),
  broadcastId: zId.optional().describe('Optional saved draft broadcast ID to evaluate its exact live audience count and VND cost estimate.'),
  recencyDays: z
    .number()
    .int()
    .min(ZALO_BROADCAST_MIN_RECENCY_DAYS)
    .max(ZALO_BROADCAST_MAX_RECENCY_DAYS)
    .optional()
    .describe('Optional active interaction window in days (1 to 365, default 90).'),
});

export const zZaloBroadcastConfigSet = z.strictObject({
  channelConnectionId: zId,
  enabled: z.boolean(),
  unitCostVnd: zVndNonNegDecimal,
  monthlyCapVnd: zVndNonNegDecimal,
  cooldownDays: z.number().int().min(ZALO_BROADCAST_MIN_COOLDOWN_DAYS).max(ZALO_BROADCAST_MAX_COOLDOWN_DAYS).optional(),
  defaultRecencyDays: z.number().int().min(ZALO_BROADCAST_MIN_RECENCY_DAYS).max(ZALO_BROADCAST_MAX_RECENCY_DAYS).optional(),
});

const zZaloBroadcastDraftBase = z.strictObject({
  channelConnectionId: zId,
  body: z
    .string()
    .trim()
    .min(1)
    .max(ZALO_BROADCAST_BODY_MAX)
    .refine((v) => !hasNamePlaceholder(v), 'Broadcast message cannot contain personalization placeholders like {tên}'),
  mediaFileId: zId.nullable().optional().describe('Optional image file ID from the org Social media library.'),
  buttonLabel: z.string().trim().min(1).max(ZALO_BROADCAST_BUTTON_LABEL_MAX).nullable().optional(),
  buttonUrl: zSafeHttpsUrl.nullable().optional(),
  recencyDays: z.number().int().min(ZALO_BROADCAST_MIN_RECENCY_DAYS).max(ZALO_BROADCAST_MAX_RECENCY_DAYS).optional(),
});

function buttonPairValid(value: { buttonLabel?: string | null | undefined; buttonUrl?: string | null | undefined }): boolean {
  const hasLabel = value.buttonLabel !== undefined && value.buttonLabel !== null;
  const hasUrl = value.buttonUrl !== undefined && value.buttonUrl !== null;
  return hasLabel === hasUrl;
}

export const zMcpZaloBroadcastDraftSave = zZaloBroadcastDraftBase.refine(buttonPairValid, {
  message: 'buttonLabel and buttonUrl must either both be provided or both be omitted',
  path: ['buttonUrl'],
});

export const zZaloBroadcastDraftSave = zZaloBroadcastDraftBase
  .extend({
    broadcastId: zId.optional(),
  })
  .refine(buttonPairValid, {
    message: 'buttonLabel and buttonUrl must either both be provided or both be omitted',
    path: ['buttonUrl'],
  });

export const zZaloBroadcastSend = z.strictObject({
  broadcastId: zId,
  revision: z.number().int().min(1).describe('The exact draft revision reviewed before approving or sending.'),
});

export const zZaloBroadcastOptOutAdd = z.strictObject({
  conversationId: zId,
});

export const zZaloBroadcastOverviewInput = z.strictObject({
  channelConnectionId: zId.optional(),
  recencyDays: z.number().int().min(ZALO_BROADCAST_MIN_RECENCY_DAYS).max(ZALO_BROADCAST_MAX_RECENCY_DAYS).optional(),
});

export const zZaloBroadcastConfigView = z.strictObject({
  channelConnectionId: zId,
  displayName: z.string(),
  enabled: z.boolean(),
  unitCostVnd: z.string(),
  monthlyCapVnd: z.string(),
  spentThisMonthVnd: z.string(),
  remainingThisMonthVnd: z.string(),
  monthKey: z.string(),
  cooldownDays: z.number().int(),
  defaultRecencyDays: z.number().int(),
  lastSentAt: z.string().nullable(),
  nextAllowedAt: z.string().nullable(),
  cooldownActive: z.boolean(),
  eligibleCount: z.number().int().nonnegative(),
  optedOutCount: z.number().int().nonnegative(),
  countsByRecency: z.strictObject({
    days30: z.number().int().nonnegative(),
    days90: z.number().int().nonnegative(),
    days180: z.number().int().nonnegative(),
  }),
});
export type ZaloBroadcastConfigView = z.infer<typeof zZaloBroadcastConfigView>;

const zZaloBroadcastItemView = z.strictObject({
  id: zId,
  channelConnectionId: zId,
  channelDisplayName: z.string(),
  status: z.enum(['draft', 'queued', 'sending', 'sent', 'failed', 'unknown', 'cancelled']),
  body: z.string(),
  mediaFileId: zId.nullable(),
  mediaFilename: z.string().nullable(),
  buttonLabel: z.string().nullable(),
  buttonUrl: z.string().nullable(),
  recencyDays: z.number().int(),
  audienceCount: z.number().int().nonnegative(),
  unitCostVnd: z.string(),
  estimatedCostVnd: z.string(),
  origin: z.enum(['human', 'ai']),
  actorOrigin: z.enum(['ui', 'mcp']),
  tainted: z.boolean(),
  revision: z.number().int(),
  sentCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  sentAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ZaloBroadcastItemView = z.infer<typeof zZaloBroadcastItemView>;

const zZaloBroadcastMediaOption = z.strictObject({
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
});

export const zZaloBroadcastOverview = z.strictObject({
  accounts: z.array(zZaloBroadcastConfigView),
  broadcasts: z.array(zZaloBroadcastItemView),
  libraryImages: z.array(zZaloBroadcastMediaOption),
});
export type ZaloBroadcastOverview = z.infer<typeof zZaloBroadcastOverview>;

export const zZaloBroadcastDraftSaved = z.strictObject({
  broadcastId: zId,
  channelConnectionId: zId,
  revision: z.number().int(),
  recencyDays: z.number().int(),
  audienceCount: z.number().int().nonnegative(),
  unitCostVnd: z.string(),
  estimatedCostVnd: z.string(),
});
export type ZaloBroadcastDraftSaved = z.infer<typeof zZaloBroadcastDraftSaved>;

export const zZaloBroadcastSent = z.strictObject({
  broadcastId: zId,
  status: z.literal('queued'),
  audienceCount: z.number().int().nonnegative(),
  estimatedCostVnd: z.string(),
  monthKey: z.string(),
});
export type ZaloBroadcastSent = z.infer<typeof zZaloBroadcastSent>;
