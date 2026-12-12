// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the TikTok Shop buyer chat adapter (#8186, plan docs/plan/conversations-channels.md section 4.6).
// All HTTP calls are mocked via fetch; zero live network egress.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ConversationNoticeError,
  TIKTOK_SHOP_API_HOST,
  TIKTOK_SHOP_CS_READ_SCOPE,
  TIKTOK_SHOP_CS_WRITE_SCOPE,
  TIKTOK_SHOP_REPLY_MAX,
  TikTokShopConversations,
  parseTikTokShopConversationNotice,
  signTikTokShopConversationRequest,
  type TikTokShopConversationOptions,
} from '../src/index.ts';

const SECRET = JSON.stringify({
  appKey: 'tt-app-key-123',
  appSecret: 'tt-app-secret-456',
  accessToken: 'tt-access-token-789',
  shopCipher: 'TTP_cipher_abc',
  shopId: '74900112233',
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('signTikTokShopConversationRequest (#8186)', () => {
  it('signs sorted query parameters and body with HMAC-SHA256 matching TikTok Shop Open API rules', () => {
    const path = '/customer_service/202309/conversations';
    const query = { timestamp: '1765500000', app_key: 'tt-app-key-123', shop_cipher: 'TTP_cipher_abc', sign: 'ignored' };
    const body = '{"type":"TEXT","content":"{\\"content\\":\\"Xin chao\\"}"}';
    const expectedBase = `tt-app-secret-456${path}app_keytt-app-key-123shop_cipherTTP_cipher_abctimestamp1765500000${body}tt-app-secret-456`;
    const expected = createHmac('sha256', 'tt-app-secret-456').update(expectedBase, 'utf8').digest('hex');
    expect(signTikTokShopConversationRequest('tt-app-secret-456', path, query, body)).toBe(expected);
  });
});

describe('TikTokShopConversations.history (#8186)', () => {
  it('polls buyer conversations, keeps provably masked nicknames, drops unmasked names/emails/phones, and extracts linked order numbers', async () => {
    const calls: Array<{ url: string; token: string | null }> = [];
    const fixedNow = new Date('2026-12-12T10:00:00.000Z');
    const fetchImpl: TikTokShopConversationOptions['fetch'] = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: input, token: headers.get('x-tts-access-token') });
      const parsed = new URL(input);
      if (parsed.pathname === '/customer_service/202309/conversations') {
        return jsonResponse({
          code: 0,
          message: 'Success',
          data: {
            conversations: [
              {
                id: 'conv-tt-1',
                participants: [{ im_user_id: 'buyer_masked_001', role: 'BUYER', nickname: 'b***1' }],
                latest_message: { create_time: 1797069000 },
              },
              {
                id: 'conv-tt-2',
                participants: [{ im_user_id: 'buyer_masked_002', role: 'BUYER', nickname: 'Nguyen Van FullName' }],
                latest_message: { create_time: 1797068900 },
              },
              {
                id: 'conv-tt-3',
                participants: [{ im_user_id: 'buyer_masked_003', role: 'BUYER', nickname: 'b***@example.com' }],
                latest_message: { create_time: 1797068850 },
              },
            ],
            next_page_token: '',
          },
        });
      }
      if (parsed.pathname === '/customer_service/202309/conversations/conv-tt-1/messages') {
        return jsonResponse({
          code: 0,
          message: 'Success',
          data: {
            messages: [
              {
                id: 'msg-1',
                type: 'ORDER_CARD',
                content: JSON.stringify({ order_id: '577123456789012345', text: 'Shop kiem tra giup don nay' }),
                create_time: 1797068950,
                sender: { im_user_id: 'buyer_masked_001', role: 'BUYER', nickname: 'b***1' },
              },
              {
                id: 'msg-2',
                type: 'TEXT',
                content: JSON.stringify({ content: 'Da shop kiem tra ngay a' }),
                create_time: 1797069000,
                sender: { im_user_id: 'seller_001', role: 'CUSTOMER_SERVICE', nickname: 'Shop' },
              },
            ],
          },
        });
      }
      if (parsed.pathname === '/customer_service/202309/conversations/conv-tt-2/messages') {
        return jsonResponse({
          code: 0,
          message: 'Success',
          data: {
            messages: [
              {
                id: 'msg-3',
                type: 'IMAGE',
                content: JSON.stringify({ url: 'https://cdn.example.com/pic.jpg' }),
                create_time: 1797068900,
                sender: { im_user_id: 'buyer_masked_002', role: 'BUYER', nickname: 'Nguyen Van FullName' },
              },
            ],
          },
        });
      }
      if (parsed.pathname === '/customer_service/202309/conversations/conv-tt-3/messages') {
        return jsonResponse({
          code: 0,
          message: 'Success',
          data: {
            messages: [
              {
                id: 'msg-4',
                type: 'TEXT',
                content: JSON.stringify({ content: 'Hoi phi ship' }),
                create_time: 1797068850,
                sender: { im_user_id: 'buyer_masked_003', role: 'BUYER', nickname: 'b***@example.com' },
              },
            ],
          },
        });
      }
      return jsonResponse({ code: 404, message: 'not found' }, 404);
    };

    const adapter = new TikTokShopConversations({ fetch: fetchImpl, now: () => fixedNow });
    const result = await adapter.history({
      externalAccountId: '74900112233',
      secret: SECRET,
      since: new Date('2026-12-12T08:00:00.000Z'),
      maxChats: 50,
      scopes: [TIKTOK_SHOP_CS_READ_SCOPE, TIKTOK_SHOP_CS_WRITE_SCOPE],
    });

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(result.complete).toBe(true);
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(new URL(c.url).host).toBe(TIKTOK_SHOP_API_HOST);
      expect(c.token).toBe('tt-access-token-789');
      expect(new URL(c.url).searchParams.get('sign')).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(result.events).toHaveLength(4);
    expect(result.events[0]).toMatchObject({
      kind: 'direct',
      threadId: 'conv-tt-1',
      messageId: 'msg-1',
      direction: 'in',
      contact: { id: 'buyer_masked_001', name: 'b***1' },
      text: 'Shop kiem tra giup don nay',
      marketplaceOrderNo: '577123456789012345',
    });
    expect(result.events[1]).toMatchObject({
      kind: 'direct',
      threadId: 'conv-tt-1',
      messageId: 'msg-2',
      direction: 'out',
      contact: { id: 'buyer_masked_001', name: 'b***1' },
      text: 'Da shop kiem tra ngay a',
    });
    // Unmasked full names and email-like nicknames are dropped so only masked buyer IDs remain.
    expect(result.events[2]?.contact).toEqual({ id: 'buyer_masked_002' });
    expect(result.events[3]?.contact).toEqual({ id: 'buyer_masked_003' });
  });

  it('paginates messages inside a conversation and sets complete: false when message pages exceed the per-chat cap', async () => {
    const fixedNow = new Date('2026-12-12T10:00:00.000Z');
    let msgPageCalls = 0;
    const adapter = new TikTokShopConversations({
      fetch: async (input) => {
        const parsed = new URL(input);
        if (parsed.pathname === '/customer_service/202309/conversations') {
          return jsonResponse({
            code: 0,
            data: {
              conversations: [
                {
                  id: 'conv-busy',
                  participants: [{ im_user_id: 'buyer_busy', role: 'BUYER', nickname: 'b***9' }],
                  latest_message: { create_time: 1797069000 },
                },
              ],
              next_page_token: '',
            },
          });
        }
        msgPageCalls += 1;
        return jsonResponse({
          code: 0,
          data: {
            messages: [
              {
                id: `msg-p-${msgPageCalls}`,
                type: 'TEXT',
                content: JSON.stringify({ content: `Tin trang ${msgPageCalls}` }),
                create_time: 1797069000 - msgPageCalls,
                sender: { im_user_id: 'buyer_busy', role: 'BUYER', nickname: 'b***9' },
              },
            ],
            next_page_token: `tok-${msgPageCalls + 1}`,
          },
        });
      },
      now: () => fixedNow,
    });

    const result = await adapter.history({
      externalAccountId: '74900112233',
      secret: SECRET,
      since: new Date('2026-12-12T08:00:00.000Z'),
      maxChats: 10,
      scopes: [TIKTOK_SHOP_CS_READ_SCOPE],
    });
    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') return;
    expect(msgPageCalls).toBe(5);
    expect(result.events).toHaveLength(5);
    expect(result.complete).toBe(false);
  });

  it('rejects malformed history pages, enforces MISSING_SCOPE, returns quotaUntil on 429, and aborts oversized streams', async () => {
    const adapterMissing = new TikTokShopConversations({
      fetch: async () => {
        throw new Error('must not call fetch without scope');
      },
    });
    expect(
      await adapterMissing.history({
        externalAccountId: '74900112233',
        secret: SECRET,
        since: new Date('2026-12-12T08:00:00.000Z'),
        maxChats: 20,
        scopes: ['seller.order.read'],
      }),
    ).toEqual({ kind: 'failed', code: 'MISSING_SCOPE', retry: false });

    const fixedNow = new Date('2026-12-12T10:00:00.000Z');
    const adapterRate = new TikTokShopConversations({
      fetch: async () => jsonResponse({ code: 36009002, message: 'rate limit' }, 429),
      now: () => fixedNow,
    });
    const limited = await adapterRate.history({
      externalAccountId: '74900112233',
      secret: SECRET,
      since: new Date('2026-12-12T08:00:00.000Z'),
      maxChats: 20,
      scopes: [TIKTOK_SHOP_CS_READ_SCOPE],
    });
    expect(limited).toMatchObject({ kind: 'failed', retry: true, code: '36009002' });
    if (limited.kind === 'failed') expect(limited.quotaUntil).toBeInstanceOf(Date);

    // Malformed `code: 0` payload missing `conversations` array must fail instead of returning `complete: true`.
    const adapterMalformed = new TikTokShopConversations({
      fetch: async () => jsonResponse({ code: 0, data: { unexpected: true } }),
      now: () => fixedNow,
    });
    expect(
      await adapterMalformed.history({
        externalAccountId: '74900112233',
        secret: SECRET,
        since: new Date('2026-12-12T08:00:00.000Z'),
        maxChats: 20,
        scopes: [TIKTOK_SHOP_CS_READ_SCOPE],
      }),
    ).toEqual({ kind: 'failed', retry: true, code: 'MALFORMED_RESPONSE' });

    // Chunked stream exceeding 1 MiB (with no Content-Length header) is canceled mid-stream.
    let chunksPulled = 0;
    const oversizedAdapter = new TikTokShopConversations({
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new Uint8Array(256 * 1024));
            if (chunksPulled >= 10) controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
      now: () => fixedNow,
    });
    const oversized = await oversizedAdapter.history({
      externalAccountId: '74900112233',
      secret: SECRET,
      since: new Date('2026-12-12T08:00:00.000Z'),
      maxChats: 20,
      scopes: [TIKTOK_SHOP_CS_READ_SCOPE],
    });
    expect(oversized).toMatchObject({ kind: 'failed', retry: false });
    expect(chunksPulled).toBeLessThanOrEqual(6);
  });
});

