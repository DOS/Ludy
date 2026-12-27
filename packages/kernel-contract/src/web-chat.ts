// SPDX-License-Identifier: AGPL-3.0-only
// Website live chat widget (web_chat) contracts (#12307, Wave E5): shared constants,
// strict allowed-origin normalization, and Zod schemas for widget configuration and
// visitor message ingestion into Hop thu (Inbox).
import { z } from 'zod';
import { ATTRIBUTION_CLICK_ID_KINDS } from './crm-attribution.ts';
import { zId } from './schemas.ts';

export const WEB_CHAT_PROVIDER = 'web_chat';
export const WEB_CHAT_WIDGET_KEY = /^wc_[a-f0-9]{32}$/;
export const WEB_CHAT_WIDGET_HEADER = 'x-ludy-web-chat-widget';
export const WEB_CHAT_TOKEN_HEADER = 'x-ludy-web-chat-token';

export const WEB_CHAT_ACCENTS = ['blue', 'emerald', 'amber', 'rose', 'slate'] as const;
export type WebChatAccent = (typeof WEB_CHAT_ACCENTS)[number];

export const WEB_CHAT_LOCALES = ['vi', 'en'] as const;
export type WebChatLocale = (typeof WEB_CHAT_LOCALES)[number];

export const WEB_CHAT_SOURCE_KINDS = ['bio_page', 'landing_page', 'external'] as const;
export type WebChatSourceKind = (typeof WEB_CHAT_SOURCE_KINDS)[number];

export const WEB_CHAT_SESSION_STATUSES = ['active', 'closed', 'expired'] as const;
export type WebChatSessionStatus = (typeof WEB_CHAT_SESSION_STATUSES)[number];

export const WEB_CHAT_ALLOWED_ORIGINS_MAX = 20;
export const WEB_CHAT_MESSAGE_MAX = 2_000;
export const WEB_CHAT_TITLE_MAX = 80;
export const WEB_CHAT_GREETING_MAX = 300;
export const WEB_CHAT_OFFLINE_MESSAGE_MAX = 300;
export const WEB_CHAT_CONSENT_VERSION = '2026-12-24-v1';
export const WEB_CHAT_CONSENT_LINE_VI =
  'Tôi đồng ý chia sẻ thông tin liên hệ để cửa hàng phản hồi yêu cầu tư vấn của tôi theo Nghị định 13/2023/NĐ-CP.';
export const WEB_CHAT_CONSENT_LINE_EN =
  'I agree to share my contact details so the business can respond to my inquiry.';

export const WEB_CHAT_DEFAULT_TITLE = 'Trò chuyện với chúng tôi';
export const WEB_CHAT_DEFAULT_GREETING = 'Xin chào! Chúng tôi có thể giúp gì cho bạn?';
export const WEB_CHAT_DEFAULT_OFFLINE_MESSAGE =
  'Hiện chúng tôi đang ngoài giờ làm việc. Hãy để lại tin nhắn, chúng tôi sẽ phản hồi sớm nhất.';

const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/**
 * Normalizes a single allowed embed origin to exact `<scheme>://<host>[:<port>]`.
 * Accepts `https:` origins and loopback `http:` origins for local development; rejects
 * wildcards, paths, query strings, hashes, and embedded credentials.
 */
export function normalizeWebChatOrigin(raw: string): string | null {
  const entry = raw.trim();
  if (entry.length === 0 || entry.length > 255 || entry.includes('*')) return null;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  if (url.origin === 'null') return null;
  const normalized = url.origin.toLowerCase();
  if (entry.replace(/\/$/, '').toLowerCase() !== normalized) return null;
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname.toLowerCase()))) {
    return null;
  }
  return normalized;
}

const noNul = (value: string) => !value.includes('\u0000');
const zSafeText = (min: number, max: number) =>
  z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().min(min).max(max))
    .refine(noNul, 'invalid text');

export const zWebChatWidgetView = z.strictObject({
  id: zId.nullable(),
  widgetKey: z.string().regex(WEB_CHAT_WIDGET_KEY).nullable(),
  enabled: z.boolean(),
  showOnBioPage: z.boolean(),
  showOnLandingPages: z.boolean(),
  title: z.string(),
  greeting: z.string(),
  offlineMessage: z.string(),
  accent: z.enum(WEB_CHAT_ACCENTS),
  locale: z.enum(WEB_CHAT_LOCALES),
  requireContactInfo: z.boolean(),
  allowedOrigins: z.array(z.string()),
  embedOrigin: z.string().nullable().optional(),
  updatedAt: z.string().nullable(),
});
export type WebChatWidgetView = z.infer<typeof zWebChatWidgetView>;

export const zWebChatWidgetSave = z.strictObject({
  enabled: z.boolean(),
  showOnBioPage: z.boolean().optional(),
  showOnLandingPages: z.boolean().optional(),
  title: zSafeText(1, WEB_CHAT_TITLE_MAX).optional(),
  greeting: zSafeText(1, WEB_CHAT_GREETING_MAX).optional(),
  offlineMessage: zSafeText(1, WEB_CHAT_OFFLINE_MESSAGE_MAX).optional(),
  accent: z.enum(WEB_CHAT_ACCENTS).optional(),
  locale: z.enum(WEB_CHAT_LOCALES).optional(),
  requireContactInfo: z.boolean().optional(),
  allowedOrigins: z.array(z.string().trim().min(1).max(255)).max(WEB_CHAT_ALLOWED_ORIGINS_MAX).optional(),
});
export type WebChatWidgetSave = z.infer<typeof zWebChatWidgetSave>;

export const zWebChatWidgetRotateKey = z.strictObject({});
export type WebChatWidgetRotateKey = z.infer<typeof zWebChatWidgetRotateKey>;

export const zConversationWebChatIngest = z.strictObject({
  widgetId: zId,
  sessionId: zId,
  clientMessageId: zId,
  sourceKind: z.enum(WEB_CHAT_SOURCE_KINDS),
  sourceSlug: z.string().trim().min(1).max(80).nullable().optional(),
  originHost: z.string().trim().min(1).max(253).nullable().optional(),
  message: zSafeText(1, WEB_CHAT_MESSAGE_MAX),
  visitorName: zSafeText(1, 100).nullable().optional(),
  visitorEmail: zSafeText(1, 254).nullable().optional(),
  visitorPhone: zSafeText(6, 30).nullable().optional(),
  consentVersion: z.string().trim().min(1).max(64).nullable().optional(),
  sentAt: z.iso.datetime(),
  utmSource: z.string().trim().min(1).max(120).nullable().optional(),
  utmMedium: z.string().trim().min(1).max(120).nullable().optional(),
  utmCampaign: z.string().trim().min(1).max(120).nullable().optional(),
  utmContent: z.string().trim().min(1).max(120).nullable().optional(),
  referrerHost: z.string().trim().min(1).max(253).nullable().optional(),
  clickId: z.string().trim().min(1).max(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
});
export type ConversationWebChatIngest = z.infer<typeof zConversationWebChatIngest>;
