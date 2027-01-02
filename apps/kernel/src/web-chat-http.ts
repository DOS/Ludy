// SPDX-License-Identifier: AGPL-3.0-only
// Public HTTP edge for the website live chat widget (web_chat, #12307, Wave E5).
// Every top-level definer caller invokes publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey)
// directly before running any control-plane SQL definer, enforcing org_app_on('social') + billing entitlement -> opaque 404.
// Strict CORS checks exact per-widget allowed_origins (+ deployment public origin), never wildcard with credentials.
// Visitor session tokens are opaque 256-bit secrets sent strictly via X-Ludy-Web-Chat-Token header and stored only as SHA-256.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  WEB_CHAT_CONSENT_LINE_EN,
  WEB_CHAT_CONSENT_LINE_VI,
  WEB_CHAT_CONSENT_VERSION,
  WEB_CHAT_MESSAGE_MAX,
  WEB_CHAT_SOURCE_KINDS,
  WEB_CHAT_WIDGET_HEADER,
  WEB_CHAT_WIDGET_KEY,
  WEB_CHAT_TOKEN_HEADER,
  mergePublicUtm,
  normalizeWebChatOrigin,
  sanitizePublicUtmPayload,
  serializePublicUtmGuc,
  zPublicUtmInputShape,
  type PublicUtmFields,
  type WebChatAccent,
  type WebChatLocale,
  type WebChatSourceKind,
} from '@ludy/kernel-contract';
import { DomainError, sha256Hex, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';

export const WEB_CHAT_SCRIPT_PER_MINUTE = 120;
export const WEB_CHAT_CONFIG_PER_MINUTE = 60;
export const WEB_CHAT_SESSION_PER_MINUTE = 15;
export const WEB_CHAT_SESSION_PER_WIDGET_PER_MINUTE = 60;
export const WEB_CHAT_MESSAGE_PER_MINUTE = 30;
export const WEB_CHAT_MESSAGE_PER_SESSION_PER_MINUTE = 20;
export const WEB_CHAT_POLL_PER_MINUTE = 120;
export const WEB_CHAT_READ_PER_MINUTE = 60;

export const WEB_CHAT_SESSION_BODY_MAX = 4096;
export const WEB_CHAT_MESSAGE_BODY_MAX = 8192;
export const WEB_CHAT_READ_BODY_MAX = 2048;
export const WEB_CHAT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const VISITOR_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const SOURCE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,78}[a-z0-9]$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const PHONE_RE = /^\+?[0-9 ().-]{6,30}$/;

const noNul = (value: string) => !value.includes('\u0000');
const zCleanOptional = (max: number) =>
  z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().max(max))
    .refine(noNul, 'invalid text')
    .optional();

const zSessionCreateBody = z.strictObject({
  sourceKind: z.enum(WEB_CHAT_SOURCE_KINDS).default('external'),
  sourceSlug: zCleanOptional(80),
});

const zMessageSendBody = z.strictObject({
  message: z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().min(1).max(WEB_CHAT_MESSAGE_MAX))
    .refine(noNul, 'invalid text'),
  visitorName: zCleanOptional(100),
  visitorEmail: zCleanOptional(254),
  visitorPhone: zCleanOptional(30),
  consent: z.boolean().optional(),
  consentVersion: z.string().trim().max(64).optional(),
  ...zPublicUtmInputShape,
});

const zMarkReadBody = z.strictObject({
  readSeq: z.number().int().min(0).max(1_000_000_000),
});

export interface WebChatPublicConfigInternal {
  widgetKey: string;
  title: string;
  greeting: string;
  offlineMessage: string;
  accent: WebChatAccent;
  locale: WebChatLocale;
  requireContactInfo: boolean;
  allowedOrigins: string[];
  orgName: string;
  online: boolean;
}

export interface WebChatPublicConfigResponse {
  widgetKey: string;
  title: string;
  greeting: string;
  offlineMessage: string;
  accent: WebChatAccent;
  locale: WebChatLocale;
  requireContactInfo: boolean;
  orgName: string;
  online: boolean;
  consentVersion: string;
  consentLine: string;
}

export interface WebChatPolledAttachment {
  id: string;
  mediaKind: 'image' | 'audio' | 'video' | 'file';
  fileName: string | null;
  contentType: string;
  sizeBytes: number;
}

export interface WebChatPolledMessage {
  seq: number;
  direction: 'in' | 'out';
  body: string;
  sentAt: string;
  deliveryState: string;
  clientMessageId?: string | null;
  attachments?: WebChatPolledAttachment[];
}

export interface WebChatAttachmentMeta {
  id: string;
  mediaKind: 'image' | 'audio' | 'video' | 'file';
  contentType: string;
  fileName: string | null;
  sizeBytes: number;
  sha256: string;
  generation: string;
  storageKey: string;
}

export interface WebChatMessagesPollResponse {
  status: string;
  visitorReadSeq: number;
  hasMore: boolean;
  messages: WebChatPolledMessage[];
}

export function isValidWebChatWidgetKey(value: string | undefined | null): value is string {
  return typeof value === 'string' && WEB_CHAT_WIDGET_KEY.test(value);
}

export function isValidWebChatToken(value: string | undefined | null): value is string {
  return typeof value === 'string' && VISITOR_TOKEN_RE.test(value);
}

export function toPublicConfigResponse(cfg: WebChatPublicConfigInternal): WebChatPublicConfigResponse {
  return {
    widgetKey: cfg.widgetKey,
    title: cfg.title,
    greeting: cfg.greeting,
    offlineMessage: cfg.offlineMessage,
    accent: cfg.accent,
    locale: cfg.locale,
    requireContactInfo: cfg.requireContactInfo,
    orgName: cfg.orgName,
    online: cfg.online,
    consentVersion: WEB_CHAT_CONSENT_VERSION,
    consentLine: cfg.locale === 'en' ? WEB_CHAT_CONSENT_LINE_EN : WEB_CHAT_CONSENT_LINE_VI,
  };
}

