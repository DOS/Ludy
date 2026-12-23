// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FACEBOOK_MAX_NOTICE_BYTES,
  FACEBOOK_MEDIA_HOSTS,
  FacebookPagePublisher,
  INSTAGRAM_MEDIA_HOSTS,
  InstagramPublisher,
  mediaHostAllowed,
  metaSignatureOk,
  parseFacebookNotice,
  parseFacebookNotices,
  parseInstagramNotice,
  parseInstagramNotices,
  platformUserHash,
  type Fetch,
} from '../src/index.ts';

const SECRET = 's'.repeat(32);
const PAGE_ID = '100200300400500';
const POST_ID = `${PAGE_ID}_900800700600500`;
const TOKEN = JSON.stringify({ accessToken: 'p'.repeat(24) });

function sign(raw: string | Uint8Array, secret = SECRET): string {
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
  return `sha256=${createHmac('sha256', secret).update(bytes).digest('hex')}`;
}

describe('metaSignatureOk & platformUserHash (#2307)', () => {
  it('verifies X-Hub-Signature-256 over the exact raw bytes in constant time and supports appSecretPrevious', () => {
    const raw = JSON.stringify({ object: 'page', entry: [] });
    const bytes = new TextEncoder().encode(raw);
    const sig = sign(bytes);
    expect(metaSignatureOk({ appSecret: SECRET, body: bytes, header: sig })).toBe(true);
    expect(metaSignatureOk({ appSecret: SECRET, body: bytes, header: `  ${sig}  ` })).toBe(true);
    expect(metaSignatureOk({ appSecret: 'n'.repeat(24), appSecretPrevious: SECRET, body: bytes, header: sig })).toBe(true);
    expect(metaSignatureOk({ appSecret: 'w'.repeat(24), body: bytes, header: sig })).toBe(false);
    expect(metaSignatureOk({ appSecret: SECRET, body: new TextEncoder().encode(`${raw} `), header: sig })).toBe(false);
    expect(metaSignatureOk({ appSecret: SECRET, body: bytes, header: sig.slice(7) })).toBe(false);
    expect(metaSignatureOk({ appSecret: SECRET, body: bytes, header: sig.toUpperCase() })).toBe(false);
    expect(metaSignatureOk({ appSecret: '', body: bytes, header: sig })).toBe(false);
    expect(metaSignatureOk({ appSecret: SECRET, body: new Uint8Array(FACEBOOK_MAX_NOTICE_BYTES + 1), header: sig })).toBe(false);
  });

  it('computes the same keyed hash as @ludy/ad-platform for Meta data deletion', () => {
    expect(platformUserHash(SECRET, '123456789012345')).toBe(
      createHmac('sha256', SECRET).update('ludy.ads.meta_ads.user:123456789012345').digest('hex'),
    );
  });
});

describe('parseFacebookNotices (#2307)', () => {
  it('parses add, edited, remove, hide and unhide comment events and groups by Page', () => {
    const now = 1762000200 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000100,
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_111',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000010,
                message: 'Cho mình hỏi giá bánh nhé',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_112',
                post_id: POST_ID,
                parent_id: '900800700600500_111',
                created_time: 1762000020,
                message: 'Dạ tiệm gửi bảng giá ạ',
                from: { id: PAGE_ID, name: 'Tiệm Bánh An Nhiên' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'edited',
                comment_id: '900800700600500_111',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000030,
                message: 'Cho mình hỏi giá bánh kem nhé',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'hide',
                comment_id: '900800700600500_111',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000040,
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'unhide',
                comment_id: '900800700600500_111',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000050,
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'remove',
                comment_id: '900800700600500_111',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000061,
              },
            },
            // Non-comment feed item is ignored.
            {
              field: 'feed',
              value: { item: 'like', verb: 'add', post_id: POST_ID, created_time: 1762000070 },
            },
          ],
        },
      ],
    };
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    const notices = parseFacebookNotices(raw, now);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.accountId).toBe(PAGE_ID);
    expect(notices[0]?.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_111',
        direction: 'in',
        contact: { id: '777888999', name: 'Nguyễn Lan' },
        text: 'Cho mình hỏi giá bánh nhé',
        at: new Date(1762000010 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_112',
        direction: 'out',
        contact: { id: 'commenter:900800700600500_111' },
        text: 'Dạ tiệm gửi bảng giá ạ',
        at: new Date(1762000020 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_111',
        direction: 'in',
        edited: true,
        contact: { id: '777888999', name: 'Nguyễn Lan' },
        text: 'Cho mình hỏi giá bánh kem nhé',
        at: new Date(1762000030 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_111',
        direction: 'in',
        hiddenOnly: true,
        hidden: true,
        contact: { id: 'commenter:900800700600500_111' },
        text: '',
        at: new Date(1762000040 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_111',
        direction: 'in',
        hiddenOnly: true,
        hidden: false,
        contact: { id: 'commenter:900800700600500_111' },
        text: '',
        at: new Date(1762000050 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        messageId: '900800700600500_111',
        direction: 'in',
        removed: true,
        contact: { id: 'commenter:900800700600500_111' },
        text: '',
        at: new Date(1762000061 * 1000).toISOString(),
      },
    ]);
    expect(parseFacebookNotice(raw, now).accountId).toBe(PAGE_ID);
  });
});

