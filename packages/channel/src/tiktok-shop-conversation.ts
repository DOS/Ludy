// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Shop buyer chat adapter for Hộp thư (#8186, plan docs/plan/conversations-channels.md section 4.6).
// Reuses Ludy's TikTok Shop partner app authorization (`apps/kernel/src/marketplace-tiktok*.ts`) with customer-service
// scopes (`seller.cs.read`, `seller.cs.write`) over `https://open-api.tiktokglobalshop.com`.
//
// Strict buyer data rules:
// - Reads buyer conversations and text messages only (no outbound images, no order actions from chat).
// - Stores only the masked buyer identifier as given by TikTok Shop; strips all buyer address, phone, email, and
//   recipient fields through an explicit field allowlist.
// - Extracts a read-only marketplace order number (`marketplaceOrderNo`) when the platform links a thread or message
//   to an order, never duplicating buyer PII.
// - Outbound replies have no platform idempotency key: a 5xx or network error returns `unknown` and is never retried blindly.
import { createHmac } from 'node:crypto';
import {
  ConversationNoticeError,
  type ConversationAdapter,
  type ConversationCallResult,
  type ConversationHistoryInput,
  type ConversationHistoryResult,
  type ConversationNotice,
  type ConversationReplyInput,
  type InboundConversationEvent,
} from './conversation.ts';

const TIKTOK_SHOP_PROVIDER = 'tiktok_shop' as const;
export const TIKTOK_SHOP_CS_READ_SCOPE = 'seller.cs.read' as const;
export const TIKTOK_SHOP_CS_WRITE_SCOPE = 'seller.cs.write' as const;
// TikTok Shop customer-service text message limit [U until live check confirms exact cap].
export const TIKTOK_SHOP_REPLY_MAX = 2_000;
export const TIKTOK_SHOP_API_HOST = 'open-api.tiktokglobalshop.com';

const CONVERSATIONS_PATH = '/customer_service/202309/conversations';
const MAX_CONVERSATION_PAGES = 3;
const MAX_MESSAGE_PAGES_PER_CHAT = 5;
const CONVERSATION_PAGE_SIZE = 20;
const MESSAGE_PAGE_SIZE = 50;
const MAX_RESPONSE_BYTES = 1_048_576;
const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;
const REPLY_RATE_LIMIT_RETRY_MS = 60_000;
const TEXT_MAX = 20_000;
const NAME_MAX = 120;
const NON_TEXT_PLACEHOLDER = '[Tin nhắn không phải văn bản]';

const ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const ORDER_NO_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TOKEN_RE = /^[\x21-\x7e]{1,400}$/;
const EMAIL_LIKE_RE = /@/;
// Any embedded 7+ digit run (phone number or national ID) disqualifies a buyer display name.
const DIGIT_RUN_RE = /\d[\d\s().-]{6,}\d/;

interface TikTokShopChatSecret {
  appKey: string;
  appSecret: string;
  accessToken: string;
  shopCipher: string;
  shopId: string | null;
}

export interface TikTokShopConversationOptions {
  // Bound to TIKTOK_HOSTS by the kernel via hostBoundFetch (or mocked in unit/DB tests with zero network egress).
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  // Resolves a partner-app sealed secret by injecting deployment appKey/appSecret in memory before signing.
  resolveSecret?: ((secret: string) => string | null) | undefined;
  now?: (() => Date) | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function cleanText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const stripped = raw.replaceAll('\u0000', '').trim();
  if (!stripped) return '';
  if (stripped.length <= max) return stripped;
  let out = '';
  for (const cp of stripped) {
    if (out.length + cp.length > max) break;
    out += cp;
  }
  return out.trim();
}

function cleanMaskedDisplayName(raw: unknown): string | undefined {
  const cleaned = cleanText(raw, NAME_MAX);
  if (!cleaned) return undefined;
  // Store a buyer nickname ONLY when the platform already masked it with '*' and it holds no email or phone-like digit sequence;
  // unmasked full names are dropped so only the masked buyer ID is kept (#8186).
  if (!cleaned.includes('*') || EMAIL_LIKE_RE.test(cleaned) || DIGIT_RUN_RE.test(cleaned)) return undefined;
  return cleaned;
}

function cleanId(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return ID_RE.test(trimmed) ? trimmed : null;
}

function cleanOrderNo(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    const s = String(raw);
    return ORDER_NO_RE.test(s) ? s : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return ORDER_NO_RE.test(trimmed) ? trimmed : undefined;
}