/**
 * Evaluates explicit-origin CORS for a widget request.
 * Never returns `*` and never enables credentials; allows only exact matches against the widget's
 * configured `allowedOrigins`, the deployment's `PUBLIC_URL` origin, or the request's own origin.
 */
export function resolveWebChatCors(
  requestOrigin: string | undefined,
  allowedOrigins: readonly string[],
  publicOrigin: string | null,
  selfOrigin: string | null,
): { allowed: boolean; corsOrigin: string | null; originHost: string | null } {
  if (!requestOrigin) {
    return { allowed: true, corsOrigin: null, originHost: null };
  }
  const normalized = normalizeWebChatOrigin(requestOrigin);
  if (!normalized) {
    return { allowed: false, corsOrigin: null, originHost: null };
  }
  const permitted = new Set<string>();
  for (const item of allowedOrigins) {
    const n = normalizeWebChatOrigin(item);
    if (n) permitted.add(n);
  }
  if (publicOrigin) {
    const n = normalizeWebChatOrigin(publicOrigin);
    if (n) permitted.add(n);
  }
  if (selfOrigin) {
    const n = normalizeWebChatOrigin(selfOrigin);
    if (n) permitted.add(n);
  }
  if (!permitted.has(normalized)) {
    return { allowed: false, corsOrigin: null, originHost: null };
  }
  let host: string | null = null;
  try {
    const h = new URL(normalized).hostname.toLowerCase();
    if (h && h.length <= 253 && HOSTNAME_RE.test(h)) host = h;
  } catch {
    host = null;
  }
  return { allowed: true, corsOrigin: normalized, originHost: host };
}

export function webChatCorsHeaders(corsOrigin: string | null, methods = 'GET, POST, OPTIONS'): Record<string, string> {
  const base: Record<string, string> = {
    vary: 'Origin',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-robots-tag': 'noindex',
  };
  if (corsOrigin) {
    base['access-control-allow-origin'] = corsOrigin;
    base['access-control-allow-methods'] = methods;
    base['access-control-allow-headers'] = `content-type, ${WEB_CHAT_WIDGET_HEADER}, ${WEB_CHAT_TOKEN_HEADER}`;
    base['access-control-max-age'] = '600';
  }
  return base;
}

export async function webChatPublicConfig(
  runtime: Runtime,
  widgetKey: string,
): Promise<WebChatPublicConfigInternal | null> {
  if (!isValidWebChatWidgetKey(widgetKey)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ config: WebChatPublicConfigInternal | null }>`
      SELECT ludy_kernel.web_chat_widget_public_config(${widgetKey}) AS config
    `.execute(db);
    return rows[0]?.config ?? null;
  });
}

export async function webChatSessionCreate(
  runtime: Runtime,
  widgetKey: string,
  body: unknown,
  originHost: string | null,
): Promise<{ sessionId: string; token: string; expiresAt: string } | null> {
  if (!isValidWebChatWidgetKey(widgetKey)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  const parsed = zSessionCreateBody.safeParse(body ?? {});
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin khởi tạo phiên chat không hợp lệ');
  }
  const sourceKind: WebChatSourceKind = parsed.data.sourceKind;
  const rawSlug = parsed.data.sourceSlug?.trim().toLowerCase() ?? null;
  const sourceSlug = rawSlug && SOURCE_SLUG_RE.test(rawSlug) ? rawSlug : null;
  const cleanHost = originHost && HOSTNAME_RE.test(originHost.toLowerCase()) ? originHost.toLowerCase() : null;
  const token = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + WEB_CHAT_SESSION_TTL_MS).toISOString();

  const sessionId = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        SELECT ludy_kernel.web_chat_session_create(
          ${widgetKey},
          ${tokenHash},
          ${sourceKind},
          ${sourceSlug},
          ${cleanHost},
          ${expiresAt}::timestamptz
        ) AS id
      `.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') throw new DomainError('VALIDATION', 422, 'Thông tin khởi tạo phiên chat không hợp lệ');
      if (code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Kênh chat đang nhận quá nhiều phiên mới, vui lòng thử lại sau');
      throw error;
    }
  });
  return sessionId ? { sessionId, token, expiresAt } : null;
}

export async function webChatMessageSend(
  runtime: Runtime,
  widgetKey: string,
  token: string,
  body: unknown,
  fallbackUtm?: PublicUtmFields | null,
): Promise<{ clientMessageId: string; expiresAt: string } | null> {
  if (!isValidWebChatWidgetKey(widgetKey) || !isValidWebChatToken(token)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  const parsed = zMessageSendBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Nội dung tin nhắn không hợp lệ');
  }
  const d = parsed.data;
  const cleanSingleLine = (val: string | undefined) =>
    val ? val.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim() || null : null;
  const visitorName = cleanSingleLine(d.visitorName);
  const visitorEmail = cleanSingleLine(d.visitorEmail)?.toLowerCase() ?? null;
  const visitorPhone = cleanSingleLine(d.visitorPhone);
  if (visitorEmail && !z.email().safeParse(visitorEmail).success) {
    throw new DomainError('VALIDATION', 422, 'Địa chỉ email không hợp lệ');
  }
  if (visitorPhone && (!PHONE_RE.test(visitorPhone) || visitorPhone.replace(/[^0-9]/g, '').length < 6)) {
    throw new DomainError('VALIDATION', 422, 'Số điện thoại không hợp lệ');
  }
  const hasContactInfo = Boolean(visitorName || visitorEmail || visitorPhone);
  const consentVersion =
    d.consent === true && d.consentVersion === WEB_CHAT_CONSENT_VERSION ? WEB_CHAT_CONSENT_VERSION : null;
  if (hasContactInfo && !consentVersion) {
    throw new DomainError(
      'VALIDATION',
      422,
      'Vui lòng đánh dấu đồng ý xử lý dữ liệu trước khi gửi thông tin liên hệ',
    );
  }
  const tokenHash = sha256Hex(token);
  const expiresAt = new Date(Date.now() + WEB_CHAT_SESSION_TTL_MS).toISOString();
  const mergedUtm = mergePublicUtm(sanitizePublicUtmPayload(d), fallbackUtm ?? sanitizePublicUtmPayload(null));
  const utmGuc = serializePublicUtmGuc(mergedUtm);

  const clientMessageId = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        WITH _cfg AS MATERIALIZED (
          SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
        )
        SELECT ludy_kernel.web_chat_message_enqueue(
          ${widgetKey},
          ${tokenHash},
          ${d.message},
          ${visitorName},
          ${visitorEmail},
          ${visitorPhone},
          ${consentVersion}
        ) AS id
        FROM _cfg
      `.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') {
        throw new DomainError(
          'VALIDATION',
          422,
          'Vui lòng cung cấp họ tên, số điện thoại hoặc email và đánh dấu đồng ý trước khi gửi tin nhắn đầu tiên',
        );
      }
      if (code === '54000') {
        const msg = (error as { message?: string } | null)?.message ?? '';
        if (msg.includes('session limit')) {
          throw new DomainError('WEB_CHAT_SESSION_FULL', 409, 'Phiên chat đã đạt giới hạn tin nhắn, vui lòng bắt đầu phiên mới');
        }
        throw new DomainError('RATE_LIMITED', 429, 'Bạn đã gửi quá nhiều tin nhắn, vui lòng thử lại sau');
      }
      throw error;
    }
  });
  return clientMessageId ? { clientMessageId, expiresAt } : null;
}