describe('TikTokShopConversations.reply (#8186)', () => {
  it('sends text-only replies with HMAC signature, rejects overlong or non-direct replies, and maps 5xx to unknown', async () => {
    let sentBody = '';
    const adapter = new TikTokShopConversations({
      fetch: async (_url, init) => {
        sentBody = typeof init?.body === 'string' ? init.body : '';
        return jsonResponse({ code: 0, message: 'Success', data: { message_id: 'tt-out-99' } });
      },
      now: () => new Date('2026-12-12T10:05:00.000Z'),
    });

    const sent = await adapter.reply({
      externalAccountId: '74900112233',
      secret: SECRET,
      kind: 'direct',
      threadId: 'conv-tt-1',
      postId: null,
      contactId: 'buyer_masked_001',
      text: 'Don cua ban da ban giao cho don vi van chuyen a.',
      callKey: 'call-key-1',
    });
    expect(sent).toEqual({ kind: 'accepted', externalId: 'tt-out-99' });
    expect(JSON.parse(sentBody)).toEqual({
      type: 'TEXT',
      content: JSON.stringify({ content: 'Don cua ban da ban giao cho don vi van chuyen a.' }),
    });

    const tooLong = await adapter.reply({
      externalAccountId: '74900112233',
      secret: SECRET,
      kind: 'direct',
      threadId: 'conv-tt-1',
      postId: null,
      contactId: 'buyer_masked_001',
      text: 'a'.repeat(TIKTOK_SHOP_REPLY_MAX + 1),
      callKey: 'call-key-2',
    });
    expect(tooLong).toEqual({ kind: 'rejected', error: 'bad_request', code: 'TEXT_LENGTH' });

    const nonDirect = await adapter.reply({
      externalAccountId: '74900112233',
      secret: SECRET,
      kind: 'comment_thread',
      threadId: 'conv-tt-1',
      postId: 'post-1',
      contactId: 'buyer_masked_001',
      text: 'Hello',
      callKey: 'call-key-3',
    });
    expect(nonDirect).toEqual({ kind: 'rejected', error: 'bad_request', code: 'UNSUPPORTED_KIND' });

    const ambiguousAdapter = new TikTokShopConversations({
      fetch: async () => new Response('Bad Gateway', { status: 502 }),
    });
    const unknown = await ambiguousAdapter.reply({
      externalAccountId: '74900112233',
      secret: SECRET,
      kind: 'direct',
      threadId: 'conv-tt-1',
      postId: null,
      contactId: 'buyer_masked_001',
      text: 'Xin chao',
      callKey: 'call-key-4',
    });
    expect(unknown).toEqual({ kind: 'unknown', code: 'HTTP_502' });
  });
});