function unixSecondsToIso(raw: unknown): { iso: string; ms: number } | null {
  let num: number;
  if (typeof raw === 'number' && Number.isFinite(raw)) num = raw;
  else if (typeof raw === 'string' && /^\d{10,13}$/.test(raw.trim())) num = Number(raw.trim());
  else return null;
  const ms = num >= 1_000_000_000_000 ? num : num * 1000;
  if (!Number.isFinite(ms) || ms < 1_000_000_000_000 || ms > 9_999_999_999_000) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

function parseSecret(raw: string, resolveSecret?: (secret: string) => string | null): TikTokShopChatSecret | null {
  const effective = resolveSecret ? resolveSecret(raw) : raw;
  if (!effective) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(effective);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { appKey, appSecret, accessToken, shopCipher, shopId } = parsed;
  if (typeof appKey !== 'string' || !TOKEN_RE.test(appKey)) return null;
  if (typeof appSecret !== 'string' || !TOKEN_RE.test(appSecret)) return null;
  if (typeof accessToken !== 'string' || !TOKEN_RE.test(accessToken)) return null;
  if (typeof shopCipher !== 'string' || !TOKEN_RE.test(shopCipher)) return null;
  const cleanShopId = shopId === undefined || shopId === null ? null : cleanId(shopId);
  return { appKey, appSecret, accessToken, shopCipher, shopId: cleanShopId };
}

// HMAC-SHA256 request signing matching TikTok Shop Open API v202309 ("Sign your API request").
export function signTikTokShopConversationRequest(appSecret: string, path: string, query: Readonly<Record<string, string>>, body: string | null): string {
  const keys = Object.keys(query)
    .filter((key) => key !== 'sign' && key !== 'access_token')
    .sort();
  const payload = `${appSecret}${path}${keys.map((key) => `${key}${query[key]}`).join('')}${body ?? ''}${appSecret}`;
  return createHmac('sha256', appSecret).update(payload, 'utf8').digest('hex');
}

async function readCappedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  let bytes: Uint8Array;
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > MAX_RESPONSE_BYTES) return undefined;
    bytes = buf;
  } else {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface RawBuyer {
  maskedId: string;
  maskedName?: string | undefined;
}

function extractMaskedBuyer(participants: unknown): RawBuyer | null {
  if (!Array.isArray(participants)) return null;
  for (const entry of participants) {
    if (!isRecord(entry)) continue;
    const role = typeof entry.role === 'string' ? entry.role.toUpperCase() : '';
    if (role !== 'BUYER') continue;
    const maskedId = cleanId(entry.im_user_id) ?? cleanId(entry.user_id) ?? cleanId(entry.buyer_user_id);
    if (!maskedId) continue;
    // Allowlist strictly masked nickname; never read email, phone, or address fields.
    const maskedName = cleanMaskedDisplayName(entry.nickname);
    return { maskedId, ...(maskedName ? { maskedName } : {}) };
  }
  return null;
}

function parseMessageContent(typeRaw: unknown, contentRaw: unknown): { text: string; orderNo?: string | undefined } {
  const msgType = typeof typeRaw === 'string' ? typeRaw.toUpperCase() : 'TEXT';
  let parsed: Record<string, unknown> | null = null;
  if (typeof contentRaw === 'string') {
    const trimmed = contentRaw.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const obj: unknown = JSON.parse(trimmed);
        if (isRecord(obj)) parsed = obj;
      } catch {
        parsed = null;
      }
    }
  } else if (isRecord(contentRaw)) {
    parsed = contentRaw;
  }

  const orderNo = parsed ? (cleanOrderNo(parsed.order_id) ?? cleanOrderNo(parsed.orderId)) : undefined;
  if (msgType === 'TEXT') {
    const text = parsed ? cleanText(parsed.content ?? parsed.text, TEXT_MAX) : cleanText(contentRaw, TEXT_MAX);
    return { text: text || NON_TEXT_PLACEHOLDER, ...(orderNo ? { orderNo } : {}) };
  }
  if (msgType === 'ORDER' || msgType === 'ORDER_CARD') {
    const text = parsed ? cleanText(parsed.content ?? parsed.text, TEXT_MAX) : '';
    const label = orderNo ? `[Đơn hàng TikTok Shop #${orderNo}]` : NON_TEXT_PLACEHOLDER;
    return { text: text || label, ...(orderNo ? { orderNo } : {}) };
  }
  return { text: NON_TEXT_PLACEHOLDER, ...(orderNo ? { orderNo } : {}) };
}