export async function webChatMessagesPoll(
  runtime: Runtime,
  widgetKey: string,
  token: string,
  afterSeq: number,
): Promise<WebChatMessagesPollResponse | null> {
  if (!isValidWebChatWidgetKey(widgetKey) || !isValidWebChatToken(token)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  const safeAfter = Number.isInteger(afterSeq) && afterSeq >= 0 ? afterSeq : 0;
  const tokenHash = sha256Hex(token);

  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ payload: WebChatMessagesPollResponse | null }>`
      SELECT ludy_kernel.web_chat_messages_poll(
        ${widgetKey},
        ${tokenHash},
        ${safeAfter}::bigint
      ) AS payload
    `.execute(db);
    return rows[0]?.payload ?? null;
  });
}

export async function webChatAttachmentGet(
  runtime: Runtime,
  widgetKey: string,
  token: string,
  attachmentId: string,
): Promise<WebChatAttachmentMeta | null> {
  if (
    !isValidWebChatWidgetKey(widgetKey) ||
    !isValidWebChatToken(token) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(attachmentId)
  ) {
    return null;
  }
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  const tokenHash = sha256Hex(token);
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ payload: WebChatAttachmentMeta | null }>`
      SELECT ludy_kernel.web_chat_attachment_get(
        ${widgetKey},
        ${tokenHash},
        ${attachmentId.toLowerCase()}::uuid
      ) AS payload
    `.execute(db);
    return rows[0]?.payload ?? null;
  });
}

export async function webChatMarkRead(
  runtime: Runtime,
  widgetKey: string,
  token: string,
  body: unknown,
): Promise<{ visitorReadSeq: number } | null> {
  if (!isValidWebChatWidgetKey(widgetKey) || !isValidWebChatToken(token)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'web_chat' }, widgetKey))) return null;
  const parsed = zMarkReadBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Trạng thái đã đọc không hợp lệ');
  }
  const tokenHash = sha256Hex(token);

  const nextSeq = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ seq: string | null }>`
        SELECT ludy_kernel.web_chat_session_mark_read(
          ${widgetKey},
          ${tokenHash},
          ${parsed.data.readSeq}::bigint
        )::text AS seq
      `.execute(db);
      return rows[0]?.seq !== null && rows[0]?.seq !== undefined ? Number(rows[0].seq) : null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') throw new DomainError('VALIDATION', 422, 'Trạng thái đã đọc không hợp lệ');
      throw error;
    }
  });
  return nextSeq !== null && Number.isFinite(nextSeq) ? { visitorReadSeq: nextSeq } : null;
}

/**
 * Self-contained vanilla JS embeddable widget script served from GET /api/web-chat/widget.js.
 * Renders inside an isolated Shadow DOM using strictly document.createElement + textContent
 * (zero innerHTML / raw HTML injection), supports Vietnamese and English locales, keyboard
 * navigation, >=48px touch targets, optional pre-chat contact capture with PDPL consent,
 * offline notice banner, and bounded visibility-aware polling.
 */
