// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): HR chat notifications (Telegram Bot & Slack Incoming Webhook)
// with CredentialBroker sealing, worker-only target reads, PDPL link-only deliveries, and /hr/my self-service opt-in.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_CHAT_PROVIDER = 'hr-chat';

export const HR_CHAT_CHANNEL_KINDS = ['telegram', 'slack'] as const;
export type HrChatChannelKind = (typeof HR_CHAT_CHANNEL_KINDS)[number];
export const zHrChatChannelKind = z.enum(HR_CHAT_CHANNEL_KINDS);

export const HR_CHAT_DELIVERY_STATUSES = ['queued', 'sending', 'sent', 'failed', 'skipped', 'ambiguous'] as const;
export type HrChatDeliveryStatus = (typeof HR_CHAT_DELIVERY_STATUSES)[number];
export const zHrChatDeliveryStatus = z.enum(HR_CHAT_DELIVERY_STATUSES);

export const HR_CHAT_CHANNELS_MAX = 10;
export const HR_CHAT_LABEL_MAX = 80;

export const zHrChatChannel = z.strictObject({
  id: zId,
  kind: zHrChatChannelKind,
  label: z.string(),
  enabled: z.boolean(),
  savedBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrChatChannel = z.infer<typeof zHrChatChannel>;

export const zHrChatDeliveryView = z.strictObject({
  id: zId,
  channelId: zId,
  kind: z.string(),
  status: zHrChatDeliveryStatus,
  attempts: z.number().int().min(0),
  httpStatus: z.number().int().nullable(),
  lastErrorCode: z.string().nullable(),
  createdAt: z.string(),
  sentAt: z.string().nullable(),
});
export type HrChatDeliveryView = z.infer<typeof zHrChatDeliveryView>;

export const zHrChatChannelListResult = z.strictObject({
  channels: z.array(zHrChatChannel),
  deliveries: z.array(zHrChatDeliveryView),
});
export type HrChatChannelListResult = z.infer<typeof zHrChatChannelListResult>;

export const zHrChatSaveTelegram = z.strictObject({
  kind: z.literal('telegram'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  botToken: z.string().trim().min(10).max(200),
  chatId: z.string().trim().min(1).max(64),
});
export type HrChatSaveTelegram = z.infer<typeof zHrChatSaveTelegram>;

export const zHrChatSaveSlack = z.strictObject({
  kind: z.literal('slack'),
  label: z.string().trim().min(1).max(HR_CHAT_LABEL_MAX),
  webhookUrl: z.string().trim().min(10).max(1200),
});
export type HrChatSaveSlack = z.infer<typeof zHrChatSaveSlack>;

export const zHrChatSaveInput = z.discriminatedUnion('kind', [
  zHrChatSaveTelegram,
  zHrChatSaveSlack,
]);
export type HrChatSaveInput = z.infer<typeof zHrChatSaveInput>;

export const zHrChatChannelToggle = z.strictObject({
  channelId: zId,
  enabled: z.boolean(),
});
export type HrChatChannelToggle = z.infer<typeof zHrChatChannelToggle>;

export const zHrChatChannelRemove = z.strictObject({
  channelId: zId,
});
export type HrChatChannelRemove = z.infer<typeof zHrChatChannelRemove>;

export const zHrChatTestInput = z.strictObject({
  channelId: zId,
});
export type HrChatTestInput = z.infer<typeof zHrChatTestInput>;

export const zHrChatTestResult = z.strictObject({
  ok: z.boolean(),
  deliveryId: zId.nullable(),
  status: zHrChatDeliveryStatus.nullable(),
  message: z.string(),
});
export type HrChatTestResult = z.infer<typeof zHrChatTestResult>;

export const zHrSelfChatChannelOption = z.strictObject({
  id: zId,
  label: z.string(),
  kind: z.literal('telegram'),
});
export type HrSelfChatChannelOption = z.infer<typeof zHrSelfChatChannelOption>;

export const zHrSelfChatLinkView = z.strictObject({
  id: zId,
  channelId: zId,
  kind: z.literal('telegram'),
  externalChatId: z.string(),
  consentGivenAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type HrSelfChatLinkView = z.infer<typeof zHrSelfChatLinkView>;

export const zHrSelfChatLinkState = z.strictObject({
  linkedEmployee: z.boolean(),
  channels: z.array(zHrSelfChatChannelOption),
  activeLink: zHrSelfChatLinkView.nullable(),
});
export type HrSelfChatLinkState = z.infer<typeof zHrSelfChatLinkState>;

export const zHrSelfChatLinkSave = z.strictObject({
  channelId: zId,
  externalChatId: z.string().trim().regex(/^-?\d{5,32}$/),
  consentAccepted: z.literal(true),
});
export type HrSelfChatLinkSave = z.infer<typeof zHrSelfChatLinkSave>;

export const zHrSelfChatLinkRevoke = z.strictObject({
  channelId: zId.optional(),
});
export type HrSelfChatLinkRevoke = z.infer<typeof zHrSelfChatLinkRevoke>;