function directionOfSender(sender: unknown): 'in' | 'out' | null {
  if (!isRecord(sender)) return null;
  const role = typeof sender.role === 'string' ? sender.role.toUpperCase() : '';
  if (role === 'BUYER') return 'in';
  if (role === 'SHOP' || role === 'SELLER' || role === 'CUSTOMER_SERVICE') return 'out';
  return null;
}

function classifyApiCode(status: number, code: string): { kind: 'token_expired' | 'permission' | 'rate_limited' | 'bad_request' | 'transient'; code: string } {
  if (status === 429 || code === '36009002') return { kind: 'rate_limited', code: code || 'HTTP_429' };
  if (code === '105002' || code === '101000' || status === 401) return { kind: 'token_expired', code: code || 'HTTP_401' };
  if (code === '105005' || code === '36009043' || code === '36009044' || status === 403) return { kind: 'permission', code: code || 'HTTP_403' };
  if (status >= 300 && status < 400) return { kind: 'bad_request', code: code || `HTTP_${status}` };
  if (status >= 500 || code === '500' || code === '36009001') return { kind: 'transient', code: code || `HTTP_${status}` };
  return { kind: 'bad_request', code: code || `HTTP_${status}` };
}

// Pure parser for TikTok Shop customer-service webhook payloads (tested in unit/DB tests without real network egress).
export function parseTikTokShopConversationNotice(body: Uint8Array): ConversationNotice {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new ConversationNoticeError('malformed');
  }
  if (!isRecord(raw)) throw new ConversationNoticeError('malformed');
  const accountId = cleanId(raw.shop_id);
  if (!accountId) throw new ConversationNoticeError('malformed');
  const data = isRecord(raw.data) ? raw.data : null;
  if (!data) return { accountId, events: [] };

  const threadId = cleanId(data.conversation_id);
  const messageId = cleanId(data.message_id);
  const ts = unixSecondsToIso(data.create_time ?? raw.timestamp);
  const direction = directionOfSender(data.sender) ?? (data.is_buyer === true ? 'in' : data.is_buyer === false ? 'out' : null);
  const buyerId =
    cleanId(isRecord(data.buyer) ? data.buyer.im_user_id ?? data.buyer.user_id : undefined) ??
    cleanId(isRecord(data.sender) && direction === 'in' ? data.sender.im_user_id ?? data.sender.user_id : undefined) ??
    cleanId(data.buyer_user_id);
  if (!threadId || !messageId || !ts || !direction || !buyerId) {
    throw new ConversationNoticeError('malformed');
  }

  const buyerName = cleanMaskedDisplayName(
    (isRecord(data.buyer) ? data.buyer.nickname : undefined) ?? (isRecord(data.sender) && direction === 'in' ? data.sender.nickname : undefined),
  );
  const parsed = parseMessageContent(data.type, data.content);
  const orderNo = cleanOrderNo(data.order_id) ?? cleanOrderNo(data.related_order_id) ?? parsed.orderNo;

  const event: InboundConversationEvent = {
    kind: 'direct',
    threadId,
    messageId,
    direction,
    contact: { id: buyerId, ...(buyerName ? { name: buyerName } : {}) },
    text: parsed.text,
    at: ts.iso,
    ...(orderNo ? { marketplaceOrderNo: orderNo } : {}),
  };
  return { accountId, events: [event] };
}

export class TikTokShopConversations implements ConversationAdapter {
  readonly provider = TIKTOK_SHOP_PROVIDER;
  private readonly fetchFn: TikTokShopConversationOptions['fetch'];
  private readonly resolveSecret: TikTokShopConversationOptions['resolveSecret'];
  private readonly now: () => Date;

  constructor(options: TikTokShopConversationOptions) {
    this.fetchFn = options.fetch;
    this.resolveSecret = options.resolveSecret;
    this.now = options.now ?? (() => new Date());
  }