export function renderWebChatWidgetScript(): string {
  return `(function () {
  'use strict';
  if (window.__ludyWebChatLoaded) return;
  var script = document.currentScript;
  if (!script) return;
  var widgetKey = (script.getAttribute('data-widget') || '').trim();
  if (!/^wc_[a-f0-9]{32}$/.test(widgetKey)) return;
  window.__ludyWebChatLoaded = true;

  var sourceKind = (script.getAttribute('data-source') || 'external').trim();
  if (sourceKind !== 'bio_page' && sourceKind !== 'landing_page' && sourceKind !== 'external') {
    sourceKind = 'external';
  }
  var sourceSlug = (script.getAttribute('data-slug') || '').trim() || null;
  var apiOrigin = '';
  try {
    apiOrigin = new URL(script.src, window.location.href).origin;
  } catch (e) {
    apiOrigin = window.location.origin;
  }

  var ACCENTS = {
    blue: { bg: '#2563eb', fg: '#ffffff', soft: '#eff6ff', softFg: '#1e3a8a' },
    emerald: { bg: '#047857', fg: '#ffffff', soft: '#ecfdf5', softFg: '#064e3b' },
    amber: { bg: '#b45309', fg: '#ffffff', soft: '#fffbeb', softFg: '#78350f' },
    rose: { bg: '#be123c', fg: '#ffffff', soft: '#fff1f2', softFg: '#881337' },
    slate: { bg: '#334155', fg: '#ffffff', soft: '#f8fafc', softFg: '#0f172a' }
  };

  var STRINGS = {
    vi: {
      openChat: 'Mở khung trò chuyện',
      closeChat: 'Đóng khung trò chuyện',
      placeholder: 'Nhập tin nhắn...',
      send: 'Gửi',
      sending: 'Đang gửi...',
      sent: 'Đã gửi',
      read: 'Đã đọc',
      online: 'Trực tuyến',
      offline: 'Ngoài giờ làm việc',
      nameLabel: 'Họ và tên',
      phoneLabel: 'Số điện thoại',
      emailLabel: 'Email',
      contactHint: 'Vui lòng để lại thông tin để chúng tôi liên hệ lại.',
      errorSend: 'Không gửi được tin nhắn, vui lòng thử lại.',
      errorContact: 'Vui lòng nhập họ tên, số điện thoại hoặc email và đồng ý chia sẻ thông tin.'
    },
    en: {
      openChat: 'Open live chat',
      closeChat: 'Close live chat',
      placeholder: 'Write a message...',
      send: 'Send',
      sending: 'Sending...',
      sent: 'Sent',
      read: 'Read',
      online: 'Online',
      offline: 'Away',
      nameLabel: 'Full name',
      phoneLabel: 'Phone number',
      emailLabel: 'Email',
      contactHint: 'Please leave your contact details so we can follow up.',
      errorSend: 'Could not send message. Please try again.',
      errorContact: 'Please enter your name, phone or email, and accept consent.'
    }
  };

  var storageKey = 'ludy_wc_v1:' + widgetKey;
  function loadSession() {
    try {
      var raw = window.localStorage.getItem(storageKey);
      if (!raw) return null;
      var data = JSON.parse(raw);
      if (!data || typeof data.token !== 'string' || !data.expiresAt) return null;
      if (Date.parse(data.expiresAt) <= Date.now()) {
        window.localStorage.removeItem(storageKey);
        return null;
      }
      return data;
    } catch (e) {
      return null;
    }
  }
  function saveSession(data) {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(data));
    } catch (e) {
      // Ignore storage errors in restricted browsing contexts.
    }
  }

  function apiUrl(path) {
    var sep = path.indexOf('?') === -1 ? '?' : '&';
    return apiOrigin + path + sep + 'widget=' + encodeURIComponent(widgetKey);
  }

  function apiHeaders(token) {
    var h = { 'X-Ludy-Web-Chat-Widget': widgetKey };
    if (token) h['X-Ludy-Web-Chat-Token'] = token;
    return h;
  }

  fetch(apiUrl('/api/web-chat/config'), {
    method: 'GET',
    headers: apiHeaders(null)
  })
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (cfg) {
      if (!cfg || !cfg.title) return;
      mount(cfg);
    })
    .catch(function () {});

  function mount(cfg) {
    var t = STRINGS[cfg.locale === 'en' ? 'en' : 'vi'];
    var palette = Object.prototype.hasOwnProperty.call(ACCENTS, cfg.accent) ? ACCENTS[cfg.accent] : ACCENTS.blue;
    var host = document.createElement('div');
    host.id = 'ludy-web-chat-root';
    document.body.appendChild(host);
    var shadow = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent =
      ':host { all: initial; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }' +
      '* { box-sizing: border-box; }' +
      '.launcher { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; width: 56px; height: 56px; border-radius: 999px; border: 0; background: ' + palette.bg + '; color: ' + palette.fg + '; box-shadow: 0 8px 24px rgba(15,23,42,0.22); cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 22px; }' +
      '.launcher:focus-visible, .send:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid ' + palette.bg + '; outline-offset: 2px; }' +
      '.close:focus-visible { outline: 2px solid ' + palette.fg + '; outline-offset: 2px; }' +
      '.panel { position: fixed; right: 20px; bottom: 88px; z-index: 2147483000; width: min(360px, calc(100vw - 24px)); height: min(520px, calc(100vh - 110px)); height: min(520px, calc(100dvh - 110px)); background: #ffffff; color: #0f172a; border: 1px solid #e2e8f0; border-radius: 16px; box-shadow: 0 16px 40px rgba(15,23,42,0.18); display: none; flex-direction: column; overflow: hidden; }' +
      '.panel.open { display: flex; }' +
      '.header { background: ' + palette.bg + '; color: ' + palette.fg + '; padding: 12px 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0; }' +
      '.title { font-size: 15px; font-weight: 700; margin: 0; line-height: 1.3; }' +
      '.status { font-size: 12px; opacity: 0.9; margin-top: 2px; }' +
      '.close { min-width: 44px; min-height: 44px; border: 0; border-radius: 8px; background: transparent; color: ' + palette.fg + '; font-size: 20px; cursor: pointer; flex-shrink: 0; }' +
      '.body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }' +
      '.offline { background: ' + palette.soft + '; color: ' + palette.softFg + '; padding: 8px 12px; font-size: 12.5px; border-bottom: 1px solid #e2e8f0; flex-shrink: 0; }' +
      '.messages { flex: 1; min-height: 80px; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f8fafc; }' +
      '.bubble { max-width: 82%; padding: 9px 12px; border-radius: 12px; font-size: 14px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }' +
      '.bubble.out { align-self: flex-start; background: #ffffff; color: #0f172a; border: 1px solid #e2e8f0; border-bottom-left-radius: 4px; }' +
      '.bubble.in { align-self: flex-end; background: ' + palette.bg + '; color: ' + palette.fg + '; border-bottom-right-radius: 4px; }' +
      '.meta { font-size: 12px; color: #475569; margin-top: 2px; align-self: flex-end; }' +
      '.contact { padding: 10px 12px; border-top: 1px solid #e2e8f0; background: #ffffff; display: flex; flex-direction: column; gap: 6px; max-height: 45%; overflow-y: auto; flex-shrink: 0; }' +
      '.contact p { margin: 0; font-size: 12px; color: #475569; }' +
      '.contact input[type="text"], .contact input[type="tel"], .contact input[type="email"] { width: 100%; min-height: 44px; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; font: inherit; font-size: 14px; }' +
      '.consent { display: flex; align-items: center; gap: 8px; min-height: 44px; font-size: 12px; color: #334155; cursor: pointer; }' +
      '.consent input { width: 20px; height: 20px; flex-shrink: 0; }' +
      '.error { padding: 6px 12px; font-size: 12px; color: #991b1b; background: #fef2f2; border-top: 1px solid #fecaca; display: none; flex-shrink: 0; }' +
      '.composer { display: flex; align-items: flex-end; gap: 8px; padding: 10px 12px; border-top: 1px solid #e2e8f0; background: #ffffff; flex-shrink: 0; }' +
      '.composer textarea { flex: 1; min-height: 44px; max-height: 110px; resize: none; padding: 10px; border: 1px solid #cbd5e1; border-radius: 10px; font: inherit; font-size: 14px; line-height: 1.35; }' +
      '.send { min-width: 64px; min-height: 44px; padding: 0 14px; border: 0; border-radius: 10px; background: ' + palette.bg + '; color: ' + palette.fg + '; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; flex-shrink: 0; }' +
      '.send:disabled { opacity: 0.6; cursor: not-allowed; }' +
      '@media (max-height: 520px) {' +
      ' .panel { right: 12px; bottom: 12px; z-index: 2147483001; height: min(520px, calc(100vh - 24px)); height: min(520px, calc(100dvh - 24px)); }' +
      ' .header { padding: 8px 12px; }' +
      ' .body { overflow-y: auto; overscroll-behavior: contain; }' +
      ' .messages { flex: 1 0 56px; min-height: 56px; }' +
      ' .contact { max-height: none; overflow-y: visible; }' +
      ' .composer { padding: 8px 12px; }' +
      '}';
    shadow.appendChild(style);

    var launcher = document.createElement('button');
    launcher.type = 'button';
    launcher.className = 'launcher';
    launcher.setAttribute('aria-label', t.openChat);
    launcher.setAttribute('aria-expanded', 'false');
    launcher.setAttribute('aria-controls', 'ludy-chat-panel');
    launcher.textContent = '💬';
    shadow.appendChild(launcher);

    var panel = document.createElement('section');
    panel.id = 'ludy-chat-panel';
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    panel.setAttribute('aria-labelledby', 'ludy-chat-title');

    var header = document.createElement('div');
    header.className = 'header';
    var headText = document.createElement('div');
    var titleEl = document.createElement('h2');
    titleEl.id = 'ludy-chat-title';
    titleEl.className = 'title';
    titleEl.textContent = cfg.title;
    var statusEl = document.createElement('div');
    statusEl.className = 'status';
    statusEl.textContent = cfg.online ? t.online : t.offline;
    headText.appendChild(titleEl);
    headText.appendChild(statusEl);
    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'close';
    closeBtn.setAttribute('aria-label', t.closeChat);
    closeBtn.textContent = '×';
    header.appendChild(headText);
    header.appendChild(closeBtn);
    panel.appendChild(header);

    var bodyEl = document.createElement('div');
    bodyEl.className = 'body';
    panel.appendChild(bodyEl);

    if (!cfg.online && cfg.offlineMessage) {
      var offlineBar = document.createElement('div');
      offlineBar.className = 'offline';
      offlineBar.textContent = cfg.offlineMessage;
      bodyEl.appendChild(offlineBar);
    }

    var list = document.createElement('div');
    list.className = 'messages';
    list.setAttribute('role', 'log');
    list.setAttribute('aria-live', 'polite');
    bodyEl.appendChild(list);

    var session = loadSession();
    var renderedSeqs = {};
    var renderedClientIds = {};
    var pendingById = {};
    var lastSeq = 0;
    var pendingReadSeq = 0;
    var acknowledgedReadSeq = 0;
    var nonRetryableReadSeq = 0;
    var markReadInFlight = false;
    var markReadRetryTimer = null;
    var markReadRetryCount = 0;
    var MAX_MARK_READ_RETRIES = 4;
    var lastActivityAt = Date.now();
    var isOpen = false;
    var pollTimer = null;
    var sending = false;

    function addBubble(direction, text, metaText, attachments) {
      var b = document.createElement('div');
      b.className = 'bubble ' + (direction === 'in' ? 'in' : 'out');
      if (text) {
        var textEl = document.createElement('div');
        textEl.textContent = text;
        b.appendChild(textEl);
      }
      if (Array.isArray(attachments) && attachments.length > 0 && session) {
        var attWrap = document.createElement('div');
        attWrap.style.marginTop = text ? '6px' : '0';
        attWrap.style.display = 'flex';
        attWrap.style.flexDirection = 'column';
        attWrap.style.gap = '6px';
        for (var k = 0; k < attachments.length; k++) {
          (function (att) {
            if (!att || !att.id) return;
            var attUrl = apiUrl('/api/web-chat/attachments/' + encodeURIComponent(String(att.id)));
            var labelText = String(att.fileName || att.mediaKind || 'file');
            if (att.mediaKind === 'image') {
              var img = document.createElement('img');
              img.alt = labelText;
              img.style.maxWidth = '100%';
              img.style.maxHeight = '180px';
              img.style.borderRadius = '8px';
              img.style.display = 'block';
              attWrap.appendChild(img);
              fetch(attUrl, { method: 'GET', headers: apiHeaders(session.token) })
                .then(function (res) { return res.ok ? res.blob() : null; })
                .then(function (blob) {
                  if (!blob) {
                    var errNote = document.createElement('span');
                    errNote.textContent = labelText;
                    errNote.style.fontSize = '12px';
                    errNote.style.opacity = '0.8';
                    img.replaceWith(errNote);
                    return;
                  }
                  var objUrl = URL.createObjectURL(blob);
                  img.addEventListener('load', function () { URL.revokeObjectURL(objUrl); }, { once: true });
                  img.addEventListener('error', function () { URL.revokeObjectURL(objUrl); }, { once: true });
                  img.src = objUrl;
                })
                .catch(function () {
                  var errNote = document.createElement('span');
                  errNote.textContent = labelText;
                  errNote.style.fontSize = '12px';
                  errNote.style.opacity = '0.8';
                  img.replaceWith(errNote);
                });
            } else {
              var dlBtn = document.createElement('button');
              dlBtn.type = 'button';
              dlBtn.textContent = labelText;
              dlBtn.style.minHeight = '44px';
              dlBtn.style.padding = '8px 10px';
              dlBtn.style.borderRadius = '8px';
              dlBtn.style.border = '1px solid currentColor';
              dlBtn.style.background = 'transparent';
              dlBtn.style.color = 'inherit';
              dlBtn.style.cursor = 'pointer';
              dlBtn.style.fontSize = '12px';
              dlBtn.style.textAlign = 'left';
              dlBtn.addEventListener('click', function () {
                if (!session) return;
                fetch(attUrl, { method: 'GET', headers: apiHeaders(session.token) })
                  .then(function (res) { return res.ok ? res.blob() : null; })
                  .then(function (blob) {
                    if (!blob) {
                      dlBtn.textContent = labelText + ' (!)';
                      return;
                    }
                    var objUrl = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = objUrl;
                    a.download = labelText;
                    a.click();
                    window.setTimeout(function () { URL.revokeObjectURL(objUrl); }, 5000);
                  })
                  .catch(function () {
                    dlBtn.textContent = labelText + ' (!)';
                  });
              });
              attWrap.appendChild(dlBtn);
            }
          })(attachments[k]);
        }
        b.appendChild(attWrap);
      }
      list.appendChild(b);
      var m = null;
      if (metaText) {
        m = document.createElement('div');
        m.className = 'meta';
        m.textContent = metaText;
        list.appendChild(m);
      }
      list.scrollTop = list.scrollHeight;
      return { bubble: b, meta: m };
    }

    function renderGreeting() {
      if (cfg.greeting) {
        addBubble('out', cfg.greeting, null);
      }
    }

    renderGreeting();

    var contactWrap = null;
    var nameInput = null;
    var phoneInput = null;
    var emailInput = null;
    var consentInput = null;

    if (cfg.requireContactInfo) {
      contactWrap = document.createElement('div');
      contactWrap.className = 'contact';
      if (session && session.hasSent) {
        contactWrap.style.display = 'none';
      }
      var hint = document.createElement('p');
      hint.textContent = t.contactHint;
      contactWrap.appendChild(hint);

      nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.maxLength = 100;
      nameInput.placeholder = t.nameLabel;
      nameInput.setAttribute('aria-label', t.nameLabel);
      contactWrap.appendChild(nameInput);

      phoneInput = document.createElement('input');
      phoneInput.type = 'tel';
      phoneInput.maxLength = 30;
      phoneInput.placeholder = t.phoneLabel;
      phoneInput.setAttribute('aria-label', t.phoneLabel);
      contactWrap.appendChild(phoneInput);

      emailInput = document.createElement('input');
      emailInput.type = 'email';
      emailInput.maxLength = 254;
      emailInput.placeholder = t.emailLabel;
      emailInput.setAttribute('aria-label', t.emailLabel);
      contactWrap.appendChild(emailInput);

      var consentLabel = document.createElement('label');
      consentLabel.className = 'consent';
      consentInput = document.createElement('input');
      consentInput.type = 'checkbox';
      var consentSpan = document.createElement('span');
      consentSpan.textContent = cfg.consentLine || '';
      consentLabel.appendChild(consentInput);
      consentLabel.appendChild(consentSpan);
      contactWrap.appendChild(consentLabel);
      bodyEl.appendChild(contactWrap);
    }

    function clearMarkReadRetry() {
      if (markReadRetryTimer) {
        window.clearTimeout(markReadRetryTimer);
        markReadRetryTimer = null;
      }
    }

    function resetSessionState() {
      session = null;
      lastSeq = 0;
      pendingReadSeq = 0;
      acknowledgedReadSeq = 0;
      nonRetryableReadSeq = 0;
      markReadInFlight = false;
      markReadRetryCount = 0;
      clearMarkReadRetry();
      renderedSeqs = {};
      renderedClientIds = {};
      pendingById = {};
      try { window.localStorage.removeItem(storageKey); } catch (e) {}
      while (list.firstChild) list.removeChild(list.firstChild);
      renderGreeting();
      if (contactWrap) {
        contactWrap.style.display = 'flex';
      }
    }

    var errorEl = document.createElement('div');
    errorEl.className = 'error';
    errorEl.setAttribute('role', 'alert');
    bodyEl.appendChild(errorEl);

    function showError(msg) {
      if (!msg) {
        errorEl.style.display = 'none';
        errorEl.textContent = '';
      } else {
        errorEl.textContent = msg;
        errorEl.style.display = 'block';
        if (typeof errorEl.scrollIntoView === 'function') {
          errorEl.scrollIntoView({ block: 'nearest' });
        }
      }
    }

    var composer = document.createElement('form');
    composer.className = 'composer';
    var textarea = document.createElement('textarea');
    textarea.rows = 1;
    textarea.maxLength = ${WEB_CHAT_MESSAGE_MAX};
    textarea.placeholder = t.placeholder;
    textarea.setAttribute('aria-label', t.placeholder);
    var sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.className = 'send';
    sendBtn.textContent = t.send;
    composer.appendChild(textarea);
    composer.appendChild(sendBtn);
    panel.appendChild(composer);
    shadow.appendChild(panel);

    function schedulePoll() {
      if (pollTimer) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (!isOpen || document.hidden || !session) return;
      var idle = Date.now() - lastActivityAt > 60000;
      pollTimer = window.setTimeout(pollMessages, idle ? 15000 : 5000);
    }

    function scheduleMarkReadRetry() {
      clearMarkReadRetry();
      if (!session || !isOpen || document.hidden) return;
      if (pendingReadSeq <= acknowledgedReadSeq || pendingReadSeq <= nonRetryableReadSeq) return;
      if (markReadRetryCount >= MAX_MARK_READ_RETRIES) return;
      var delay = Math.min(30000, 2000 * Math.pow(2, markReadRetryCount));
      markReadRetryCount += 1;
      markReadRetryTimer = window.setTimeout(function () {
        markReadRetryTimer = null;
        flushMarkRead();
      }, delay);
    }

    function flushMarkRead() {
      if (!session || !isOpen || document.hidden) return;
      if (markReadInFlight) return;
      if (pendingReadSeq <= acknowledgedReadSeq || pendingReadSeq <= nonRetryableReadSeq) return;
      clearMarkReadRetry();
      var activeToken = session.token;
      var targetSeq = pendingReadSeq;
      var succeeded = false;
      var retryable = false;
      markReadInFlight = true;
      fetch(apiUrl('/api/web-chat/read'), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, apiHeaders(activeToken)),
        body: JSON.stringify({ readSeq: targetSeq })
      })
        .then(function (res) {
          if (!session || session.token !== activeToken) return null;
          if (res.status === 404 || res.status === 401) {
            resetSessionState();
            return null;
          }
          if (res.ok) {
            succeeded = true;
            return res.json().catch(function () { return null; });
          }
          if (res.status === 429 || res.status >= 500) {
            retryable = true;
          }
          return null;
        })
        .then(function (data) {
          if (!session || session.token !== activeToken || !succeeded) return;
          var serverSeq = data && typeof data.visitorReadSeq === 'number' ? data.visitorReadSeq : 0;
          if (targetSeq > acknowledgedReadSeq) acknowledgedReadSeq = targetSeq;
          if (serverSeq > acknowledgedReadSeq) acknowledgedReadSeq = serverSeq;
          if (acknowledgedReadSeq >= pendingReadSeq) pendingReadSeq = acknowledgedReadSeq;
          if (acknowledgedReadSeq > nonRetryableReadSeq) nonRetryableReadSeq = 0;
          markReadRetryCount = 0;
        })
        .catch(function () {
          if (!session || session.token !== activeToken) return;
          retryable = true;
        })
        .finally(function () {
          if (!session || session.token !== activeToken) return;
          markReadInFlight = false;
          if (succeeded) {
            if (pendingReadSeq > acknowledgedReadSeq && pendingReadSeq > nonRetryableReadSeq) {
              flushMarkRead();
            }
          } else if (retryable) {
            if (pendingReadSeq > acknowledgedReadSeq && pendingReadSeq > nonRetryableReadSeq) {
              scheduleMarkReadRetry();
            }
          } else {
            if (targetSeq > nonRetryableReadSeq) nonRetryableReadSeq = targetSeq;
            if (pendingReadSeq > nonRetryableReadSeq && pendingReadSeq > acknowledgedReadSeq) {
              markReadRetryCount = 0;
              flushMarkRead();
            }
          }
        });
    }

    function pollMessages() {
      if (!session) return;
      var activeToken = session.token;
      var path = '/api/web-chat/messages?afterSeq=' + encodeURIComponent(String(lastSeq));
      fetch(apiUrl(path), {
        method: 'GET',
        headers: apiHeaders(activeToken)
      })
        .then(function (res) {
          if (!session || session.token !== activeToken) return null;
          if (res.status === 404 || res.status === 401) {
            resetSessionState();
            return null;
          }
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          if (!session || session.token !== activeToken || !data) return;
          if (typeof data.visitorReadSeq === 'number' && data.visitorReadSeq > acknowledgedReadSeq) {
            acknowledgedReadSeq = data.visitorReadSeq;
            if (acknowledgedReadSeq >= pendingReadSeq) pendingReadSeq = acknowledgedReadSeq;
          }
          var advancedUnread = false;
          if (Array.isArray(data.messages)) {
            var newestUnreadOut = 0;
            for (var i = 0; i < data.messages.length; i++) {
              var msg = data.messages[i];
              if (!msg || typeof msg.seq !== 'number' || renderedSeqs[msg.seq]) continue;
              renderedSeqs[msg.seq] = true;
              if (msg.seq > lastSeq) lastSeq = msg.seq;
              lastActivityAt = Date.now();
              if (msg.direction === 'in' && msg.clientMessageId) {
                renderedClientIds[msg.clientMessageId] = true;
                if (pendingById[msg.clientMessageId]) {
                  delete pendingById[msg.clientMessageId];
                  continue;
                }
              }
              var meta = msg.direction === 'in' ? t.sent : (msg.deliveryState === 'read' ? t.read : null);
              addBubble(msg.direction, String(msg.body || ''), meta, msg.attachments);
              if (msg.direction === 'out' && msg.deliveryState !== 'read' && msg.seq > newestUnreadOut) {
                newestUnreadOut = msg.seq;
              }
            }
            if (newestUnreadOut > pendingReadSeq && newestUnreadOut > acknowledgedReadSeq) {
              pendingReadSeq = newestUnreadOut;
              advancedUnread = true;
            }
          }
          if (advancedUnread) {
            markReadRetryCount = 0;
            clearMarkReadRetry();
            flushMarkRead();
          }
        })
        .catch(function () {})
        .finally(schedulePoll);
    }

    function ensureSession() {
      if (session) return Promise.resolve(session);
      return fetch(apiUrl('/api/web-chat/sessions'), {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, apiHeaders(null)),
        body: JSON.stringify({
          sourceKind: sourceKind,
          sourceSlug: sourceSlug || undefined
        })
      })
        .then(function (res) {
          if (!res.ok) throw new Error('session');
          return res.json();
        })
        .then(function (created) {
          session = {
            sessionId: created.sessionId,
            token: created.token,
            expiresAt: created.expiresAt,
            hasSent: false
          };
          saveSession(session);
          return session;
        });
    }

    function setOpen(next) {
      isOpen = next;
      panel.className = next ? 'panel open' : 'panel';
      launcher.setAttribute('aria-expanded', next ? 'true' : 'false');
      if (next) {
        markReadRetryCount = 0;
        textarea.focus();
        if (session) {
          flushMarkRead();
          pollMessages();
        }
      } else {
        if (pollTimer) {
          window.clearTimeout(pollTimer);
          pollTimer = null;
        }
        clearMarkReadRetry();
        launcher.focus();
      }
    }

    launcher.addEventListener('click', function () { setOpen(!isOpen); });
    closeBtn.addEventListener('click', function () { setOpen(false); });
    panel.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setOpen(false);
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && isOpen && session) {
        markReadRetryCount = 0;
        flushMarkRead();
        pollMessages();
      } else {
        clearMarkReadRetry();
        schedulePoll();
      }
    });

    textarea.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        composer.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });

    composer.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (sending) return;
      var text = textarea.value.trim();
      if (!text) return;
      showError(null);

      var payload = { message: text };
      try {
        var qs = new URLSearchParams(window.location.search || '');
        var uSrc = qs.get('utm_source');
        var uMed = qs.get('utm_medium');
        var uCam = qs.get('utm_campaign');
        var uCon = qs.get('utm_content');
        var fbClid = qs.get('fbclid');
        var gClid = qs.get('gclid');
        var ttClid = qs.get('ttclid');
        if (uSrc) payload.utm_source = uSrc.slice(0, 120);
        if (uMed) payload.utm_medium = uMed.slice(0, 120);
        if (uCam) payload.utm_campaign = uCam.slice(0, 120);
        if (uCon) payload.utm_content = uCon.slice(0, 120);
        if (fbClid) payload.fbclid = fbClid.slice(0, 256);
        else if (gClid) payload.gclid = gClid.slice(0, 256);
        else if (ttClid) payload.ttclid = ttClid.slice(0, 256);
        if (document.referrer) {
          try {
            var refHost = new URL(document.referrer).hostname;
            var ownHost = (window.location && window.location.hostname) || '';
            if (refHost && refHost.toLowerCase() !== ownHost.toLowerCase()) {
              payload.referrer_host = refHost.slice(0, 253);
            }
          } catch (_refErr) {}
        }
      } catch (_utmErr) {}
      if (contactWrap && !(session && session.hasSent)) {
        var nm = nameInput ? nameInput.value.trim() : '';
        var ph = phoneInput ? phoneInput.value.trim() : '';
        var em = emailInput ? emailInput.value.trim() : '';
        var okConsent = consentInput ? Boolean(consentInput.checked) : false;
        if (!nm || (!ph && !em) || !okConsent) {
          showError(t.errorContact);
          return;
        }
        payload.visitorName = nm;
        if (ph) payload.visitorPhone = ph;
        if (em) payload.visitorEmail = em;
        payload.consent = true;
        payload.consentVersion = cfg.consentVersion;
      }

      sending = true;
      sendBtn.disabled = true;
      sendBtn.textContent = t.sending;

      ensureSession()
        .then(function (active) {
          return fetch(apiUrl('/api/web-chat/messages'), {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, apiHeaders(active.token)),
            body: JSON.stringify(payload)
          });
        })
        .then(function (res) {
          if (res.status === 404 || res.status === 401 || res.status === 409) {
            resetSessionState();
            throw new Error('send');
          }
          if (!res.ok) throw new Error('send');
          return res.json().catch(function () { return {}; });
        })
        .then(function (ack) {
          if (textarea.value.trim() === text) {
            textarea.value = '';
          }
          if (session) {
            session.hasSent = true;
            if (ack && typeof ack.expiresAt === 'string') {
              session.expiresAt = ack.expiresAt;
            }
            saveSession(session);
          }
          if (contactWrap) {
            contactWrap.style.display = 'none';
          }
          lastActivityAt = Date.now();
          var ackId = ack && typeof ack.clientMessageId === 'string' ? ack.clientMessageId : null;
          if (!ackId || !renderedClientIds[ackId]) {
            var rendered = addBubble('in', text, t.sent);
            if (ackId) {
              renderedClientIds[ackId] = true;
              pendingById[ackId] = rendered;
            }
          }
          window.setTimeout(pollMessages, 1500);
        })
        .catch(function () {
          showError(t.errorSend);
        })
        .finally(function () {
          sending = false;
          sendBtn.disabled = false;
          sendBtn.textContent = t.send;
        });
    });
  }
})();
`;
}
