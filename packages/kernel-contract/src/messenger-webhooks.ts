// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger Pillar 2 (#11757):
// Strict Zod schemas, DTO types, App Card sanitization helpers, and canonical HMAC payload serialization
// for Messenger Incoming Webhooks, Outgoing Webhooks, and Interactive App Cards.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const MESSENGER_MAX_INCOMING_WEBHOOKS = 20;
export const MESSENGER_MAX_OUTGOING_WEBHOOKS = 10;

export const MESSENGER_APP_CARD_STATUSES = ['info', 'success', 'warning', 'error'] as const;
export type MessengerAppCardStatus = (typeof MESSENGER_APP_CARD_STATUSES)[number];
export const zMessengerAppCardStatus = z.enum(MESSENGER_APP_CARD_STATUSES);

export const MESSENGER_APP_CARD_ACTION_STYLES = ['primary', 'secondary', 'danger'] as const;
export type MessengerAppCardActionStyle = (typeof MESSENGER_APP_CARD_ACTION_STYLES)[number];
export const zMessengerAppCardActionStyle = z.enum(MESSENGER_APP_CARD_ACTION_STYLES);

export const MESSENGER_APP_CARD_ACTION_TYPES = ['link', 'reply_prompt', 'create_approval_draft'] as const;
export type MessengerAppCardActionType = (typeof MESSENGER_APP_CARD_ACTION_TYPES)[number];
export const zMessengerAppCardActionType = z.enum(MESSENGER_APP_CARD_ACTION_TYPES);

// Strip ASCII control characters (except space/newline/tab) and zero-width BiDi overrides from untrusted webhook text.
export function sanitizeAppCardText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      continue;
    }
    out += value[i];
  }
  return out.trim();
}

export function isSafeAppCardUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname) return false;
    return true;
  } catch {
    return false;
  }
}

const zSafeText = (max: number) =>
  z
    .string()
    .transform((v) => sanitizeAppCardText(v))
    .refine((v) => v.length >= 1 && v.length <= max, {
      message: `Text must be between 1 and ${max} characters`,
    });

export const zMessengerAppCardField = z.strictObject({
  label: zSafeText(80),
  value: zSafeText(300),
});
export type MessengerAppCardField = z.infer<typeof zMessengerAppCardField>;

export const zMessengerAppCardAction = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    label: zSafeText(48),
    style: zMessengerAppCardActionStyle.default('secondary'),
    actionType: zMessengerAppCardActionType,
    url: z.string().trim().max(2048).optional(),
    promptText: zSafeText(400).optional(),
  })
  .superRefine((action, ctx) => {
    if (action.actionType === 'link') {
      if (!action.url || !isSafeAppCardUrl(action.url)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['url'],
          message: 'Link action requires a valid https:// URL without credentials',
        });
      }
    } else if (action.url !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['url'],
        message: 'url is only allowed for link actions',
      });
    }
    if (action.actionType === 'reply_prompt' && !action.promptText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['promptText'],
        message: 'reply_prompt action requires promptText',
      });
    }
  });
export type MessengerAppCardAction = z.infer<typeof zMessengerAppCardAction>;

export const zMessengerAppCard = z
  .strictObject({
    title: zSafeText(160),
    subtitle: zSafeText(240).optional(),
    status: zMessengerAppCardStatus.default('info'),
    statusLabel: zSafeText(40).optional(),
    fields: z.array(zMessengerAppCardField).max(10).default([]),
    actions: z.array(zMessengerAppCardAction).max(4).default([]),
    footer: zSafeText(160).optional(),
  })
  .refine((card) => new TextEncoder().encode(JSON.stringify(card)).byteLength <= 15_000, {
    message: 'App card serialized payload exceeds maximum size',
  });
export type MessengerAppCard = z.infer<typeof zMessengerAppCard>;

/**
 * Formats an App Card into a single-line plain-text summary for Vy (gm) channel context (never raw HTML, newlines, or URLs).
 */
export function summarizeAppCardForVy(appName: string | null, card: MessengerAppCard): string {
  const flat = (value: string) => sanitizeAppCardText(value.replace(/\s+/g, ' ')).trim();
  const parts: string[] = [];
  const prefix = appName ? `[App: ${flat(appName)}]` : '[App Card]';
  const statusTag = card.statusLabel ? `(${flat(card.statusLabel)})` : `(${card.status})`;
  parts.push(`${prefix} ${flat(card.title)} ${statusTag}`);
  if (card.subtitle) parts.push(flat(card.subtitle));
  for (const field of card.fields.slice(0, 6)) {
    parts.push(`${flat(field.label)}: ${flat(field.value)}`);
  }
  return parts.join(' | ').slice(0, 800);
}