describe('parseTikTokShopConversationNotice (#8186)', () => {
  it('parses inbound buyer messages with masked IDs and order link, drops unmasked names, and rejects malformed payloads', () => {
    const payload = Buffer.from(
      JSON.stringify({
        shop_id: '74900112233',
        timestamp: 1797069000,
        data: {
          conversation_id: 'conv-tt-1',
          message_id: 'msg-w-1',
          type: 'TEXT',
          content: JSON.stringify({ content: 'Khi nao giao hang?' }),
          order_id: '577123456789012345',
          create_time: 1797069000,
          sender: { im_user_id: 'buyer_masked_001', role: 'BUYER', nickname: 'b***1' },
        },
      }),
      'utf8',
    );
    const notice = parseTikTokShopConversationNotice(payload);
    expect(notice.accountId).toBe('74900112233');
    expect(notice.events).toHaveLength(1);
    expect(notice.events[0]).toMatchObject({
      kind: 'direct',
      threadId: 'conv-tt-1',
      messageId: 'msg-w-1',
      direction: 'in',
      contact: { id: 'buyer_masked_001', name: 'b***1' },
      text: 'Khi nao giao hang?',
      marketplaceOrderNo: '577123456789012345',
    });

    const unmaskedPayload = Buffer.from(
      JSON.stringify({
        shop_id: '74900112233',
        timestamp: 1797069000,
        data: {
          conversation_id: 'conv-tt-2',
          message_id: 'msg-w-2',
          type: 'TEXT',
          content: JSON.stringify({ content: 'Alo shop' }),
          create_time: 1797069000,
          sender: { im_user_id: 'buyer_masked_002', role: 'BUYER', nickname: 'Tran Thi Unmasked' },
        },
      }),
      'utf8',
    );
    const unmaskedNotice = parseTikTokShopConversationNotice(unmaskedPayload);
    expect(unmaskedNotice.events[0]?.contact).toEqual({ id: 'buyer_masked_002' });

    expect(() => parseTikTokShopConversationNotice(Buffer.from('not-json', 'utf8'))).toThrow(ConversationNoticeError);
    expect(() => parseTikTokShopConversationNotice(Buffer.from(JSON.stringify({ data: {} }), 'utf8'))).toThrow(ConversationNoticeError);
  });
});