describe('FacebookPageConversations adapter (#2307)', () => {
  it('replies to a comment, hides and unhides a comment, subscribes the Page, and reconciles recent comments', async () => {
    const calls: { method: string; url: URL; form: URLSearchParams }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? 'GET';
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      calls.push({ method, url, form });
      if (method === 'POST' && url.pathname === '/v24.0/900800700600500_111/comments') {
        return new Response(JSON.stringify({ id: '900800700600500_222' }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === '/v24.0/900800700600500_111') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/v24.0/${PAGE_ID}/published_posts`) {
        return new Response(JSON.stringify({ data: [{ id: POST_ID }] }), { status: 200 });
      }
      if (method === 'GET' && url.pathname === `/v24.0/${POST_ID}/comments`) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '900800700600500_111',
                message: 'Bình luận từ lịch sử',
                created_time: '2026-11-04T10:00:00+0000',
                from: { id: '777888999', name: 'Nguyễn Lan' },
                is_hidden: false,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected', code: 1 } }), { status: 500 });
    };

    const publisher = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl);
    const conversations = publisher.conversations;
    expect(conversations).toBeDefined();

    const replied = await conversations!.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'comment_thread',
      threadId: '900800700600500_111',
      postId: POST_ID,
      contactId: '777888999',
      text: 'Cảm ơn bạn đã nhắn tiệm!',
      callKey: 'call-reply-1',
    });
    expect(replied).toEqual({ kind: 'accepted', externalId: '900800700600500_222' });
    expect(calls[0]?.form.get('message')).toBe('Cảm ơn bạn đã nhắn tiệm!');

    const hidden = await conversations!.hide!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      externalMessageId: '900800700600500_111',
      hidden: true,
      callKey: 'call-hide-1',
    });
    expect(hidden).toEqual({ kind: 'done' });
    expect(calls[1]?.form.get('is_hidden')).toBe('true');

    const history = await conversations!.history!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
    });
    expect(history).toEqual({
      kind: 'ok',
      complete: true,
      oldest: '2026-11-04T10:00:00.000Z',
      events: [
        {
          kind: 'comment_thread',
          threadId: '900800700600500_111',
          postId: POST_ID,
          messageId: '900800700600500_111',
          direction: 'in',
          hidden: false,
          contact: { id: '777888999', name: 'Nguyễn Lan' },
          text: 'Bình luận từ lịch sử',
          at: '2026-11-04T10:00:00.000Z',
        },
      ],
    });
  });

  it('maps Graph error codes to rejected and unknown ConversationCallResult / ConversationHideResult', async () => {
    const makeAdapter = (status: number, body: unknown) =>
      new FacebookPagePublisher(
        { appSecret: SECRET },
        async () => new Response(JSON.stringify(body), { status }),
      ).conversations!;

    expect(
      await makeAdapter(400, { error: { message: 'Invalid OAuth access token.', code: 190 } }).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        contactId: '777888999',
        text: 'Hi',
        callKey: 'call-1',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'token_expired', code: '190' });

    expect(
      await makeAdapter(400, { error: { message: 'Permissions error', code: 200 } }).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        contactId: '777888999',
        text: 'Hi',
        callKey: 'call-2',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'permission', code: '200' });

    expect(
      await makeAdapter(429, { error: { message: 'Application request limit reached', code: 4 } }).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'comment_thread',
        threadId: '900800700600500_111',
        postId: POST_ID,
        contactId: '777888999',
        text: 'Hi',
        callKey: 'call-3',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'rate_limited', code: '4' });

    expect(
      await makeAdapter(400, { error: { message: 'Unsupported post request. Object with ID does not exist', code: 100 } }).hide!({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        externalMessageId: '900800700600500_111',
        hidden: true,
        callKey: 'call-4',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: '100' });
  });

  it('parses Messenger messages, message_echoes, is_deleted, attachments, and ignores standby (#2308)', () => {
    const now = 1762000500 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000400 * 1000,
          messaging: [
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000401 * 1000,
              message: {
                mid: 'm_inbound_1',
                text: 'Chào shop, mình muốn đặt bánh sinh nhật',
                attachments: [
                  {
                    type: 'image',
                    payload: { url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123' },
                  },
                ],
              },
            },
            {
              sender: { id: PAGE_ID },
              recipient: { id: 'psid-customer-1' },
              timestamp: 1762000402 * 1000,
              message: {
                mid: 'm_echo_1',
                is_echo: true,
                text: 'Dạ shop chào bạn ạ!',
              },
            },
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000403 * 1000,
              message: {
                mid: 'm_inbound_1',
                is_deleted: true,
              },
            },
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000404 * 1000,
              message: {
                mid: 'm_sticker_1',
                attachments: [{ type: 'audio', payload: { url: 'https://lookaside.fbsbx.com/audio.mp3' } }],
              },
            },
            // Delivery/read notice without message is ignored.
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000405 * 1000,
              delivery: { mids: ['m_echo_1'], watermark: 1762000405 * 1000 },
            },
          ],
          standby: [
            {
              sender: { id: 'psid-customer-2' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000406 * 1000,
              message: { mid: 'm_standby_ignored', text: 'Should be ignored while in standby' },
            },
          ],
        },
      ],
    };

    const notices = parseFacebookNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.events).toEqual([
      {
        kind: 'direct',
        threadId: 'psid-customer-1',
        messageId: 'm_inbound_1',
        direction: 'in',
        contact: { id: 'psid-customer-1' },
        text: 'Chào shop, mình muốn đặt bánh sinh nhật',
        attachments: [{ kind: 'image', url: 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123' }],
        at: new Date(1762000401 * 1000).toISOString(),
      },
      {
        kind: 'direct',
        threadId: 'psid-customer-1',
        messageId: 'm_echo_1',
        direction: 'out',
        contact: { id: 'psid-customer-1' },
        text: 'Dạ shop chào bạn ạ!',
        at: new Date(1762000402 * 1000).toISOString(),
      },
      {
        kind: 'direct',
        threadId: 'psid-customer-1',
        messageId: 'm_inbound_1',
        direction: 'in',
        removed: true,
        contact: { id: 'psid-customer-1' },
        text: '',
        at: new Date(1762000403 * 1000).toISOString(),
      },
      {
        kind: 'direct',
        threadId: 'psid-customer-1',
        messageId: 'm_sticker_1',
        direction: 'in',
        contact: { id: 'psid-customer-1' },
        text: '[Khách gửi tin nhắn thoại]',
        attachments: [{ kind: 'audio', url: 'https://lookaside.fbsbx.com/audio.mp3' }],
        at: new Date(1762000404 * 1000).toISOString(),
      },
    ]);
  });

  it('parses Messenger audio, video and file attachments (#9833)', () => {
    const now = 1762000500 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000400 * 1000,
          messaging: [
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000410 * 1000,
              message: {
                mid: 'm_file_1',
                attachments: [{ type: 'file', payload: { url: 'https://lookaside.fbsbx.com/files/bao-gia.pdf', name: 'bao-gia.pdf' } }],
              },
            },
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000411 * 1000,
              message: {
                mid: 'm_video_1',
                attachments: [{ type: 'video', payload: { url: 'https://video.xx.fbcdn.net/clip.mp4' } }],
              },
            },
            {
              sender: { id: 'psid-customer-1' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000412 * 1000,
              message: {
                mid: 'm_fallback_1',
                attachments: [{ type: 'location', payload: { url: 'https://lookaside.fbsbx.com/loc' } }],
              },
            },
          ],
        },
      ],
    };
    const [notice] = parseFacebookNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notice?.events.map((e) => [e.messageId, e.text, e.attachments])).toEqual([
      ['m_file_1', '[Khách gửi tệp]', [{ kind: 'file', url: 'https://lookaside.fbsbx.com/files/bao-gia.pdf', fileName: 'bao-gia.pdf' }]],
      ['m_video_1', '[Khách gửi video]', [{ kind: 'video', url: 'https://video.xx.fbcdn.net/clip.mp4' }]],
      ['m_fallback_1', '[Khách gửi tin nhắn đính kèm]', undefined],
    ]);
  });

  it('sends Messenger RESPONSE within 24h, HUMAN_AGENT up to 7d, private reply by comment_id, and maps Messenger subcodes (#2308)', async () => {
    const psid = '700800900100200';
    const sentPayloads: Record<string, unknown>[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/messages`) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        sentPayloads.push(body);
        return new Response(JSON.stringify({ recipient_id: psid, message_id: `m_out_${sentPayloads.length}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected', code: 1 } }), { status: 500 });
    };
    const conversations = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!;

    // 1. Within 24h -> RESPONSE
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
    const res24h = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'Dạ tiệm gửi báo giá ạ',
      lastInboundAt: twoHoursAgo,
      callKey: 'dm-1',
    });
    expect(res24h).toEqual({ kind: 'accepted', externalId: 'm_out_1' });
    expect(sentPayloads[0]).toEqual({
      recipient: { id: psid },
      messaging_type: 'RESPONSE',
      message: { text: 'Dạ tiệm gửi báo giá ạ' },
    });

    // 2. Between 24h and 7d -> MESSAGE_TAG + HUMAN_AGENT
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
    const res7d = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'Tiệm cập nhật đơn hàng của bạn ạ',
      lastInboundAt: threeDaysAgo,
      callKey: 'dm-2',
    });
    expect(res7d).toEqual({ kind: 'accepted', externalId: 'm_out_2' });
    expect(sentPayloads[1]).toEqual({
      recipient: { id: psid },
      messaging_type: 'MESSAGE_TAG',
      tag: 'HUMAN_AGENT',
      message: { text: 'Tiệm cập nhật đơn hàng của bạn ạ' },
    });

    // 3. Past 7d -> rejected locally with FB_WINDOW_CLOSED
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
    const resClosed = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'Quá hạn 7 ngày',
      lastInboundAt: eightDaysAgo,
      callKey: 'dm-3',
    });
    expect(resClosed).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_WINDOW_CLOSED' });

    // 3b. Missing/invalid lastInboundAt on an outbound-only thread -> rejected locally with FB_WINDOW_CLOSED (never silently sends RESPONSE)
    expect(
      await conversations.reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'direct',
        threadId: psid,
        postId: null,
        contactId: psid,
        text: 'Outbound only thread',
        lastInboundAt: null,
        callKey: 'dm-null',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_WINDOW_CLOSED' });
    expect(sentPayloads).toHaveLength(2);

    // 4. Private reply to comment (`threadId: "private:<comment_id>"`) returns recipientId for linking customer answers
    const resPriv = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: 'private:900800700600500_111',
      postId: POST_ID,
      contactId: '777888999',
      text: 'Chào bạn, tiệm nhắn riêng báo giá nhé!',
      callKey: 'priv-1',
    });
    expect(resPriv).toEqual({ kind: 'accepted', externalId: 'm_out_3', recipientId: psid });
    expect(sentPayloads[2]).toEqual({
      recipient: { comment_id: '900800700600500_111' },
      message: { text: 'Chào bạn, tiệm nhắn riêng báo giá nhé!' },
    });

    // 5. >2000 chars rejected locally
    const resTooLong = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'x'.repeat(2001),
      lastInboundAt: twoHoursAgo,
      callKey: 'dm-long',
    });
    expect(resTooLong).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_TEXT_LENGTH' });

    // 6. Messenger Graph subcodes map to structured rejection reasons
    const makeErrAdapter = (code: number, error_subcode?: number) =>
      new FacebookPagePublisher(
        { appSecret: SECRET },
        async () => new Response(JSON.stringify({ error: { message: 'Messenger error', code, ...(error_subcode ? { error_subcode } : {}) } }), { status: 400 }),
      ).conversations!;

    expect(
      await makeErrAdapter(10, 2018278).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'direct',
        threadId: psid,
        postId: null,
        contactId: psid,
        text: 'Hi',
        lastInboundAt: twoHoursAgo,
        callKey: 'err-win',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_WINDOW_CLOSED' });

    expect(
      await makeErrAdapter(100, 10900).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'direct',
        threadId: 'private:900800700600500_111',
        postId: POST_ID,
        contactId: '777888999',
        text: 'Hi',
        callKey: 'err-priv',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_PRIVATE_REPLIED' });

    expect(
      await makeErrAdapter(551).reply({
        secret: TOKEN,
        externalAccountId: PAGE_ID,
        kind: 'direct',
        threadId: psid,
        postId: null,
        contactId: psid,
        text: 'Hi',
        lastInboundAt: twoHoursAgo,
        callKey: 'err-551',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_RECIPIENT_UNAVAILABLE' });
  });

  it('repairs Messenger-only Page subscriptions during history sync without reading published_posts (#2658)', async () => {
    const calls: Array<{ method: string; path: string; fields: string | null }> = [];
    const fetchOk: Fetch = async (input, init) => {
      const url = new URL(input);
      const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      calls.push({ method: init?.method ?? 'GET', path: url.pathname, fields: form.get('subscribed_fields') });
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      throw new Error(`unexpected call ${init?.method ?? 'GET'} ${url.pathname}`);
    };
    const conversations = new FacebookPagePublisher({ appSecret: SECRET }, fetchOk).conversations!;
    const res = await conversations.history!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_manage_metadata', 'pages_messaging'],
    });
    expect(res).toEqual({ kind: 'ok', events: [], complete: true, oldest: null });
    expect(calls).toEqual([
      { method: 'POST', path: `/v24.0/${PAGE_ID}/subscribed_apps`, fields: 'messages,message_echoes' },
    ]);

    // Transient subscribe failure on Messenger-only grant asks the queue to retry instead of succeeding silently.
    const fetchErr: Fetch = async () => new Response(JSON.stringify({ error: { message: 'temporarily unavailable', code: 2 } }), { status: 503 });
    const errRes = await new FacebookPagePublisher({ appSecret: SECRET }, fetchErr).conversations!.history!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
      scopes: ['pages_manage_metadata', 'pages_messaging'],
    });
    expect(errRes).toMatchObject({ kind: 'failed', retry: true });

    // Combined scopes still fall back from feed,messages,message_echoes -> feed -> messages,message_echoes on permission errors.
    const fallbackFields: string[] = [];
    const fetchFallback: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        const fields = new URLSearchParams(String(init.body ?? '')).get('subscribed_fields') ?? '';
        fallbackFields.push(fields);
        if (fields === 'messages,message_echoes') return new Response(JSON.stringify({ success: true }), { status: 200 });
        return new Response(JSON.stringify({ error: { message: 'permission denied', code: 10 } }), { status: 403 });
      }
      if (url.pathname === `/v24.0/${PAGE_ID}/published_posts`) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`unexpected fallback call ${url.pathname}`);
    };
    const fallbackRes = await new FacebookPagePublisher({ appSecret: SECRET }, fetchFallback).conversations!.history!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
      scopes: ['pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
    });
    expect(fallbackRes).toEqual({ kind: 'ok', events: [], complete: true, oldest: null });
    expect(fallbackFields).toEqual(['feed,messages,message_echoes', 'feed', 'messages,message_echoes']);
  });
});

describe('parseInstagramNotices & InstagramConversations (#2309)', () => {
  const IG_ID = '17841400000000001';
  const IG_MEDIA_ID = '18000000000000099';
  const IG_SECRET = JSON.stringify({ accessToken: 'p'.repeat(24), pageId: PAGE_ID });

  it('parses Instagram comments, live_comments, and direct messages, and ignores standby', () => {
    const now = 1762000600 * 1000;
    const payload = {
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          time: 1762000500,
          changes: [
            {
              field: 'comments',
              value: {
                id: '17900000000000111',
                text: 'Áo này còn size M không shop?',
                timestamp: 1762000501,
                from: { id: '900100200300400', username: 'linh.nguyen' },
                media: { id: IG_MEDIA_ID, media_product_type: 'FEED' },
              },
            },
            {
              field: 'comments',
              value: {
                id: '17900000000000222',
                parent_id: '17900000000000111',
                text: 'Dạ còn bạn nhé!',
                timestamp: 1762000502,
                from: { id: IG_ID, username: 'quan.a' },
                media: { id: IG_MEDIA_ID },
              },
            },
          ],
          messaging: [
            {
              sender: { id: 'igsid-customer-1' },
              recipient: { id: IG_ID },
              timestamp: 1762000505 * 1000,
              message: {
                mid: 'ig_mid_1',
                text: 'Gửi ảnh mẫu giúp mình nhé',
                attachments: [
                  {
                    type: 'image',
                    payload: { url: 'https://scontent.cdninstagram.com/v/t51.2885-15/sample.jpg' },
                  },
                ],
              },
            },
            {
              sender: { id: 'igsid-customer-1' },
              recipient: { id: IG_ID },
              timestamp: 1762000506 * 1000,
              message: {
                mid: 'ig_mid_unsupported',
                is_unsupported: true,
              },
            },
          ],
          standby: [
            {
              sender: { id: 'igsid-customer-2' },
              recipient: { id: IG_ID },
              timestamp: 1762000507 * 1000,
              message: { mid: 'ig_standby_1', text: 'Ignored standby' },
            },
          ],
        },
      ],
    };

    const raw = new TextEncoder().encode(JSON.stringify(payload));
    const notices = parseInstagramNotices(raw, now);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.accountId).toBe(IG_ID);
    expect(notices[0]?.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: '17900000000000111',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000111',
        direction: 'in',
        contact: { id: '900100200300400', name: 'linh.nguyen' },
        text: 'Áo này còn size M không shop?',
        at: new Date(1762000501 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000111',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000222',
        direction: 'out',
        contact: { id: 'commenter:17900000000000111' },
        text: 'Dạ còn bạn nhé!',
        at: new Date(1762000502 * 1000).toISOString(),
      },
      {
        kind: 'direct',
        threadId: 'igsid-customer-1',
        messageId: 'ig_mid_1',
        direction: 'in',
        contact: { id: 'igsid-customer-1' },
        text: 'Gửi ảnh mẫu giúp mình nhé',
        attachments: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/v/t51.2885-15/sample.jpg' }],
        at: new Date(1762000505 * 1000).toISOString(),
      },
      {
        kind: 'direct',
        threadId: 'igsid-customer-1',
        messageId: 'ig_mid_unsupported',
        direction: 'in',
        contact: { id: 'igsid-customer-1' },
        text: '[Khách gửi tin nhắn đính kèm]',
        at: new Date(1762000506 * 1000).toISOString(),
      },
    ]);
    expect(parseInstagramNotice(raw, now).accountId).toBe(IG_ID);
    expect(parseFacebookNotices(raw, now)).toEqual([]);
  });

  it('replies to Instagram comments, DMs (24h/7d/1000-char cap), private replies, hides comments, subscribes Page, and reconciles media comments', async () => {
    const IGSID = '700800900100300';
    const calls: { method: string; path: string; form: URLSearchParams; json: Record<string, unknown> | null; query: URLSearchParams }[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? 'GET';
      const path = url.pathname;
      const contentType = new Headers(init?.headers).get('content-type') ?? '';
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const json = contentType.includes('application/json') && rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      const form = new URLSearchParams(json ? '' : rawBody);
      calls.push({ method, path, form, json, query: url.searchParams });

      if (method === 'POST' && path === '/v24.0/17900000000000111/replies') {
        return new Response(JSON.stringify({ id: '17900000000000333' }), { status: 200 });
      }
      if (method === 'POST' && path === `/v24.0/${IG_ID}/messages`) {
        return new Response(JSON.stringify({ recipient_id: IGSID, message_id: `ig_out_${calls.length}` }), { status: 200 });
      }
      if (method === 'POST' && path === '/v24.0/17900000000000111') {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'POST' && path === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (method === 'GET' && path === `/v24.0/${IG_ID}/media`) {
        return new Response(JSON.stringify({ data: [{ id: IG_MEDIA_ID }] }), { status: 200 });
      }
      if (method === 'GET' && path === `/v24.0/${IG_MEDIA_ID}/comments`) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '17900000000000111',
                text: 'Bình luận gốc trên IG',
                timestamp: '2026-11-04T10:00:00+0000',
                username: 'khach.ig',
                from: { id: '900100200300400', username: 'khach.ig' },
                hidden: false,
                replies: {
                  data: [
                    {
                      id: '17900000000000222',
                      text: 'Shop trả lời trên IG',
                      timestamp: '2026-11-04T10:05:00+0000',
                      username: 'quan.a',
                      from: { id: IG_ID, username: 'quan.a' },
                      hidden: false,
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected', code: 1 } }), { status: 500 });
    };

    const conversations = new InstagramPublisher({ appSecret: SECRET }, fetchImpl).conversations;

    // 1. Public comment reply (up to 2200 chars)
    const commentReply = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'comment_thread',
      threadId: '17900000000000111',
      postId: IG_MEDIA_ID,
      contactId: '900100200300400',
      text: 'Dạ shop còn hàng ạ!',
      callKey: 'ig-c-1',
    });
    expect(commentReply).toEqual({ kind: 'accepted', externalId: '17900000000000333' });
    expect(calls[0]?.form.get('message')).toBe('Dạ shop còn hàng ạ!');

    const commentTooLong = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'comment_thread',
      threadId: '17900000000000111',
      postId: IG_MEDIA_ID,
      contactId: '900100200300400',
      text: 'x'.repeat(2201),
      callKey: 'ig-c-long',
    });
    expect(commentTooLong).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'IG_COMMENT_LENGTH' });

    // 2. Direct message within 24h and between 24h-7d, plus 1000-char limit
    const oneHourAgo = new Date(Date.now() - 3600_000).toISOString();
    const dm24h = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'direct',
      threadId: IGSID,
      postId: null,
      contactId: IGSID,
      text: 'Chào bạn trên Instagram!',
      lastInboundAt: oneHourAgo,
      callKey: 'ig-dm-1',
    });
    expect(dm24h).toEqual({ kind: 'accepted', externalId: 'ig_out_2' });
    expect(calls[1]?.json).toEqual({
      recipient: { id: IGSID },
      messaging_type: 'RESPONSE',
      message: { text: 'Chào bạn trên Instagram!' },
    });

    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const dm7d = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'direct',
      threadId: IGSID,
      postId: null,
      contactId: IGSID,
      text: 'Nhân viên hỗ trợ trả lời sau 24h',
      lastInboundAt: twoDaysAgo,
      callKey: 'ig-dm-2',
    });
    expect(dm7d).toEqual({ kind: 'accepted', externalId: 'ig_out_3' });
    expect(calls[2]?.json).toEqual({
      recipient: { id: IGSID },
      messaging_type: 'MESSAGE_TAG',
      tag: 'HUMAN_AGENT',
      message: { text: 'Nhân viên hỗ trợ trả lời sau 24h' },
    });

    const dmTooLong = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'direct',
      threadId: IGSID,
      postId: null,
      contactId: IGSID,
      text: 'x'.repeat(1001),
      lastInboundAt: oneHourAgo,
      callKey: 'ig-dm-long',
    });
    expect(dmTooLong).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'IG_TEXT_LENGTH' });

    expect(
      await conversations.reply({
        secret: IG_SECRET,
        externalAccountId: IG_ID,
        kind: 'direct',
        threadId: IGSID,
        postId: null,
        contactId: IGSID,
        text: 'Outbound only IG thread',
        lastInboundAt: null,
        callKey: 'ig-dm-null',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'bad_request', code: 'FB_WINDOW_CLOSED' });

    // 3. Private reply to an Instagram comment
    const privReply = await conversations.reply({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      kind: 'direct',
      threadId: 'private:17900000000000111',
      postId: IG_MEDIA_ID,
      contactId: '900100200300400',
      text: 'Shop gửi báo giá qua tin nhắn riêng nhé!',
      callKey: 'ig-priv-1',
    });
    expect(privReply).toEqual({ kind: 'accepted', externalId: 'ig_out_4', recipientId: IGSID });
    expect(calls[3]?.json).toEqual({
      recipient: { comment_id: '17900000000000111' },
      message: { text: 'Shop gửi báo giá qua tin nhắn riêng nhé!' },
    });

    // 4. Hide comment (`hide=true`)
    const hidden = await conversations.hide!({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      externalMessageId: '17900000000000111',
      hidden: true,
      callKey: 'ig-hide-1',
    });
    expect(hidden).toEqual({ kind: 'done' });
    expect(calls[4]?.form.get('hide')).toBe('true');

    // 5. Subscribe linked Facebook Page
    const sub = await conversations.subscribe({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
    });
    expect(sub).toEqual({ ok: true });
    expect(calls[5]?.path).toBe(`/v24.0/${PAGE_ID}/subscribed_apps`);
    expect(calls[5]?.form.get('subscribed_fields')).toBe('feed,messages,message_echoes');

    // 6. History reconciliation
    const history = await conversations.history!({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
    });
    expect(history).toEqual({
      kind: 'ok',
      complete: true,
      oldest: '2026-11-04T10:00:00.000Z',
      events: [
        {
          kind: 'comment_thread',
          threadId: '17900000000000111',
          postId: IG_MEDIA_ID,
          messageId: '17900000000000111',
          direction: 'in',
          hidden: false,
          contact: { id: '900100200300400', name: 'khach.ig' },
          text: 'Bình luận gốc trên IG',
          at: '2026-11-04T10:00:00.000Z',
        },
        {
          kind: 'comment_thread',
          threadId: '17900000000000111',
          postId: IG_MEDIA_ID,
          messageId: '17900000000000222',
          direction: 'out',
          hidden: false,
          contact: { id: 'commenter:17900000000000111' },
          text: 'Shop trả lời trên IG',
          at: '2026-11-04T10:05:00.000Z',
        },
      ],
    });
  });
});

describe('Facebook and Instagram comment images (#3300)', () => {
  const IG_ID = '17841400000000001';
  const IG_MEDIA_ID = '18000000000000099';
  const IG_SECRET = JSON.stringify({ accessToken: 'p'.repeat(24), pageId: PAGE_ID });

  it('extracts customer image URLs on Facebook feed comment webhooks and keeps placeholders for non-images, bad URLs, and Page comments', () => {
    const now = 1762000700 * 1000;
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000600,
          changes: [
            // 1. Photo-only customer comment (`value.photo`) -> '[Khách gửi ảnh]' + attachment
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_301',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000601,
                photo: 'https://scontent.xx.fbcdn.net/v/t39.30808-6/photo-only.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 2. Customer comment with text and `value.photo` -> keeps text + attachment
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_302',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000602,
                message: 'Mẫu này còn không shop?',
                photo: 'https://scontent-hkg4-1.xx.fbcdn.net/v/with-text.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 3. Customer comment with Graph `attachment` album + duplicate URLs + >5 cap + non-photo child skipped
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_303',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000603,
                photo: 'https://scontent.xx.fbcdn.net/v/a1.jpg',
                attachment: {
                  type: 'album',
                  subattachments: {
                    data: [
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a1.jpg' } } },
                      { type: 'video', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/video-thumb.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a2.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a3.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a4.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a5.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/a6-dropped.jpg' } } },
                    ],
                  },
                },
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 4. Customer comment with messaging-style `attachments` array
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_304',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000604,
                attachments: [
                  { type: 'image', payload: { url: 'https://lookaside.fbsbx.com/comment-img.png' } },
                  { type: 'audio', payload: { url: 'https://lookaside.fbsbx.com/comment-audio.mp3' } },
                ],
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 5. Video comment carrying both `video` and a `photo` poster thumbnail -> placeholder only, no attachment
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_305',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000605,
                video: 'https://video.xx.fbcdn.net/v/clip.mp4',
                photo: 'https://scontent.xx.fbcdn.net/v/video-poster.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 6. Non-image Graph attachments (sticker, share, animated_image_share) -> placeholder only
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_306',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000606,
                attachment: { type: 'sticker', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/sticker.png' } } },
                photo: 'https://scontent.xx.fbcdn.net/v/sticker-fallback.png',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_307',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000607,
                attachment: { type: 'share', media: { image: { src: 'https://external.xx.fbcdn.net/v/link-og.jpg' } } },
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_308',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000608,
                attachment: { type: 'animated_image_share', media: { image: { src: 'https://external.xx.fbcdn.net/v/gif-frame.jpg' } } },
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 7. Invalid URLs (plain http, embedded credentials, NUL byte, >2000 chars) -> placeholder only
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_309',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000609,
                photo: 'http://scontent.xx.fbcdn.net/v/insecure.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_310',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000610,
                photo: 'https://user:pass@scontent.xx.fbcdn.net/v/cred.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_311',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000611,
                photo: `https://scontent.xx.fbcdn.net/${'x'.repeat(2000)}`,
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_312',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000612,
                photo: 'https://scontent.xx.fbcdn.net/v/nul\u0000.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 8. Outbound Page comment with photo -> never fetched (CV5c), keeps Page placeholder
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                comment_id: '900800700600500_313',
                post_id: POST_ID,
                parent_id: '900800700600500_301',
                created_time: 1762000613,
                photo: 'https://scontent.xx.fbcdn.net/v/page-photo.jpg',
                from: { id: PAGE_ID, name: 'Tiệm Bánh An Nhiên' },
              },
            },
            // 9. Edited comment with photo -> keeps `edited: true` and attachment
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'edited',
                comment_id: '900800700600500_302',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000614,
                message: 'Mẫu này còn size M không shop?',
                photo: 'https://scontent.xx.fbcdn.net/v/edited.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
            // 10. Remove verb with photo present -> removed only, no attachments
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'remove',
                comment_id: '900800700600500_301',
                post_id: POST_ID,
                parent_id: POST_ID,
                created_time: 1762000615,
                photo: 'https://scontent.xx.fbcdn.net/v/photo-only.jpg',
                from: { id: '777888999', name: 'Nguyễn Lan' },
              },
            },
          ],
        },
      ],
    };

    const notices = parseFacebookNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notices).toHaveLength(1);
    const byId = new Map<string, ReturnType<typeof parseFacebookNotices>[number]['events']>();
    for (const ev of notices[0]?.events ?? []) {
      const list = byId.get(ev.messageId) ?? [];
      list.push(ev);
      byId.set(ev.messageId, list);
    }

    expect(byId.get('900800700600500_301')?.[0]).toMatchObject({
      kind: 'comment_thread',
      direction: 'in',
      text: '[Khách gửi ảnh]',
      attachments: [{ kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/t39.30808-6/photo-only.jpg' }],
    });
    expect(byId.get('900800700600500_301')?.[1]).toMatchObject({
      removed: true,
      text: '',
    });
    expect(byId.get('900800700600500_301')?.[1]).not.toHaveProperty('attachments');

    expect(byId.get('900800700600500_302')?.[0]).toMatchObject({
      text: 'Mẫu này còn không shop?',
      attachments: [{ kind: 'image', url: 'https://scontent-hkg4-1.xx.fbcdn.net/v/with-text.jpg' }],
    });
    expect(byId.get('900800700600500_302')?.[1]).toMatchObject({
      edited: true,
      text: 'Mẫu này còn size M không shop?',
      attachments: [{ kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/edited.jpg' }],
    });

    expect(byId.get('900800700600500_303')?.[0]).toMatchObject({
      text: '[Khách gửi ảnh]',
      attachments: [
        { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/a1.jpg' },
        { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/a2.jpg' },
        { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/a3.jpg' },
        { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/a4.jpg' },
        { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/a5.jpg' },
      ],
    });
    expect(byId.get('900800700600500_304')?.[0]).toMatchObject({
      text: '[Khách gửi ảnh]',
      attachments: [{ kind: 'image', url: 'https://lookaside.fbsbx.com/comment-img.png' }],
    });

    for (const id of [
      '900800700600500_305',
      '900800700600500_306',
      '900800700600500_307',
      '900800700600500_308',
      '900800700600500_309',
      '900800700600500_310',
      '900800700600500_311',
      '900800700600500_312',
    ]) {
      const ev = byId.get(id)?.[0];
      expect(ev?.text, id).toBe('[Khách gửi bình luận đính kèm]');
      expect(ev, id).not.toHaveProperty('attachments');
    }

    const pageEv = byId.get('900800700600500_313')?.[0];
    expect(pageEv).toMatchObject({ direction: 'out', text: '[Trang đã gửi bình luận đính kèm]' });
    expect(pageEv).not.toHaveProperty('attachments');
  });

  it('requests comment attachments during Facebook Page history reconcile and keeps placeholders for non-images and Page replies', async () => {
    let requestedFields: string | null = null;
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.pathname === `/v24.0/${PAGE_ID}/published_posts`) {
        return new Response(JSON.stringify({ data: [{ id: POST_ID }] }), { status: 200 });
      }
      if (url.pathname === `/v24.0/${POST_ID}/comments`) {
        requestedFields = url.searchParams.get('fields');
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '900800700600500_401',
                message: '',
                created_time: '2026-11-04T10:00:00+0000',
                from: { id: '777888999', name: 'Nguyễn Lan' },
                attachment: {
                  type: 'photo',
                  media: { image: { src: 'https://scontent.xx.fbcdn.net/v/history-photo.jpg' } },
                },
              },
              {
                id: '900800700600500_402',
                message: 'Ảnh chụp chi tiết đây ạ',
                created_time: '2026-11-04T10:01:00+0000',
                from: { id: '777888999', name: 'Nguyễn Lan' },
                attachment: {
                  type: 'album',
                  subattachments: {
                    data: [
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/h1.jpg' } } },
                      { type: 'photo', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/h2.jpg' } } },
                      { type: 'video_inline', media: { image: { src: 'https://scontent.xx.fbcdn.net/v/vthumb.jpg' } } },
                    ],
                  },
                },
              },
              {
                id: '900800700600500_403',
                message: '',
                created_time: '2026-11-04T10:02:00+0000',
                from: { id: '777888999', name: 'Nguyễn Lan' },
                attachment: {
                  type: 'sticker',
                  media: { image: { src: 'https://scontent.xx.fbcdn.net/v/sticker.png' } },
                },
              },
              {
                id: '900800700600500_404',
                parent: { id: '900800700600500_401' },
                message: '',
                created_time: '2026-11-04T10:03:00+0000',
                from: { id: PAGE_ID, name: 'Tiệm Bánh An Nhiên' },
                attachment: {
                  type: 'photo',
                  media: { image: { src: 'https://scontent.xx.fbcdn.net/v/page-reply-photo.jpg' } },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected', code: 1 } }), { status: 500 });
    };

    const history = await new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!.history!({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
    });
    expect(requestedFields).toContain('attachment{type,media,subattachments{type,media}}');
    expect(history.kind).toBe('ok');
    if (history.kind !== 'ok') return;
    expect(history.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: '900800700600500_401',
        postId: POST_ID,
        messageId: '900800700600500_401',
        direction: 'in',
        contact: { id: '777888999', name: 'Nguyễn Lan' },
        text: '[Khách gửi ảnh]',
        at: '2026-11-04T10:00:00.000Z',
        attachments: [{ kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/history-photo.jpg' }],
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_402',
        postId: POST_ID,
        messageId: '900800700600500_402',
        direction: 'in',
        contact: { id: '777888999', name: 'Nguyễn Lan' },
        text: 'Ảnh chụp chi tiết đây ạ',
        at: '2026-11-04T10:01:00.000Z',
        attachments: [
          { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/h1.jpg' },
          { kind: 'image', url: 'https://scontent.xx.fbcdn.net/v/h2.jpg' },
        ],
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_403',
        postId: POST_ID,
        messageId: '900800700600500_403',
        direction: 'in',
        contact: { id: '777888999', name: 'Nguyễn Lan' },
        text: '[Khách gửi bình luận đính kèm]',
        at: '2026-11-04T10:02:00.000Z',
      },
      {
        kind: 'comment_thread',
        threadId: '900800700600500_401',
        postId: POST_ID,
        messageId: '900800700600500_404',
        direction: 'out',
        contact: { id: 'commenter:900800700600500_401' },
        text: '[Trang đã gửi bình luận đính kèm]',
        at: '2026-11-04T10:03:00.000Z',
      },
    ]);
  });

  it('extracts customer image URLs on Instagram comment webhooks and history rows without breaking IG Graph fields', async () => {
    const now = 1762000801 * 1000;
    const payload = {
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          time: 1762000700,
          changes: [
            {
              field: 'comments',
              value: {
                id: '17900000000000501',
                text: '',
                timestamp: 1762000701,
                from: { id: '900100200300400', username: 'linh.nguyen' },
                media: { id: IG_MEDIA_ID, media_product_type: 'FEED' },
                attachments: [{ type: 'image', payload: { url: 'https://scontent.cdninstagram.com/v/ig-comment-1.jpg' } }],
              },
            },
            {
              field: 'live_comments',
              value: {
                id: '17900000000000502',
                text: 'Ảnh mẫu này nè',
                timestamp: 1762000702,
                from: { id: '900100200300400', username: 'linh.nguyen' },
                media: { id: IG_MEDIA_ID },
                attachment: { type: 'photo', media: { image: { src: 'https://scontent.cdninstagram.com/v/ig-comment-2.jpg' } } },
              },
            },
            {
              field: 'comments',
              value: {
                id: '17900000000000503',
                text: '',
                timestamp: 1762000703,
                from: { id: '900100200300400', username: 'linh.nguyen' },
                media: { id: IG_MEDIA_ID },
                attachment: { type: 'sticker', media: { image: { src: 'https://scontent.cdninstagram.com/v/ig-sticker.png' } } },
              },
            },
            {
              field: 'comments',
              value: {
                id: '17900000000000504',
                parent_id: '17900000000000501',
                text: '',
                timestamp: 1762000704,
                from: { id: IG_ID, username: 'quan.a' },
                media: { id: IG_MEDIA_ID },
                attachments: [{ type: 'image', payload: { url: 'https://scontent.cdninstagram.com/v/own-reply.jpg' } }],
              },
            },
          ],
        },
      ],
    };

    const notices = parseInstagramNotices(new TextEncoder().encode(JSON.stringify(payload)), now);
    expect(notices[0]?.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: '17900000000000501',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000501',
        direction: 'in',
        contact: { id: '900100200300400', name: 'linh.nguyen' },
        text: '[Khách gửi ảnh]',
        at: new Date(1762000701 * 1000).toISOString(),
        attachments: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/v/ig-comment-1.jpg' }],
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000502',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000502',
        direction: 'in',
        contact: { id: '900100200300400', name: 'linh.nguyen' },
        text: 'Ảnh mẫu này nè',
        at: new Date(1762000702 * 1000).toISOString(),
        attachments: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/v/ig-comment-2.jpg' }],
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000503',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000503',
        direction: 'in',
        contact: { id: '900100200300400', name: 'linh.nguyen' },
        text: '[Khách gửi bình luận đính kèm]',
        at: new Date(1762000703 * 1000).toISOString(),
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000501',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000504',
        direction: 'out',
        contact: { id: 'commenter:17900000000000501' },
        text: '[Trang đã gửi bình luận đính kèm]',
        at: new Date(1762000704 * 1000).toISOString(),
      },
    ]);

    let igFields: string | null = null;
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/subscribed_apps`) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url.pathname === `/v24.0/${IG_ID}/media`) {
        return new Response(JSON.stringify({ data: [{ id: IG_MEDIA_ID }] }), { status: 200 });
      }
      if (url.pathname === `/v24.0/${IG_MEDIA_ID}/comments`) {
        igFields = url.searchParams.get('fields');
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '17900000000000601',
                text: '',
                timestamp: '2026-11-04T10:00:00+0000',
                from: { id: '900100200300400', username: 'khach.ig' },
                hidden: false,
                attachments: [{ type: 'image', payload: { url: 'https://scontent.cdninstagram.com/v/ig-hist-1.jpg' } }],
                replies: {
                  data: [
                    {
                      id: '17900000000000602',
                      text: '',
                      timestamp: '2026-11-04T10:01:00+0000',
                      from: { id: '900100200300401', username: 'ban.ig' },
                      hidden: false,
                      attachment: { type: 'photo', media: { image: { src: 'https://scontent.cdninstagram.com/v/ig-hist-reply.jpg' } } },
                    },
                    {
                      id: '17900000000000603',
                      text: '',
                      timestamp: '2026-11-04T10:02:00+0000',
                      from: { id: IG_ID, username: 'quan.a' },
                      hidden: false,
                      photo: 'https://scontent.cdninstagram.com/v/ig-self.jpg',
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: 'unexpected', code: 1 } }), { status: 500 });
    };

    const igHistory = await new InstagramPublisher({ appSecret: SECRET }, fetchImpl).conversations.history!({
      secret: IG_SECRET,
      externalAccountId: IG_ID,
      since: new Date('2026-11-04T00:00:00Z'),
      maxChats: 10,
    });
    // Instagram Graph API IGComment does not expose an `attachment` field; keep the query fields valid.
    expect(igFields).toBe('id,text,timestamp,hidden,from{id,username},replies{id,text,timestamp,hidden,from{id,username}}');
    expect(igHistory.kind).toBe('ok');
    if (igHistory.kind !== 'ok') return;
    expect(igHistory.events).toEqual([
      {
        kind: 'comment_thread',
        threadId: '17900000000000601',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000601',
        direction: 'in',
        hidden: false,
        contact: { id: '900100200300400', name: 'khach.ig' },
        text: '[Khách gửi ảnh]',
        at: '2026-11-04T10:00:00.000Z',
        attachments: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/v/ig-hist-1.jpg' }],
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000601',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000602',
        direction: 'in',
        hidden: false,
        contact: { id: '900100200300401', name: 'ban.ig' },
        text: '[Khách gửi ảnh]',
        at: '2026-11-04T10:01:00.000Z',
        attachments: [{ kind: 'image', url: 'https://scontent.cdninstagram.com/v/ig-hist-reply.jpg' }],
      },
      {
        kind: 'comment_thread',
        threadId: '17900000000000601',
        postId: IG_MEDIA_ID,
        messageId: '17900000000000603',
        direction: 'out',
        hidden: false,
        contact: { id: 'commenter:17900000000000601' },
        text: '[Trang đã gửi bình luận đính kèm]',
        at: '2026-11-04T10:02:00.000Z',
      },
    ]);
  });

  it('enforces FACEBOOK_MEDIA_HOSTS and INSTAGRAM_MEDIA_HOSTS label boundaries', () => {
    for (const host of ['fbcdn.net', 'scontent.xx.fbcdn.net', 'scontent-hkg4-1.xx.fbcdn.net', 'lookaside.fbsbx.com']) {
      expect(mediaHostAllowed(host, FACEBOOK_MEDIA_HOSTS), host).toBe(true);
      expect(mediaHostAllowed(host, INSTAGRAM_MEDIA_HOSTS), host).toBe(true);
    }
    expect(mediaHostAllowed('scontent.cdninstagram.com', INSTAGRAM_MEDIA_HOSTS)).toBe(true);
    expect(mediaHostAllowed('scontent.cdninstagram.com', FACEBOOK_MEDIA_HOSTS)).toBe(false);
    for (const bad of ['notfbcdn.net', 'fbcdn.net.evil.test', 'cdninstagram.com.evil.test', 'evil.example', '127.0.0.1', 'localhost', '']) {
      expect(mediaHostAllowed(bad, FACEBOOK_MEDIA_HOSTS), bad).toBe(false);
      expect(mediaHostAllowed(bad, INSTAGRAM_MEDIA_HOSTS), bad).toBe(false);
    }
  });
});

describe('Meta Click-to-Message referral ad_id parsing (#6825)', () => {
  const IG_ID = '17841400000000001';
  const now = 1762000700 * 1000;

  it('extracts validated ad_id from item.referral and item.message.referral on Facebook and Instagram DMs', () => {
    const fbPayload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000600,
          messaging: [
            {
              sender: { id: '3001' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000601000,
              referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: '  23851234567890123  ' },
              message: { mid: 'm_ref_1', text: 'Xin gia san pham' },
            },
            {
              sender: { id: '3002' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000602000,
              message: {
                mid: 'm_ref_2',
                text: 'Tu van giup minh',
                referral: { source: 'ADS', type: 'OPEN_THREAD', ad_id: 'ad_meta-42' },
              },
            },
            {
              sender: { id: '3003' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000603000,
              referral: { source: 'ADS', ad_id: 2385999999999 },
              message: { mid: 'm_ref_3', text: 'Numeric ad id' },
            },
            // Outbound echo must never carry referralAdId.
            {
              sender: { id: PAGE_ID },
              recipient: { id: '3001' },
              timestamp: 1762000604000,
              referral: { source: 'ADS', ad_id: '23851234567890123' },
              message: { mid: 'm_ref_echo', text: 'Chao ban', is_echo: true },
            },
          ],
        },
      ],
    };
    const fbNotice = parseFacebookNotice(Buffer.from(JSON.stringify(fbPayload), 'utf8'), now);
    expect(fbNotice.events.map((e) => ({ mid: e.messageId, referralAdId: e.referralAdId }))).toEqual([
      { mid: 'm_ref_1', referralAdId: '23851234567890123' },
      { mid: 'm_ref_2', referralAdId: 'ad_meta-42' },
      { mid: 'm_ref_3', referralAdId: '2385999999999' },
      { mid: 'm_ref_echo', referralAdId: undefined },
    ]);

    const igPayload = {
      object: 'instagram',
      entry: [
        {
          id: IG_ID,
          time: 1762000600,
          messaging: [
            {
              sender: { id: '9001' },
              recipient: { id: IG_ID },
              timestamp: 1762000605000,
              message: {
                mid: 'ig_ref_1',
                text: 'Hello from IG ad',
                referral: { ad_id: '23850000000000777' },
              },
            },
          ],
        },
      ],
    };
    const igNotice = parseInstagramNotice(Buffer.from(JSON.stringify(igPayload), 'utf8'), now);
    expect(igNotice.events).toHaveLength(1);
    expect(igNotice.events[0]?.referralAdId).toBe('23850000000000777');
  });

  it('drops invalid, overlong, or unsafe referral ad_id values without dropping the message', () => {
    const badIds: unknown[] = [
      '',
      '   ',
      'a'.repeat(65),
      'ad id with space',
      'https://evil.example/ad',
      'ad;DROP TABLE',
      'ad\nid',
      'ad\u202eid',
      -5,
      { nested: true },
    ];
    const messaging = badIds.map((ad_id, idx) => ({
      sender: { id: `400${idx}` },
      recipient: { id: PAGE_ID },
      timestamp: 1762000610000 + idx * 1000,
      referral: { source: 'ADS', ad_id },
      message: { mid: `m_bad_${idx}`, text: `Msg ${idx}` },
    }));
    const payload = { object: 'page', entry: [{ id: PAGE_ID, time: 1762000600, messaging }] };
    const notice = parseFacebookNotice(Buffer.from(JSON.stringify(payload), 'utf8'), now);
    expect(notice.events).toHaveLength(badIds.length);
    for (const ev of notice.events) {
      expect(ev.referralAdId).toBeUndefined();
    }
  });

  it('falls back to message.referral.ad_id when item.referral.ad_id is invalid', () => {
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000600,
          messaging: [
            {
              sender: { id: '5001' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000620000,
              referral: { ad_id: 'invalid id!' },
              message: { mid: 'm_fallback', text: 'Fallback test', referral: { ad_id: '2385987654321' } },
            },
          ],
        },
      ],
    };
    const notice = parseFacebookNotice(Buffer.from(JSON.stringify(payload), 'utf8'), now);
    expect(notice.events[0]?.referralAdId).toBe('2385987654321');
  });

  it('marks Meta bot/app inbound messages with fromBot=true and leaves human messages unset (#6830)', () => {
    const payload = {
      object: 'page',
      entry: [
        {
          id: PAGE_ID,
          time: 1762000600,
          messaging: [
            {
              sender: { id: '2002', is_bot: true },
              recipient: { id: PAGE_ID },
              timestamp: 1762000610000,
              message: { mid: 'm_bot_1', text: 'Auto ping' },
            },
            {
              sender: { id: '2003' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000611000,
              message: { mid: 'm_app_1', text: 'App ping', app_id: 99999 },
            },
            {
              sender: { id: '2004' },
              recipient: { id: PAGE_ID },
              timestamp: 1762000612000,
              message: { mid: 'm_human_1', text: 'Xin chào' },
            },
          ],
        },
      ],
    };
    const notice = parseFacebookNotice(Buffer.from(JSON.stringify(payload), 'utf8'), now);
    expect(notice.events.find((e) => e.messageId === 'm_bot_1')?.fromBot).toBe(true);
    expect(notice.events.find((e) => e.messageId === 'm_app_1')?.fromBot).toBe(true);
    expect(notice.events.find((e) => e.messageId === 'm_human_1')?.fromBot).toBeUndefined();
  });

  it('enforces strict 24h standard window (never HUMAN_AGENT) when isAutoReply=true (#6830)', async () => {
    const psid = '700800900100200';
    const sentPayloads: Record<string, unknown>[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      if (init?.method === 'POST' && url.pathname === `/v24.0/${PAGE_ID}/messages`) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        sentPayloads.push(body);
        return new Response(JSON.stringify({ recipient_id: psid, message_id: `m_auto_${sentPayloads.length}` }), { status: 200 });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    };
    const conversations = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations!;

    // >24h (inside 7d HUMAN_AGENT window): MUST be refused with FB_WINDOW_CLOSED and never call Graph API.
    const past24h = new Date(Date.now() - 25 * 3600_000).toISOString();
    const refused = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'Tin nhắn ngoài giờ',
      lastInboundAt: past24h,
      callKey: 'auto-1',
      isAutoReply: true,
    });
    expect(refused).toEqual({ kind: 'rejected', error: 'bad_request', code: 'FB_WINDOW_CLOSED' });
    expect(sentPayloads).toHaveLength(0);

    // <=24h: MUST send with messaging_type RESPONSE and NO HUMAN_AGENT tag.
    const within24h = new Date(Date.now() - 5 * 60_000).toISOString();
    const accepted = await conversations.reply({
      secret: TOKEN,
      externalAccountId: PAGE_ID,
      kind: 'direct',
      threadId: psid,
      postId: null,
      contactId: psid,
      text: 'Tin nhắn ngoài giờ',
      lastInboundAt: within24h,
      callKey: 'auto-2',
      isAutoReply: true,
    });
    expect(accepted).toEqual({ kind: 'accepted', externalId: 'm_auto_1' });
    expect(sentPayloads[0]).toEqual({
      recipient: { id: psid },
      messaging_type: 'RESPONSE',
      message: { text: 'Tin nhắn ngoài giờ' },
    });
  });

  it('strips percent-encoded NUL and bidi overrides from Meta file attachment URL basenames (#9833)', () => {
    const notices = parseFacebookNotices(
      new TextEncoder().encode(
        JSON.stringify({
          object: 'page',
          entry: [
            {
              id: PAGE_ID,
              time: 1_760_000_000,
              messaging: [
                {
                  sender: { id: 'psid-nul' },
                  recipient: { id: PAGE_ID },
                  timestamp: 1_760_000_000_000,
                  message: {
                    mid: 'm_nul_file',
                    attachments: [
                      {
                        type: 'file',
                        payload: { url: 'https://cdn.fbsbx.com/v/bao-gia%00%E2%80%AE.pdf' },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        }),
      ),
    );
    const att = notices[0]?.events[0]?.attachments?.[0];
    expect(att?.kind).toBe('file');
    expect(att?.fileName).toBe('bao-gia .pdf');
    expect(att?.fileName).not.toContain('\u0000');
    expect(att?.fileName).not.toContain('\u202e');
  });
});

describe('FacebookPageConversations.profile & InstagramConversations.profile (#11991)', () => {
  const IG_ID = '17841400000000001';
  const IG_SECRET = JSON.stringify({ accessToken: 'p'.repeat(24), pageId: PAGE_ID });
  const PSID = '900100200300400';
  const IGSID = '800700600500400';

  it('fetches Facebook customer display name and HTTPS profile_pic, ignoring http:// or non-numeric commenter placeholders', async () => {
    const urls: string[] = [];
    const fetchImpl: Fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      urls.push(url);
      return new Response(
        JSON.stringify({
          first_name: 'Nguyễn',
          last_name: 'Minh Anh',
          profile_pic: 'https://scontent.xx.fbcdn.net/v/t1.30497-1/avatar.jpg',
        }),
        { status: 200 },
      );
    };
    const fb = new FacebookPagePublisher({ appSecret: SECRET }, fetchImpl).conversations;
    expect(await fb.profile!({ externalAccountId: PAGE_ID, secret: TOKEN, contactId: PSID })).toEqual({
      kind: 'ok',
      displayName: 'Nguyễn Minh Anh',
      avatarUrl: 'https://scontent.xx.fbcdn.net/v/t1.30497-1/avatar.jpg',
    });
    expect(urls[0]).toContain(`/${PSID}?`);
    expect(urls[0]).toContain('fields=first_name%2Clast_name%2Cprofile_pic');

    // Synthetic commenter placeholder skips Graph completely.
    expect(await fb.profile!({ externalAccountId: PAGE_ID, secret: TOKEN, contactId: 'commenter:c1' })).toEqual({
      kind: 'ok',
      displayName: null,
    });
    expect(urls).toHaveLength(1);

    // Non-HTTPS profile_pic is ignored.
    const httpFb = new FacebookPagePublisher(
      { appSecret: SECRET },
      async () => new Response(JSON.stringify({ first_name: 'An', profile_pic: 'http://scontent.xx.fbcdn.net/a.jpg' }), { status: 200 }),
    ).conversations;
    expect(await httpFb.profile!({ externalAccountId: PAGE_ID, secret: TOKEN, contactId: PSID })).toEqual({
      kind: 'ok',
      displayName: 'An',
    });
  });

  it('fetches Instagram customer name/username and HTTPS profile_pic', async () => {
    const urls: string[] = [];
    const ig = new InstagramPublisher({ appSecret: SECRET }, async (input) => {
      urls.push(typeof input === 'string' ? input : input.toString());
      return new Response(
        JSON.stringify({
          username: 'minhanh.shop',
          profile_pic: 'https://scontent-hkg4-1.cdninstagram.com/v/ig-ava.jpg',
        }),
        { status: 200 },
      );
    }).conversations;
    expect(await ig.profile!({ externalAccountId: IG_ID, secret: IG_SECRET, contactId: IGSID })).toEqual({
      kind: 'ok',
      displayName: 'minhanh.shop',
      avatarUrl: 'https://scontent-hkg4-1.cdninstagram.com/v/ig-ava.jpg',
    });
    expect(urls[0]).toContain(`/${IGSID}?`);
    expect(urls[0]).toContain('fields=name%2Cusername%2Cprofile_pic');
  });

  it('degrades silently on Meta 2018218, 10, 100, and 403 permission/access errors; fails non-retryably on 190 and retryably on 429/500', async () => {
    const runFb = (status: number, error: Record<string, unknown>) =>
      new FacebookPagePublisher(
        { appSecret: SECRET },
        async () => new Response(JSON.stringify({ error }), { status }),
      ).conversations.profile!({ externalAccountId: PAGE_ID, secret: TOKEN, contactId: PSID });

    // Missing Business Asset User Profile Access (code or subcode 2018218), permission 10 / 200, missing object 100, or HTTP 403 -> silent ok(null).
    expect(await runFb(400, { message: 'No profile available', code: 100, error_subcode: 2018218 })).toEqual({ kind: 'ok', displayName: null });
    expect(await runFb(400, { message: 'No profile available', code: 2018218 })).toEqual({ kind: 'ok', displayName: null });
    expect(await runFb(403, { message: 'Permission denied', code: 10 })).toEqual({ kind: 'ok', displayName: null });
    expect(await runFb(400, { message: 'Unsupported get request', code: 100 })).toEqual({ kind: 'ok', displayName: null });
    expect(await runFb(403, { message: 'Forbidden', code: 200 })).toEqual({ kind: 'ok', displayName: null });

    // Expired token (190 / 401, or HTTP 400 with Graph auth codes 102/463/467): non-retryable META_TOKEN_EXPIRED failure.
    expect(await runFb(401, { message: 'Session expired', code: 190 })).toEqual({ kind: 'failed', retry: false, code: 'META_TOKEN_EXPIRED' });
    for (const authCode of [102, 463, 467]) {
      expect(await runFb(400, { message: 'Session invalid', code: authCode }), `code ${authCode}`).toEqual({
        kind: 'failed',
        retry: false,
        code: 'META_TOKEN_EXPIRED',
      });
    }

    // Rate limit (429, or HTTP 403 with Graph rate-limit codes 4/17/32/613/80001) or server outage (503): retryable failure.
    expect(await runFb(429, { message: 'Too many requests', code: 4 })).toMatchObject({ kind: 'failed', retry: true });
    for (const rateCode of [4, 17, 32, 613, 80001]) {
      expect(await runFb(403, { message: 'Rate limited', code: rateCode }), `code ${rateCode}`).toMatchObject({ kind: 'failed', retry: true });
    }
    expect(await runFb(503, { message: 'Service unavailable', code: 2 })).toMatchObject({ kind: 'failed', retry: true });
  });
});