// ---------------------------------------------------------------------------
// Incoming Webhooks (channel-scoped)
// ---------------------------------------------------------------------------

const zWebhookName = zSafeText(80);
const zWebhookDescription = z
  .string()
  .transform((v) => sanitizeAppCardText(v))
  .refine((v) => v.length <= 300, { message: 'Description must be at most 300 characters' });

export const zMessengerIncomingWebhookRecord = z.object({
  id: zId,
  channelId: zId,
  name: z.string(),
  description: z.string(),
  tokenHint: z.string(),
  enabled: z.boolean(),
  revokedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  messageCount: z.number().int().nonnegative(),
  previousExpiresAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MessengerIncomingWebhookRecord = z.infer<typeof zMessengerIncomingWebhookRecord>;

export const zMessengerIncomingWebhookListInput = z.strictObject({
  channelId: zId.optional(),
});
export type MessengerIncomingWebhookListInput = z.infer<typeof zMessengerIncomingWebhookListInput>;

export const zMessengerIncomingWebhookCreateInput = z.strictObject({
  channelId: zId,
  name: zWebhookName,
  description: zWebhookDescription.default(''),
});
export type MessengerIncomingWebhookCreateInput = z.infer<typeof zMessengerIncomingWebhookCreateInput>;

export const zMessengerIncomingWebhookCreateCommandInput = z.strictObject({
  id: zId,
  channelId: zId,
  name: zWebhookName,
  description: zWebhookDescription.default(''),
  hookKeySha256: z.string().regex(/^[0-9a-f]{64}$/),
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  tokenHint: z.string().regex(/^lmwh_[0-9a-f]{8}$/),
});
export type MessengerIncomingWebhookCreateCommandInput = z.infer<typeof zMessengerIncomingWebhookCreateCommandInput>;

export const zMessengerIncomingWebhookCreateResult = z.object({
  webhook: zMessengerIncomingWebhookRecord,
  hookKey: z.string(),
  hookPath: z.string(),
  token: z.string(),
});
export type MessengerIncomingWebhookCreateResult = z.infer<typeof zMessengerIncomingWebhookCreateResult>;

export const zMessengerIncomingWebhookRotateInput = z.strictObject({
  webhookId: zId,
});
export type MessengerIncomingWebhookRotateInput = z.infer<typeof zMessengerIncomingWebhookRotateInput>;

export const zMessengerIncomingWebhookRotateCommandInput = z.strictObject({
  webhookId: zId,
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  tokenHint: z.string().regex(/^lmwh_[0-9a-f]{8}$/),
});
export type MessengerIncomingWebhookRotateCommandInput = z.infer<typeof zMessengerIncomingWebhookRotateCommandInput>;

export const zMessengerIncomingWebhookRotateResult = z.object({
  webhook: zMessengerIncomingWebhookRecord,
  token: z.string(),
});
export type MessengerIncomingWebhookRotateResult = z.infer<typeof zMessengerIncomingWebhookRotateResult>;

export const zMessengerIncomingWebhookRevokeInput = z.strictObject({
  webhookId: zId,
});
export type MessengerIncomingWebhookRevokeInput = z.infer<typeof zMessengerIncomingWebhookRevokeInput>;

export const zMessengerIncomingWebhookTestInput = z.strictObject({
  webhookId: zId,
});
export type MessengerIncomingWebhookTestInput = z.infer<typeof zMessengerIncomingWebhookTestInput>;

export const zMessengerIncomingWebhookPayload = z
  .strictObject({
    text: z
      .string()
      .transform((v) => sanitizeAppCardText(v))
      .refine((v) => v.length >= 1 && v.length <= 4000, {
        message: 'text must be between 1 and 4000 characters',
      })
      .optional(),
    card: zMessengerAppCard.optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .refine((v) => v.text !== undefined || v.card !== undefined, {
    message: 'Payload must include text, card, or both',
  });
export type MessengerIncomingWebhookPayload = z.infer<typeof zMessengerIncomingWebhookPayload>;

// ---------------------------------------------------------------------------
// Outgoing Webhooks (HMAC-SHA256 signed, SSRF-guarded egress)
// ---------------------------------------------------------------------------

export const MESSENGER_OUTGOING_WEBHOOK_EVENT_TYPES = [
  'message.created',
  'message.card_posted',
  'channel.created',
] as const;
export type MessengerOutgoingWebhookEventType = (typeof MESSENGER_OUTGOING_WEBHOOK_EVENT_TYPES)[number];
export const zMessengerOutgoingWebhookEventType = z.enum(MESSENGER_OUTGOING_WEBHOOK_EVENT_TYPES);

export const MESSENGER_OUTGOING_DELIVERY_EVENT_TYPES = [
  ...MESSENGER_OUTGOING_WEBHOOK_EVENT_TYPES,
  'ping',
] as const;
export type MessengerOutgoingDeliveryEventType = (typeof MESSENGER_OUTGOING_DELIVERY_EVENT_TYPES)[number];
export const zMessengerOutgoingDeliveryEventType = z.enum(MESSENGER_OUTGOING_DELIVERY_EVENT_TYPES);

export const MESSENGER_OUTGOING_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'dropped'] as const;
export type MessengerOutgoingDeliveryStatus = (typeof MESSENGER_OUTGOING_DELIVERY_STATUSES)[number];
export const zMessengerOutgoingDeliveryStatus = z.enum(MESSENGER_OUTGOING_DELIVERY_STATUSES);

const zOutgoingEvents = z
  .array(zMessengerOutgoingWebhookEventType)
  .min(1)
  .max(MESSENGER_OUTGOING_WEBHOOK_EVENT_TYPES.length)
  .transform((events) => [...new Set(events)]);

export const zMessengerOutgoingWebhookRecord = z.object({
  id: zId,
  channelId: zId.nullable(),
  name: z.string(),
  url: z.string(),
  events: z.array(zMessengerOutgoingWebhookEventType),
  enabled: z.boolean(),
  secretHint: z.string(),
  previousExpiresAt: z.string().nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  failingSince: z.string().nullable(),
  pausedReason: z.enum(['failing']).nullable(),
  lastDeliveryAt: z.string().nullable(),
  lastStatus: z.enum(['sent', 'failed']).nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MessengerOutgoingWebhookRecord = z.infer<typeof zMessengerOutgoingWebhookRecord>;

export const zMessengerOutgoingWebhookListResult = z.object({
  items: z.array(zMessengerOutgoingWebhookRecord),
  brokerAvailable: z.boolean(),
});
export type MessengerOutgoingWebhookListResult = z.infer<typeof zMessengerOutgoingWebhookListResult>;

export const zMessengerOutgoingWebhookListInput = z.strictObject({
  channelId: zId.optional(),
});
export type MessengerOutgoingWebhookListInput = z.infer<typeof zMessengerOutgoingWebhookListInput>;

export const zMessengerOutgoingWebhookCreateInput = z.strictObject({
  channelId: zId.nullable().optional(),
  name: zWebhookName,
  url: z.string().trim().min(12).max(2048),
  events: zOutgoingEvents,
  enabled: z.boolean().default(true),
});
export type MessengerOutgoingWebhookCreateInput = z.infer<typeof zMessengerOutgoingWebhookCreateInput>;

export const zMessengerOutgoingWebhookCreateCommandInput = z.strictObject({
  id: zId,
  channelId: zId.nullable().optional(),
  name: zWebhookName,
  url: z.string().trim().min(12).max(2048),
  events: zOutgoingEvents,
  enabled: z.boolean().default(true),
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16384),
  secretHint: z.string().regex(/^whk_[0-9a-f]{8}$/),
});
export type MessengerOutgoingWebhookCreateCommandInput = z.infer<typeof zMessengerOutgoingWebhookCreateCommandInput>;

export const zMessengerOutgoingWebhookCreateResult = z.object({
  webhook: zMessengerOutgoingWebhookRecord,
  secret: z.string(),
});
export type MessengerOutgoingWebhookCreateResult = z.infer<typeof zMessengerOutgoingWebhookCreateResult>;

export const zMessengerOutgoingWebhookUpdateInput = z.strictObject({
  webhookId: zId,
  name: zWebhookName,
  url: z.string().trim().min(12).max(2048),
  events: zOutgoingEvents,
  enabled: z.boolean(),
});
export type MessengerOutgoingWebhookUpdateInput = z.infer<typeof zMessengerOutgoingWebhookUpdateInput>;

export const zMessengerOutgoingWebhookRotateInput = z.strictObject({
  webhookId: zId,
});
export type MessengerOutgoingWebhookRotateInput = z.infer<typeof zMessengerOutgoingWebhookRotateInput>;

export const zMessengerOutgoingWebhookRotateCommandInput = z.strictObject({
  webhookId: zId,
  keyId: z.string().min(1).max(128),
  secretEnvelope: z.string().min(16).max(16384),
  secretHint: z.string().regex(/^whk_[0-9a-f]{8}$/),
});
export type MessengerOutgoingWebhookRotateCommandInput = z.infer<typeof zMessengerOutgoingWebhookRotateCommandInput>;

export const zMessengerOutgoingWebhookRotateResult = z.object({
  webhook: zMessengerOutgoingWebhookRecord,
  secret: z.string(),
});
export type MessengerOutgoingWebhookRotateResult = z.infer<typeof zMessengerOutgoingWebhookRotateResult>;

export const zMessengerOutgoingWebhookDeleteInput = z.strictObject({
  webhookId: zId,
});
export type MessengerOutgoingWebhookDeleteInput = z.infer<typeof zMessengerOutgoingWebhookDeleteInput>;

export const zMessengerOutgoingWebhookPingInput = z.strictObject({
  webhookId: zId,
});
export type MessengerOutgoingWebhookPingInput = z.infer<typeof zMessengerOutgoingWebhookPingInput>;

export const zMessengerOutgoingWebhookPingResult = z.object({
  deliveryId: zId,
  eventType: z.literal('ping'),
  status: z.literal('queued'),
  createdAt: z.string(),
});
export type MessengerOutgoingWebhookPingResult = z.infer<typeof zMessengerOutgoingWebhookPingResult>;

export const zMessengerOutgoingWebhookDeliveriesInput = z.strictObject({
  webhookId: zId.optional(),
  status: zMessengerOutgoingDeliveryStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type MessengerOutgoingWebhookDeliveriesInput = z.infer<typeof zMessengerOutgoingWebhookDeliveriesInput>;

export const zMessengerOutgoingWebhookDeliveryRecord = z.object({
  id: zId,
  webhookId: zId,
  channelId: zId.nullable(),
  messageId: zId.nullable(),
  eventType: zMessengerOutgoingDeliveryEventType,
  status: zMessengerOutgoingDeliveryStatus,
  attempts: z.number().int().nonnegative(),
  lastCode: z.number().int().min(100).max(599).nullable(),
  handedAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  createdAt: z.string(),
});
export type MessengerOutgoingWebhookDeliveryRecord = z.infer<typeof zMessengerOutgoingWebhookDeliveryRecord>;

// Worker delivery internal schemas & canonical HMAC body serializer
export const zMessengerHookEventRef = z.strictObject({
  id: zId,
});
export const zMessengerHookTargetRef = z.strictObject({
  webhookId: zId,
});
export const zMessengerHookRecordInput = z.strictObject({
  id: zId,
  outcome: z.enum(['sent', 'retry', 'failed', 'expired', 'dropped']),
  code: z.number().int().min(100).max(599).optional(),
});

export interface MessengerWebhookSealedCredential {
  keyId: string;
  secretEnvelope: string;
  secretHint: string;
}

export const zMessengerWebhookPayload = z.strictObject({
  eventId: zId,
  eventType: zMessengerOutgoingDeliveryEventType,
  occurredAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/),
  orgId: zId,
  status: z.string().min(1).max(32),
  channelId: zId.optional(),
  messageId: zId.optional(),
  senderKind: z.enum(['user', 'vy', 'system', 'app']).optional(),
  appName: z.string().min(1).max(80).optional(),
  hasCard: z.boolean().optional(),
});
export type MessengerWebhookPayload = z.infer<typeof zMessengerWebhookPayload>;

export interface MessengerHookDeliveryRow {
  id: string;
  webhookId: string;
  channelId: string | null;
  messageId: string | null;
  eventType: MessengerOutgoingDeliveryEventType;
  status: MessengerOutgoingDeliveryStatus;
  payload: MessengerWebhookPayload | null;
}

export interface MessengerHookTargetRow {
  id: string;
  url: string;
  sealed: { keyId: string; envelope: string };
  previous: { keyId: string; envelope: string } | null;
}

export function messengerWebhookBody(payload: MessengerWebhookPayload): string {
  const checked = zMessengerWebhookPayload.parse(payload);
  return JSON.stringify({
    eventId: checked.eventId,
    eventType: checked.eventType,
    occurredAt: checked.occurredAt,
    orgId: checked.orgId,
    status: checked.status,
    ...(checked.channelId !== undefined ? { channelId: checked.channelId } : {}),
    ...(checked.messageId !== undefined ? { messageId: checked.messageId } : {}),
    ...(checked.senderKind !== undefined ? { senderKind: checked.senderKind } : {}),
    ...(checked.appName !== undefined ? { appName: checked.appName } : {}),
    ...(checked.hasCard !== undefined ? { hasCard: checked.hasCard } : {}),
  });
}