  private async callApi(
    secret: TikTokShopChatSecret,
    method: 'GET' | 'POST',
    path: string,
    query: Readonly<Record<string, string>>,
    bodyObj?: Record<string, unknown>,
  ): Promise<{ ok: true; data: unknown } | { ok: false; status: number; code: string; network: boolean }> {
    const timestamp = String(Math.floor(this.now().getTime() / 1000));
    const fullQuery: Record<string, string> = {
      ...query,
      app_key: secret.appKey,
      shop_cipher: secret.shopCipher,
      timestamp,
    };
    const bodyText = method === 'POST' ? JSON.stringify(bodyObj ?? {}) : null;
    const sign = signTikTokShopConversationRequest(secret.appSecret, path, fullQuery, bodyText);
    const url = `https://${TIKTOK_SHOP_API_HOST}${path}?${new URLSearchParams({ ...fullQuery, sign }).toString()}`;
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-tts-access-token': secret.accessToken,
        },
        ...(bodyText === null ? {} : { body: bodyText }),
      });
    } catch {
      return { ok: false, status: 0, code: 'NETWORK', network: true };
    }
    const answer = await readCappedJson(response);
    const code = isRecord(answer) && (typeof answer.code === 'number' || typeof answer.code === 'string') ? String(answer.code) : '';
    if (!response.ok || code !== '0') {
      return { ok: false, status: response.status, code, network: false };
    }
    return { ok: true, data: isRecord(answer) ? answer.data : undefined };
  }

  async history(input: ConversationHistoryInput): Promise<ConversationHistoryResult> {
    if (input.scopes && !input.scopes.includes(TIKTOK_SHOP_CS_READ_SCOPE)) {
      return { kind: 'failed', retry: false, code: 'MISSING_SCOPE' };
    }
    const secret = parseSecret(input.secret, this.resolveSecret);
    if (!secret) return { kind: 'failed', retry: false, code: 'BAD_SECRET' };

    const nowMs = this.now().getTime();
    const sinceMs = input.since.getTime();
    const maxChats = Math.max(1, Math.min(input.maxChats, MAX_CONVERSATION_PAGES * CONVERSATION_PAGE_SIZE));
    const events: InboundConversationEvent[] = [];
    let chatsSeen = 0;
    let oldestMs: number | null = null;
    let listComplete = false;
    let messagesTruncated = false;
    let pageToken: string | null = null;

    for (let page = 0; page < MAX_CONVERSATION_PAGES && chatsSeen < maxChats; page++) {
      const query: Record<string, string> = {
        page_size: String(Math.min(CONVERSATION_PAGE_SIZE, maxChats - chatsSeen)),
        ...(pageToken ? { page_token: pageToken } : {}),
      };
      const listed = await this.callApi(secret, 'GET', CONVERSATIONS_PATH, query);
      if (!listed.ok) {
        if (listed.network) return { kind: 'failed', retry: true, code: 'NETWORK' };
        const classified = classifyApiCode(listed.status, listed.code);
        if (classified.kind === 'rate_limited') {
          return { kind: 'failed', retry: true, code: classified.code, quotaUntil: new Date(nowMs + RATE_LIMIT_BACKOFF_MS) };
        }
        return { kind: 'failed', retry: classified.kind === 'transient', code: classified.code };
      }

      const data = isRecord(listed.data) ? listed.data : null;
      if (!data || !Array.isArray(data.conversations)) {
        return { kind: 'failed', retry: true, code: 'MALFORMED_RESPONSE' };
      }
      const conversations = data.conversations;
      let datedOnPage = 0;
      let olderOnPage = 0;

      for (const conv of conversations) {
        if (chatsSeen >= maxChats) break;
        if (!isRecord(conv)) continue;
        const threadId = cleanId(conv.id);
        if (!threadId) continue;
        const latestMsgTime = isRecord(conv.latest_message) ? conv.latest_message.create_time : undefined;
        const updated = unixSecondsToIso(conv.update_time ?? conv.latest_message_time ?? latestMsgTime);
        if (updated) {
          datedOnPage += 1;
          if (updated.ms < sinceMs) {
            olderOnPage += 1;
            continue;
          }
        }
        const buyer = extractMaskedBuyer(conv.participants);
        if (!buyer) continue;
        const threadOrderNo = cleanOrderNo(conv.order_id) ?? cleanOrderNo(conv.related_order_id);
        chatsSeen += 1;

        const msgPath = `${CONVERSATIONS_PATH}/${encodeURIComponent(threadId)}/messages`;
        let msgPageToken: string | null = null;
        let chatMessagesComplete = false;
        for (let msgPage = 0; msgPage < MAX_MESSAGE_PAGES_PER_CHAT; msgPage++) {
          const msgRes = await this.callApi(secret, 'GET', msgPath, {
            page_size: String(MESSAGE_PAGE_SIZE),
            sort_order: 'DESC',
            ...(msgPageToken ? { page_token: msgPageToken } : {}),
          });
          if (!msgRes.ok) {
            if (msgRes.network) return { kind: 'failed', retry: true, code: 'NETWORK' };
            const classified = classifyApiCode(msgRes.status, msgRes.code);
            if (classified.kind === 'rate_limited') {
              return { kind: 'failed', retry: true, code: classified.code, quotaUntil: new Date(nowMs + RATE_LIMIT_BACKOFF_MS) };
            }
            return { kind: 'failed', retry: classified.kind === 'transient', code: classified.code };
          }

          const msgData = isRecord(msgRes.data) ? msgRes.data : null;
          if (!msgData || !Array.isArray(msgData.messages)) {
            return { kind: 'failed', retry: true, code: 'MALFORMED_RESPONSE' };
          }
          const messages = msgData.messages;
          let msgDatedOnPage = 0;
          let msgOlderOnPage = 0;
          for (const msg of messages) {
            if (!isRecord(msg)) continue;
            const messageId = cleanId(msg.id);
            const sent = unixSecondsToIso(msg.create_time);
            const direction = directionOfSender(msg.sender);
            if (!messageId || !sent || !direction) continue;
            msgDatedOnPage += 1;
            if (sent.ms < sinceMs) {
              msgOlderOnPage += 1;
              continue;
            }
            if (oldestMs === null || sent.ms < oldestMs) oldestMs = sent.ms;
            const parsed = parseMessageContent(msg.type, msg.content);
            const orderNo = cleanOrderNo(msg.order_id) ?? parsed.orderNo ?? threadOrderNo;
            events.push({
              kind: 'direct',
              threadId,
              messageId,
              direction,
              contact: { id: buyer.maskedId, ...(buyer.maskedName ? { name: buyer.maskedName } : {}) },
              text: parsed.text,
              at: sent.iso,
              ...(orderNo ? { marketplaceOrderNo: orderNo } : {}),
            });
          }

          const nextMsg = typeof msgData.next_page_token === 'string' && msgData.next_page_token.trim() !== '' ? msgData.next_page_token.trim() : null;
          const allMsgOlder = msgDatedOnPage > 0 && msgOlderOnPage === msgDatedOnPage;
          if (allMsgOlder || !nextMsg || messages.length === 0) {
            chatMessagesComplete = true;
            break;
          }
          msgPageToken = nextMsg;
        }
        if (!chatMessagesComplete) messagesTruncated = true;
      }

      const next = typeof data.next_page_token === 'string' && data.next_page_token.trim() !== '' ? data.next_page_token.trim() : null;
      const allOlder = datedOnPage > 0 && olderOnPage === datedOnPage;
      if (allOlder || !next || conversations.length === 0) {
        listComplete = true;
        break;
      }
      pageToken = next;
    }

    return {
      kind: 'ok',
      events,
      complete: listComplete && !messagesTruncated,
      oldest: oldestMs === null ? null : new Date(oldestMs).toISOString(),
    };
  }

  async reply(input: ConversationReplyInput): Promise<ConversationCallResult> {
    if (input.kind !== 'direct') return { kind: 'rejected', error: 'bad_request', code: 'UNSUPPORTED_KIND' };
    if (!ID_RE.test(input.threadId)) return { kind: 'rejected', error: 'bad_request', code: 'BAD_THREAD_ID' };
    const text = input.text.replaceAll('\u0000', '').trim();
    if (!text || text.length > TIKTOK_SHOP_REPLY_MAX) {
      return { kind: 'rejected', error: 'bad_request', code: 'TEXT_LENGTH' };
    }
    const secret = parseSecret(input.secret, this.resolveSecret);
    if (!secret) return { kind: 'rejected', error: 'token_expired', code: 'BAD_SECRET' };

    const path = `${CONVERSATIONS_PATH}/${encodeURIComponent(input.threadId)}/messages`;
    const res = await this.callApi(secret, 'POST', path, {}, {
      type: 'TEXT',
      content: JSON.stringify({ content: text }),
    });
    if (!res.ok) {
      if (res.network) return { kind: 'unknown', code: 'NETWORK' };
      const classified = classifyApiCode(res.status, res.code);
      if (classified.kind === 'transient') return { kind: 'unknown', code: classified.code };
      if (classified.kind === 'rate_limited') {
        return { kind: 'rejected', error: 'rate_limited', code: classified.code, retryAt: new Date(this.now().getTime() + REPLY_RATE_LIMIT_RETRY_MS) };
      }
      return { kind: 'rejected', error: classified.kind, code: classified.code };
    }

    const data = isRecord(res.data) ? res.data : null;
    const externalId = cleanId(data?.message_id) ?? cleanId(data?.id);
    if (!externalId) return { kind: 'unknown', code: 'MISSING_MESSAGE_ID' };
    return { kind: 'accepted', externalId };
  }
}
